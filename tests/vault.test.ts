import { describe, expect, it } from "vitest";
import {
	normalizePath,
	PathPolicy,
	type VaultConfig,
	VaultClient,
	VaultError,
	vaultClientFromEnv,
} from "../src/vault";

const WORKER_ENV = {
	GITHUB_CLIENT_ID: "client-id",
	GITHUB_CLIENT_SECRET: "client-secret",
	COOKIE_ENCRYPTION_KEY: "0".repeat(64),
	VAULT_GITHUB_TOKEN: "github_pat_example",
	VAULT_OWNER: "owner",
	VAULT_REPO: "repo",
	VAULT_ALLOWED_GITHUB_LOGINS: "owner",
} as unknown as Env;

const baseConfig: VaultConfig = {
	allowedPrefixes: [],
	deniedPrefixes: [],
};

const withPolicy = (allowed: string[], denied: string[]): VaultConfig => ({
	...baseConfig,
	allowedPrefixes: allowed,
	deniedPrefixes: denied,
});

describe("normalizePath", () => {
	it("strips leading slashes and surrounding whitespace", () => {
		expect(normalizePath("  /notes/a.md  ")).toBe("notes/a.md");
		expect(normalizePath("///a/b.md")).toBe("a/b.md");
	});

	it("returns null for empty or whitespace-only input", () => {
		expect(normalizePath("")).toBeNull();
		expect(normalizePath("   ")).toBeNull();
		expect(normalizePath("/")).toBeNull();
	});

	it("rejects backslashes and null bytes", () => {
		expect(normalizePath("a\\b")).toBeNull();
		expect(normalizePath("a\0b")).toBeNull();
	});

	it("rejects any `..` path segment (traversal)", () => {
		expect(normalizePath("../a.md")).toBeNull();
		expect(normalizePath("a/../b.md")).toBeNull();
		expect(normalizePath("a/..")).toBeNull();
	});

	it("rejects any `.` path segment, which URL-based backends would collapse", () => {
		expect(normalizePath("./.obsidian/x.md")).toBeNull();
		expect(normalizePath("notes/./a.md")).toBeNull();
		expect(normalizePath("notes/.")).toBeNull();
		expect(normalizePath(".obsidian/x.md")).toBe(".obsidian/x.md");
	});

	it("allows `..` when it is part of a name, not a whole segment", () => {
		expect(normalizePath("a..b/c.md")).toBe("a..b/c.md");
		expect(normalizePath("..hidden.md")).toBe("..hidden.md");
	});

	it("passes through a normal nested path", () => {
		expect(normalizePath("user_profile/identity.md")).toBe(
			"user_profile/identity.md",
		);
	});
});

const isVisible = (
	path: string,
	config: VaultConfig,
	options?: { caseInsensitive?: boolean },
) => new PathPolicy(config, options).isVisible(path);

describe("PathPolicy.isVisible", () => {
	it("returns true for everything when no allow/deny policy is set", () => {
		expect(isVisible("anything/x.md", baseConfig)).toBe(true);
	});

	it("hides paths under a denied prefix (deny wins)", () => {
		const config = withPolicy([], ["secret"]);
		expect(isVisible("secret/x.md", config)).toBe(false);
		expect(isVisible("secret", config)).toBe(false);
		expect(isVisible("public/x.md", config)).toBe(true);
	});

	it("only exposes paths under an allowed prefix when allowlist is non-empty", () => {
		const config = withPolicy(["notes"], []);
		expect(isVisible("notes/a.md", config)).toBe(true);
		expect(isVisible("other/a.md", config)).toBe(false);
	});

	it("lets deny take precedence over allow", () => {
		const config = withPolicy(["notes"], ["notes/private"]);
		expect(isVisible("notes/pub.md", config)).toBe(true);
		expect(isVisible("notes/private/secret.md", config)).toBe(false);
	});

	it("matches prefixes on segment boundaries, not raw substrings", () => {
		const config = withPolicy(["note"], []);
		// "notes/..." must NOT be considered under the "note" prefix.
		expect(isVisible("notes/a.md", config)).toBe(false);
		expect(isVisible("note/a.md", config)).toBe(true);
	});

	it("normalizes trailing slashes in configured prefixes", () => {
		const config = withPolicy([], ["secret/"]);
		expect(isVisible("secret/a.md", config)).toBe(false);
	});

	it("returns false for paths that fail normalization", () => {
		expect(isVisible("../escape.md", baseConfig)).toBe(false);
		expect(isVisible("a\\b.md", baseConfig)).toBe(false);
	});

	it("compares prefixes case-sensitively by default", () => {
		const config = withPolicy(["notes"], [".obsidian"]);
		expect(isVisible(".OBSIDIAN/x.md", withPolicy([], [".obsidian"]))).toBe(
			true,
		);
		expect(isVisible("NOTES/a.md", config)).toBe(false);
	});

	it("folds case for both lists when the backend ignores case", () => {
		const options = { caseInsensitive: true };
		expect(
			isVisible(".OBSIDIAN/x.md", withPolicy([], [".obsidian"]), options),
		).toBe(false);
		expect(isVisible("NOTES/a.md", withPolicy(["notes"], []), options)).toBe(
			true,
		);
	});
});

describe("PathPolicy.isUnder", () => {
	it("matches the directory itself and anything below it on segment boundaries", () => {
		const policy = new PathPolicy(baseConfig);
		expect(policy.isUnder("notes/a.md", "notes/")).toBe(true);
		expect(policy.isUnder("notes", "notes")).toBe(true);
		expect(policy.isUnder("notesx/a.md", "notes")).toBe(false);
		expect(policy.isUnder("NOTES/a.md", "notes")).toBe(false);
	});

	it("folds case when the backend ignores case", () => {
		const policy = new PathPolicy(baseConfig, { caseInsensitive: true });
		expect(policy.isUnder("NOTES/a.md", "notes")).toBe(true);
	});
});

describe("vaultClientFromEnv", () => {
	it("builds a VaultClient whose path policy comes from the env defaults", async () => {
		const client = vaultClientFromEnv(WORKER_ENV);
		expect(client).toBeInstanceOf(VaultClient);
		// `.git/` is denied by default, so the guard rejects before any GitHub call.
		await expect(client.readNote(".git/config")).rejects.toBeInstanceOf(
			VaultError,
		);
	});

	it("honours explicit prefix overrides", async () => {
		const client = vaultClientFromEnv({
			...WORKER_ENV,
			VAULT_ALLOWED_PREFIXES: "notes/",
			VAULT_DENIED_PREFIXES: "",
		} as Env);
		await expect(client.readNote("other/a.md")).rejects.toBeInstanceOf(
			VaultError,
		);
	});

	it("fails fast on a misconfigured env", () => {
		const { VAULT_REPO: _omit, ...broken } = WORKER_ENV as unknown as Record<
			string,
			string
		>;
		expect(() => vaultClientFromEnv(broken as unknown as Env)).toThrow(
			/Invalid Worker environment/,
		);
	});
});
