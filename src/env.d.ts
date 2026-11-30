import type { z } from "zod";
import type { githubAuthSchema } from "./auth/providers/github/schema";
import type { googleAuthSchema } from "./auth/providers/google/schema";
import type { oidcAuthSchema } from "./auth/providers/oidc/schema";
import type { AuthProviderName } from "./auth/providers/schema";
import type { commonEnvSchema } from "./config";
import type { dropboxStorageSchema } from "./storage/dropbox/schema";
import type { githubStorageSchema } from "./storage/github/schema";
import type { s3StorageSchema } from "./storage/s3/schema";
import type { StorageBackendName } from "./storage/schema";

/**
 * The raw Worker env — exactly the keys `parseEnv` reads, derived from the zod
 * schemas in `src/config.ts`, `src/auth/providers/`, and `src/storage/` so
 * there is no second hand-maintained key list.
 * `z.input` keeps the optional overrides (VAULT_BRANCH etc.) optional here; they
 * are absent until set, and `parseEnv` applies their defaults.
 *
 * The provider schemas form a discriminated union at runtime, but an
 * `interface` cannot extend a union, so the raw env is typed as the common keys
 * plus every provider's keys as optional. `parseEnv` is what narrows it. The
 * storage backends (`VAULT_STORAGE`) are a second union typed the same way.
 *
 * `VAULT_BUCKET` is the R2 binding for `VAULT_STORAGE=r2`. It is not declared in
 * `wrangler.jsonc` (that would force every deploy to own a bucket), so
 * `wrangler types` does not emit it.
 *
 * Two surfaces need this: the global `Env` (used as `c.env` in Hono) and the
 * `Cloudflare.Env` namespace (the type of `env` imported from `cloudflare:workers`).
 * Both are absent from the `wrangler types` output, so we augment them here.
 */
type CommonEnv = z.input<typeof commonEnvSchema>;
type ProviderKeys<Schema extends z.ZodTypeAny> = Partial<
	Omit<z.input<Schema>, "AUTH_PROVIDER">
>;
type VaultEnv = CommonEnv & { AUTH_PROVIDER?: AuthProviderName } & ProviderKeys<
		typeof githubAuthSchema
	> &
	ProviderKeys<typeof googleAuthSchema> &
	ProviderKeys<typeof oidcAuthSchema> &
	Partial<Omit<z.input<typeof githubStorageSchema>, "VAULT_STORAGE">> &
	Partial<Omit<z.input<typeof s3StorageSchema>, "VAULT_STORAGE">> &
	Partial<Omit<z.input<typeof dropboxStorageSchema>, "VAULT_STORAGE">> & {
		VAULT_STORAGE?: StorageBackendName;
		VAULT_BUCKET?: R2Bucket;
	};

declare global {
	interface Env extends VaultEnv {}

	namespace Cloudflare {
		interface Env extends VaultEnv {}
	}
}
