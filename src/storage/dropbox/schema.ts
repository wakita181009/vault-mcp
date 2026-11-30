import { z } from "zod";

// Tuned for the Workers Free plan's 50 subrequests per invocation: a search
// spends one token refresh, up to `MAX_LIST_PAGES` (see `./index.ts`) on the
// listing, plus one download per scanned note. Paid deploys can raise it.
export const DEFAULT_DROPBOX_SEARCH_SCAN = 40;
const MAX_DROPBOX_SEARCH_SCAN = 1000;

export const dropboxStorageSchema = z.object({
	VAULT_STORAGE: z.literal("dropbox"),
	// Dropbox no longer issues long-lived access tokens, so the Worker holds a
	// refresh token and mints short-lived access tokens with the app's key/secret.
	VAULT_DROPBOX_APP_KEY: z.string().min(1),
	VAULT_DROPBOX_APP_SECRET: z.string().min(1),
	VAULT_DROPBOX_REFRESH_TOKEN: z.string().min(1),
	VAULT_DROPBOX_SEARCH_SCAN: z
		.string()
		.regex(/^[1-9]\d*$/, "must be a positive integer")
		.transform(Number)
		.pipe(z.number().max(MAX_DROPBOX_SEARCH_SCAN))
		.default(DEFAULT_DROPBOX_SEARCH_SCAN),
});

export type DropboxStorageEnvConfig = z.infer<typeof dropboxStorageSchema>;
