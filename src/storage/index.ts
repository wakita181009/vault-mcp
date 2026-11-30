import { dropboxStorageFromEnv } from "./dropbox";
import { githubStorageFromEnv } from "./github";
import { r2StorageFromEnv } from "./r2";
import { s3StorageFromEnv } from "./s3";
import type { StorageEnvConfig } from "./schema";
import type { VaultStorage } from "./types";

export function storageFromEnv(
	config: StorageEnvConfig,
	env: Env,
): VaultStorage {
	switch (config.VAULT_STORAGE) {
		case "github":
			return githubStorageFromEnv(config);
		case "r2":
			return r2StorageFromEnv(env);
		case "s3":
			return s3StorageFromEnv(config);
		case "dropbox":
			return dropboxStorageFromEnv(config);
	}
}
