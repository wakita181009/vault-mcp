import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DropboxStorage,
	type DropboxStorageConfig,
	headerSafeJson,
} from "../../src/storage/dropbox";
import { VaultError } from "../../src/storage/types";
import { VaultClient } from "../../src/vault";

type Stored = { body: string; rev: number; modified: Date };

const conflict = (summary: string) =>
	Response.json({ error_summary: summary, error: {} }, { status: 409 });

/**
 * App-folder Dropbox stand-in behind `fetch`. Lookups are case-insensitive like
 * the real service, and `Dropbox-API-Arg` is rejected unless it is pure ASCII.
 */
function fakeDropbox(
	initial: Record<string, string> = {},
	{ pageSize = 2000, folders = [] as string[] } = {},
) {
	const files = new Map<string, Stored>(
		Object.entries(initial).map(([path, body], i) => [
			`/${path}`,
			{ body, rev: 1, modified: new Date(i * 1000) },
		]),
	);
	const folderSet = new Set(folders.map((f) => `/${f}`.toLowerCase()));
	const requests: { url: string; arg: unknown; auth: string | null }[] = [];
	const failures = new Map<string, Response>();
	// Access tokens the "server" rejects with 401, as after a manual revoke.
	const revoked = new Set<string>();
	let tokenCount = 0;

	const find = (path: string) =>
		[...files.entries()].find(
			([key]) => key.toLowerCase() === path.toLowerCase(),
		);
	const meta = (path: string, f: Stored) => ({
		".tag": "file",
		path_display: path,
		size: new TextEncoder().encode(f.body).length,
		server_modified: f.modified.toISOString(),
		rev: String(f.rev),
	});
	const page = (start: number) => {
		const keys = [...files.keys()].sort();
		const slice = keys.slice(start, start + pageSize);
		const next = start + pageSize;
		return Response.json({
			entries: [
				...(start === 0
					? [...folderSet].map((p) => ({ ".tag": "folder", path_display: p }))
					: []),
				...slice.map((key) => meta(key, files.get(key) as Stored)),
			],
			cursor: String(next),
			has_more: next < keys.length,
		});
	};

	const fetchMock = vi.fn(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = input instanceof Request ? input : new Request(input, init);
			const url = new URL(req.url);
			if (url.pathname === "/oauth2/token") {
				const form = new URLSearchParams(await req.text());
				requests.push({
					url: req.url,
					arg: Object.fromEntries(form),
					auth: null,
				});
				if (form.get("refresh_token") === "broken")
					return new Response("upstream down", { status: 503 });
				if (form.get("refresh_token") === "revoked")
					return Response.json({ error: "invalid_grant" }, { status: 400 });
				tokenCount++;
				return Response.json({
					access_token: `token-${tokenCount}`,
					expires_in: 14400,
					token_type: "bearer",
				});
			}

			const header = req.headers.get("dropbox-api-arg");
			if (header !== null && /[^\x20-\x7e]/.test(header))
				return new Response("non-ASCII header", { status: 400 });
			const arg = header !== null ? JSON.parse(header) : await req.json();
			const auth = req.headers.get("authorization");
			requests.push({ url: req.url, arg, auth });
			if (auth !== null && revoked.has(auth.replace(/^Bearer /, "")))
				return Response.json(
					{ error_summary: "invalid_access_token/" },
					{ status: 401 },
				);
			const failure = failures.get(url.pathname);
			if (failure) {
				failures.delete(url.pathname);
				return failure;
			}

			const path = (arg as { path?: string }).path ?? "";
			const hit = find(path);
			const isFolder = folderSet.has(path.toLowerCase());
			switch (url.pathname) {
				case "/2/files/list_folder":
					return page(0);
				case "/2/files/list_folder/continue":
					return page(Number((arg as { cursor: string }).cursor));
				case "/2/files/get_metadata":
					if (isFolder) return Response.json({ ".tag": "folder" });
					return hit
						? Response.json(meta(...hit))
						: conflict("path/not_found/..");
				case "/2/files/download":
					if (isFolder) return conflict("path/not_file/..");
					return hit
						? new Response(hit[1].body)
						: conflict("path/not_found/..");
				case "/2/files/upload": {
					const key = hit?.[0] ?? path;
					files.set(key, {
						body: await req.text(),
						rev: (hit?.[1].rev ?? 0) + 1,
						modified: new Date(),
					});
					return Response.json(meta(key, files.get(key) as Stored));
				}
				case "/2/files/delete_v2": {
					const parentRev = (arg as { parent_rev?: string }).parent_rev;
					if (!hit) return conflict("path_lookup/not_found/..");
					if (parentRev !== String(hit[1].rev))
						return conflict("path_lookup/not_found/..");
					files.delete(hit[0]);
					return Response.json({ metadata: meta(...hit) });
				}
			}
			return new Response(null, { status: 404 });
		},
	);

	return {
		files,
		requests,
		failures,
		revoked,
		fetchMock,
	};
}

let dbx: ReturnType<typeof fakeDropbox>;
// The access-token cache is module-scoped and keyed by refresh token, so each
// test gets its own refresh token to start cold.
let tokenSeq = 0;
let refreshToken = "";
const storage = (config: Partial<DropboxStorageConfig> = {}) =>
	new DropboxStorage({
		appKey: "app-key",
		appSecret: "app-secret",
		refreshToken,
		maxSearchScan: 40,
		...config,
	});
const install = (fake: ReturnType<typeof fakeDropbox>) => {
	dbx = fake;
	vi.stubGlobal("fetch", fake.fetchMock);
};
const apiCalls = () =>
	dbx.requests.filter((r) => !r.url.endsWith("/oauth2/token"));

beforeEach(() => {
	refreshToken = `refresh-${++tokenSeq}`;
	install(fakeDropbox());
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});
// Four hours on, inside the refresh margin of a 4-hour token.
const pastExpiry = () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(Date.now() + 14400 * 1000 - 60 * 1000);
};

describe("DropboxStorage auth", () => {
	it("mints an access token from the refresh token and reuses it across instances", async () => {
		install(fakeDropbox({ "a.md": "x" }));
		await storage().readFile("a.md");
		await storage().readFile("a.md");
		const tokenCalls = dbx.requests.filter((r) =>
			r.url.endsWith("/oauth2/token"),
		);
		expect(tokenCalls).toHaveLength(1);
		expect(tokenCalls[0]?.arg).toMatchObject({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: "app-key",
			client_secret: "app-secret",
		});
		expect(apiCalls().map((r) => r.auth)).toEqual([
			"Bearer token-1",
			"Bearer token-1",
		]);
	});

	it("refreshes again once the cached token is near expiry", async () => {
		install(fakeDropbox({ "a.md": "x" }));
		await storage().readFile("a.md");
		pastExpiry();
		await storage().readFile("a.md");
		expect(apiCalls().map((r) => r.auth)).toEqual([
			"Bearer token-1",
			"Bearer token-2",
		]);
	});

	it("drops a rejected token and retries once with a fresh one", async () => {
		install(fakeDropbox({ "a.md": "x" }));
		dbx.failures.set(
			"/2/files/download",
			Response.json(
				{ error_summary: "expired_access_token/" },
				{ status: 401 },
			),
		);
		expect(await storage().readFile("a.md")).toBe("x");
		expect(apiCalls().map((r) => r.auth)).toEqual([
			"Bearer token-1",
			"Bearer token-2",
		]);
	});

	it("reports a failed refresh without caching the failure", async () => {
		await expect(
			storage({ refreshToken: "revoked" }).readFile("a.md"),
		).rejects.toThrow("Dropbox token refresh failed: 400 invalid_grant");
		await expect(
			storage({ refreshToken: "revoked" }).readFile("a.md"),
		).rejects.toThrow(/token refresh failed/);
		expect(dbx.requests).toHaveLength(2);
	});

	const tokenRefreshes = () =>
		dbx.requests.filter((r) => r.url.endsWith("/oauth2/token")).length;
	const notes = Object.fromEntries(
		Array.from({ length: 6 }, (_, i) => [`n${i}.md`, "x"]),
	);
	const readAll = (s: DropboxStorage) =>
		Promise.all(Object.keys(notes).map((path) => s.readFile(path)));

	it("shares one refresh between concurrent callers when the token expired", async () => {
		install(fakeDropbox(notes));
		await storage().readFile("n0.md");
		pastExpiry();
		await readAll(storage());
		expect(tokenRefreshes()).toBe(2);
	});

	it("shares one refresh when concurrent requests all hit 401", async () => {
		install(fakeDropbox(notes));
		await storage().readFile("n0.md");
		dbx.revoked.add("token-1");
		expect(await readAll(storage())).toEqual(Array(6).fill("x"));
		expect(tokenRefreshes()).toBe(2);
		// 1 warm-up + 6 rejected + 6 retried — no request repeated beyond that.
		expect(apiCalls()).toHaveLength(13);
	});
});

describe("DropboxStorage.listFiles", () => {
	it("lists files (not folders) as vault-relative paths with size and mtime", async () => {
		install(
			fakeDropbox({ "a.md": "abc", "dir/日本.md": "x" }, { folders: ["dir"] }),
		);
		const { files, truncated } = await storage().listFiles();
		expect(truncated).toBe(false);
		expect(files).toEqual([
			{ path: "a.md", size: 3, modifiedAt: new Date(0) },
			{ path: "dir/日本.md", size: 1, modifiedAt: new Date(1000) },
		]);
		expect(apiCalls()[0]?.arg).toMatchObject({ path: "", recursive: true });
	});

	it("follows cursors and flags the listing truncated after five pages", async () => {
		const many = Object.fromEntries(
			Array.from({ length: 7 }, (_, i) => [`n${i}.md`, ""]),
		);
		install(fakeDropbox(many, { pageSize: 1 }));
		const { files, truncated } = await storage().listFiles();
		expect(truncated).toBe(true);
		expect(files).toHaveLength(5);
		expect(apiCalls()[1]?.arg).toEqual({ cursor: "1" });
	});
});

describe("DropboxStorage reads and writes", () => {
	it("escapes non-ASCII paths in Dropbox-API-Arg", async () => {
		install(fakeDropbox({ "日本/メモ.md": "本文" }));
		expect(await storage().readFile("日本/メモ.md")).toBe("本文");
		await storage().writeFile("日本/新規.md", "新しい");
		expect(dbx.files.get("/日本/新規.md")?.body).toBe("新しい");
	});

	it("throws VaultError for a missing note and for a folder", async () => {
		install(fakeDropbox({}, { folders: ["dir.md"] }));
		await expect(storage().readFile("nope.md")).rejects.toThrow(
			new VaultError("Note not found: nope.md"),
		);
		await expect(storage().readFile("dir.md")).rejects.toThrow(
			new VaultError("Not a file: dir.md"),
		);
	});

	it("reports created vs overwritten and uploads in overwrite mode", async () => {
		install(fakeDropbox({ "a.md": "old" }));
		expect(await storage().writeFile("a.md", "new")).toEqual({
			created: false,
		});
		expect(await storage().writeFile("b.md", "fresh")).toEqual({
			created: true,
		});
		expect(dbx.files.get("/a.md")?.body).toBe("new");
		const upload = apiCalls().find((r) => r.url.endsWith("/files/upload"));
		expect(upload?.arg).toMatchObject({ mode: "overwrite", mute: true });
	});

	it("refuses to write over a folder", async () => {
		install(fakeDropbox({}, { folders: ["dir.md"] }));
		await expect(storage().writeFile("dir.md", "x")).rejects.toBeInstanceOf(
			VaultError,
		);
		expect(apiCalls().some((r) => r.url.endsWith("/files/upload"))).toBe(false);
	});

	it("deletes only the exact file revision it looked up", async () => {
		install(fakeDropbox({ "a.md": "x" }));
		expect(await storage().deleteFile("a.md")).toBe(true);
		expect(dbx.files.has("/a.md")).toBe(false);
		const del = apiCalls().find((r) => r.url.endsWith("/files/delete_v2"));
		expect(del?.arg).toEqual({ path: "/a.md", parent_rev: "1" });
		expect(await storage().deleteFile("a.md")).toBe(false);
	});

	it("reports a note deleted between lookup and delete as missing", async () => {
		install(fakeDropbox({ "a.md": "x" }));
		dbx.failures.set(
			"/2/files/delete_v2",
			conflict("path_lookup/not_found/.."),
		);
		expect(await storage().deleteFile("a.md")).toBe(false);
	});

	it("never sends a delete for a folder", async () => {
		install(fakeDropbox({}, { folders: ["dir.md"] }));
		await expect(storage().deleteFile("dir.md")).rejects.toBeInstanceOf(
			VaultError,
		);
		expect(apiCalls().some((r) => r.url.endsWith("/files/delete_v2"))).toBe(
			false,
		);
	});

	it("surfaces non-409 failures with status and summary", async () => {
		install(fakeDropbox({ "a.md": "x" }));
		dbx.failures.set(
			"/2/files/download",
			Response.json({ error_summary: "too_many_requests/" }, { status: 429 }),
		);
		await expect(storage().readFile("a.md")).rejects.toThrow(
			"Dropbox files/download failed: 429 too_many_requests/",
		);
	});

	it("reports the status alone when an error body is not JSON", async () => {
		install(fakeDropbox({ "a.md": "x" }));
		dbx.failures.set(
			"/2/files/download",
			new Response("<html>bad gateway</html>", { status: 502 }),
		);
		await expect(storage().readFile("a.md")).rejects.toThrow(
			/^Dropbox files\/download failed: 502$/,
		);
		await expect(
			storage({ refreshToken: "broken" }).readFile("a.md"),
		).rejects.toThrow(/^Dropbox token refresh failed: 503$/);
		dbx.failures.set(
			"/2/files/download",
			Response.json({ error: {} }, { status: 500 }),
		);
		await expect(storage().readFile("a.md")).rejects.toThrow(
			/^Dropbox files\/download failed: 500$/,
		);
	});

	it("passes through endpoint errors it does not map", async () => {
		install(fakeDropbox({ "a.md": "x" }));
		dbx.failures.set("/2/files/download", conflict("unsupported_file/.."));
		await expect(storage().readFile("a.md")).rejects.toThrow(
			"Dropbox files/download failed: 409 unsupported_file/..",
		);
		dbx.failures.set(
			"/2/files/delete_v2",
			conflict("path_lookup/restricted_content/.."),
		);
		await expect(storage().deleteFile("a.md")).rejects.toThrow(
			/409 path_lookup\/restricted_content/,
		);
	});
});

describe("DropboxStorage.searchContent", () => {
	it("scans candidate notes and returns matching fragments", async () => {
		install(fakeDropbox({ "a.md": "hello world", "b.md": "nothing" }));
		const s = storage();
		const hits = await s.searchContent("world", 10, async () => [
			{ path: "a.md", size: 0 },
			{ path: "b.md", size: 0 },
		]);
		expect(hits).toEqual([{ path: "a.md", fragments: ["hello world"] }]);
	});
});

describe("VaultClient over Dropbox", () => {
	it("applies denied prefixes case-insensitively, since Dropbox ignores case", async () => {
		install(fakeDropbox({ ".obsidian/x.md": "secret", "notes/a.md": "ok" }));
		const client = new VaultClient(storage(), {
			allowedPrefixes: [],
			deniedPrefixes: [".obsidian/"],
		});
		await expect(client.readNote(".OBSIDIAN/x.md")).rejects.toThrow(
			/not accessible/,
		);
		await expect(client.writeNote(".Obsidian/y.md", "x")).rejects.toThrow(
			/not accessible/,
		);
		expect(apiCalls()).toHaveLength(0);
		expect((await client.readNote("NOTES/a.md")).content).toBe("ok");
	});
});

describe("headerSafeJson", () => {
	it("escapes DEL and every non-ASCII character, including astral ones", () => {
		expect(headerSafeJson({ path: "/a\u007fé😀.md" })).toBe(
			'{"path":"/a\\u007f\\u00e9\\ud83d\\ude00.md"}',
		);
		expect(JSON.parse(headerSafeJson({ path: "/日本.md" }))).toEqual({
			path: "/日本.md",
		});
	});
});
