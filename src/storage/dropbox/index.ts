import { scanSearch } from "../scan-search";
import {
	type ContentMatch,
	type FileEntry,
	VaultError,
	type VaultStorage,
} from "../types";
import type { DropboxStorageEnvConfig } from "./schema";

/**
 * Dropbox backend for an "App folder" app: the app folder is the vault root, so
 * the token cannot reach anything else in the user's Dropbox. Vault paths map
 * to `/<path>` inside it.
 *
 * Like R2/S3 there is no history from here, though Dropbox's own version
 * history and deleted-file recovery still apply.
 */

const API = "https://api.dropboxapi.com";
const CONTENT = "https://content.dropboxapi.com";

// Every Dropbox call is an external subrequest, and the Workers Free plan allows
// 50 per invocation. Five 2000-entry pages plus a token refresh and the default
// search scan stay under it.
const MAX_LIST_PAGES = 5;
const LIST_PAGE_LIMIT = 2000;
// Refresh a little early so a token cannot expire between check and use.
const TOKEN_EXPIRY_MARGIN_MS = 5 * 60 * 1000;

export type DropboxStorageConfig = {
	appKey: string;
	appSecret: string;
	refreshToken: string;
	maxSearchScan: number;
};

type CachedToken = { accessToken: string; expiresAt: number };
/** `value` is set once `refresh` resolves, so invalidation can compare synchronously. */
type TokenEntry = { refresh: Promise<CachedToken>; value?: CachedToken };

// Module scope so an access token outlives the per-request storage instance and
// is reused across requests served by the same isolate.
const tokenCache = new Map<string, TokenEntry>();

type FileMetadata = {
	".tag": "file";
	path_display: string;
	size: number;
	server_modified: string;
	rev: string;
};
type Metadata = FileMetadata | { ".tag": "folder" | "deleted" };

type ListFolderResult = {
	entries: Metadata[];
	cursor: string;
	has_more: boolean;
};

type DropboxErrorBody = { error_summary?: string };

/** A 409 from a Dropbox RPC: an endpoint-specific error, not a transport failure. */
class DropboxApiError extends Error {
	constructor(
		readonly endpoint: string,
		readonly summary: string,
	) {
		super(`Dropbox ${endpoint} failed: 409 ${summary}`);
		this.name = "DropboxApiError";
	}

	is(tag: string): boolean {
		return this.summary.startsWith(tag);
	}
}

export class DropboxStorage implements VaultStorage {
	// Dropbox resolves `/Notes/A.md` and `/notes/a.md` to the same file, so the
	// policy layer must compare prefixes case-insensitively.
	readonly caseInsensitivePaths = true;

	constructor(private readonly config: DropboxStorageConfig) {}

	async listFiles(): Promise<{ files: FileEntry[]; truncated: boolean }> {
		const files: FileEntry[] = [];
		let page = await this.rpc<ListFolderResult>("files/list_folder", {
			path: "",
			recursive: true,
			limit: LIST_PAGE_LIMIT,
			// Google Docs and similar cloud-only files cannot be downloaded.
			include_non_downloadable_files: false,
		});
		for (let i = 1; ; i++) {
			for (const entry of page.entries) {
				if (entry[".tag"] !== "file") continue;
				files.push({
					path: toVaultPath(entry.path_display),
					size: entry.size,
					modifiedAt: new Date(entry.server_modified),
				});
			}
			if (!page.has_more) return { files, truncated: false };
			if (i >= MAX_LIST_PAGES) return { files, truncated: true };
			page = await this.rpc<ListFolderResult>("files/list_folder/continue", {
				cursor: page.cursor,
			});
		}
	}

	async readFile(path: string): Promise<string> {
		const text = await this.download(path);
		if (text === null) throw new VaultError(`Note not found: ${path}`);
		return text;
	}

	async writeFile(
		path: string,
		content: string,
	): Promise<{ created: boolean }> {
		const existing = await this.metadata(path);
		await this.call(`${CONTENT}/2/files/upload`, "files/upload", {
			headers: {
				"Dropbox-API-Arg": headerSafeJson({
					path: toDropboxPath(path),
					mode: "overwrite",
					// Skip the desktop "file changed" notification for every agent edit.
					mute: true,
				}),
				"Content-Type": "application/octet-stream",
			},
			body: new TextEncoder().encode(content),
		});
		return { created: existing === null };
	}

	async deleteFile(path: string): Promise<boolean> {
		const existing = await this.metadata(path);
		if (existing === null) return false;
		// `delete_v2` removes folders recursively; `parent_rev` makes Dropbox refuse
		// anything but this exact file revision, so a folder named `x.md` (or a
		// concurrent edit) can never be deleted by mistake.
		try {
			await this.rpc("files/delete_v2", {
				path: toDropboxPath(path),
				parent_rev: existing.rev,
			});
		} catch (error) {
			// Gone between lookup and delete: report it like any missing note.
			if (error instanceof DropboxApiError && error.is("path_lookup/not_found"))
				return false;
			throw error;
		}
		return true;
	}

	/**
	 * Dropbox's `search_v2` only searches file contents on some plans, so this
	 * scans like R2/S3 to behave the same on every account; see `scanSearch`.
	 */
	async searchContent(
		query: string,
		limit: number,
		listCandidates: () => Promise<FileEntry[]>,
	): Promise<ContentMatch[]> {
		return scanSearch(query, limit, listCandidates, {
			maxScan: this.config.maxSearchScan,
			read: (path) => this.download(path),
		});
	}

	/** The file's metadata, `null` if nothing is there; throws if it is a folder. */
	private async metadata(path: string): Promise<FileMetadata | null> {
		try {
			const meta = await this.rpc<Metadata>("files/get_metadata", {
				path: toDropboxPath(path),
			});
			if (meta[".tag"] !== "file") throw new VaultError(`Not a file: ${path}`);
			return meta;
		} catch (error) {
			if (error instanceof DropboxApiError && error.is("path/not_found"))
				return null;
			throw error;
		}
	}

	private async download(path: string): Promise<string | null> {
		try {
			const res = await this.call(
				`${CONTENT}/2/files/download`,
				"files/download",
				{
					headers: {
						"Dropbox-API-Arg": headerSafeJson({ path: toDropboxPath(path) }),
					},
				},
			);
			return await res.text();
		} catch (error) {
			if (error instanceof DropboxApiError) {
				if (error.is("path/not_found")) return null;
				if (error.is("path/not_file"))
					throw new VaultError(`Not a file: ${path}`);
			}
			throw error;
		}
	}

	private async rpc<T>(endpoint: string, arg: object): Promise<T> {
		const res = await this.call(`${API}/2/${endpoint}`, endpoint, {
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(arg),
		});
		return (await res.json()) as T;
	}

	private async call(
		url: string,
		endpoint: string,
		init: { headers: Record<string, string>; body?: BodyInit },
	): Promise<Response> {
		const send = async (token: CachedToken) =>
			fetch(url, {
				method: "POST",
				body: init.body,
				headers: {
					...init.headers,
					Authorization: `Bearer ${token.accessToken}`,
				},
			});

		const token = await this.accessToken();
		let res = await send(token);
		if (res.status === 401) {
			// The isolate's cached token may have been revoked or expired early;
			// drop it and try once with a fresh one. An unread body would hold one of
			// the six simultaneous connections until garbage collection.
			await res.body?.cancel();
			this.invalidate(token);
			res = await send(await this.accessToken());
		}
		if (res.ok) return res;
		const summary = await errorSummary(res);
		if (res.status === 409) throw new DropboxApiError(endpoint, summary);
		throw new Error(
			`Dropbox ${endpoint} failed: ${res.status}${summary ? ` ${summary}` : ""}`,
		);
	}

	private get cacheKey(): string {
		return `${this.config.appKey}:${this.config.refreshToken}`;
	}

	/**
	 * Single-flight: the cache holds the in-flight refresh, so concurrent callers
	 * (a search reads six notes at once) share one refresh instead of each
	 * spending a subrequest on its own.
	 */
	private async accessToken(): Promise<CachedToken> {
		const token = await this.cachedOrRefresh();
		if (token.expiresAt > Date.now()) return token;
		this.invalidate(token);
		return this.cachedOrRefresh();
	}

	private cachedOrRefresh(): Promise<CachedToken> {
		const cached = tokenCache.get(this.cacheKey);
		if (cached) return cached.refresh;
		const entry: TokenEntry = { refresh: this.refreshAccessToken() };
		tokenCache.set(this.cacheKey, entry);
		entry.refresh.then(
			(value) => {
				entry.value = value;
			},
			() => {
				// A failed refresh must not stick in the cache and fail every later
				// request. Nothing else can have replaced it: `cachedOrRefresh` hands
				// out a pending entry as is, and `invalidate` only drops resolved ones.
				tokenCache.delete(this.cacheKey);
			},
		);
		return entry.refresh;
	}

	/** Drop `token` only if it is still the cached one, so a sibling's fresh token survives. */
	private invalidate(token: CachedToken): void {
		if (tokenCache.get(this.cacheKey)?.value === token)
			tokenCache.delete(this.cacheKey);
	}

	private async refreshAccessToken(): Promise<CachedToken> {
		const res = await fetch(`${API}/oauth2/token`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: this.config.refreshToken,
				client_id: this.config.appKey,
				client_secret: this.config.appSecret,
			}),
		});
		if (!res.ok) {
			// The token endpoint answers OAuth-style (`error`, `error_description`),
			// which never echoes the refresh token, so it is safe to surface.
			const body = (await res.json().catch(() => ({}))) as { error?: string };
			throw new Error(
				`Dropbox token refresh failed: ${res.status}${body.error ? ` ${body.error}` : ""}`,
			);
		}
		const body = (await res.json()) as {
			access_token: string;
			expires_in: number;
		};
		return {
			accessToken: body.access_token,
			// Capping the margin at half the lifetime keeps a just-minted token valid.
			expiresAt:
				Date.now() +
				body.expires_in * 1000 -
				Math.min(TOKEN_EXPIRY_MARGIN_MS, (body.expires_in * 1000) / 2),
		};
	}
}

function toDropboxPath(path: string): string {
	return `/${path}`;
}

function toVaultPath(pathDisplay: string): string {
	return pathDisplay.replace(/^\/+/, "");
}

/**
 * JSON for the `Dropbox-API-Arg` header. Header values must be ASCII, so
 * Dropbox requires 0x7F and every non-ASCII character as a `\uXXXX` escape —
 * otherwise a note named `日本.md` cannot be read or written.
 */
export function headerSafeJson(value: object): string {
	return JSON.stringify(value).replace(
		/[\u007f-￿]/g,
		(ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

async function errorSummary(res: Response): Promise<string> {
	const text = await res.text();
	try {
		return (JSON.parse(text) as DropboxErrorBody).error_summary ?? "";
	} catch {
		return "";
	}
}

export function dropboxStorageFromEnv(
	config: DropboxStorageEnvConfig,
): DropboxStorage {
	return new DropboxStorage({
		appKey: config.VAULT_DROPBOX_APP_KEY,
		appSecret: config.VAULT_DROPBOX_APP_SECRET,
		refreshToken: config.VAULT_DROPBOX_REFRESH_TOKEN,
		maxSearchScan: config.VAULT_DROPBOX_SEARCH_SCAN,
	});
}
