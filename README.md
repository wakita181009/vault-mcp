# vault-mcp

[![Release](https://img.shields.io/github/v/release/wakita181009/vault-mcp)](https://github.com/wakita181009/vault-mcp/releases/latest)
[![codecov](https://codecov.io/gh/wakita181009/vault-mcp/branch/main/graph/badge.svg)](https://codecov.io/gh/wakita181009/vault-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Authenticated **remote MCP server** on Cloudflare Workers that exposes a private Obsidian vault —
hosted in a GitHub repo (default), a Cloudflare R2 bucket, any S3-compatible bucket, or a Dropbox
app folder — to both
**claude.ai** (Web / Desktop / iPhone) and **Claude Code** — one free deployment serving every Claude surface. It reads notes,
creates/overwrites them, and deletes them; it never renames or moves. On GitHub every mutation is a
git commit, so overwrites and deletes stay revertable; R2 and S3 keep no history, and Dropbox only
its own file version history.

It works against the vault through the GitHub API, an R2 binding, the S3 API, or the Dropbox API, so the vault can stay private
and there is no always-on machine to maintain. Deploy your own instance with C3 (one command) or clone it
manually — both are covered below. Your vault target is set via secrets, so the committed config
ships generic.

## What it does

- **Auth:** OAuth via [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider),
  delegating sign-in to **GitHub** (default), **Google** (`AUTH_PROVIDER=google`), or any **OpenID
  Connect** IdP (`AUTH_PROVIDER=oidc`). Only identities on the provider's allowlist
  (`VAULT_ALLOWED_GITHUB_LOGINS` / `VAULT_ALLOWED_GOOGLE_EMAILS` / `VAULT_ALLOWED_OIDC_EMAILS`) get any tools at all; anyone else is refused at the login callback, before a grant is issued.
- **Accesses the vault** through the GitHub API using a **separate fine-grained PAT**
  (`VAULT_GITHUB_TOKEN`) scoped to Contents Read + Write on the one vault repo — or, with
  `VAULT_STORAGE=r2`, from a **Cloudflare R2** bucket bound to the Worker — or, with
  `VAULT_STORAGE=s3`, from an **S3-compatible** bucket (AWS S3, Backblaze B2, MinIO, …) via
  bucket-scoped access keys — or, with `VAULT_STORAGE=dropbox`, from a **Dropbox** app folder
  (see [Storage backend](#storage-backend)).
- **Transport:** Streamable HTTP at `/mcp`.

### Tools

| Tool | Description |
| --- | --- |
| `list_notes` | List note (`.md`) paths, optionally scoped to a subdirectory. |
| `read_note` | Read the raw markdown of one note by vault-relative path. |
| `write_note` | Create a new note or overwrite an existing one (markdown paths only). |
| `delete_note` | Delete an existing note by path (markdown paths only; on GitHub, recorded as a revertable git commit). |
| `search_notes` | Content search (GitHub code search, indexed; R2/S3/Dropbox: bounded scan) + filename search, merged. |

## Two credentials, two jobs

| Purpose | Credential | Scope |
| --- | --- | --- |
| **Who may log in** | GitHub **OAuth App** (`GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`), Google **OAuth client** (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`), or an **OIDC client** (`OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET`) | `read:user` / `openid email profile` only |
| **What the server accesses** | **fine-grained PAT** (`VAULT_GITHUB_TOKEN`) | Contents: Read & Write, limited to your vault repo |

Keeping them separate means logging in never grants repo write via the OAuth app, and the
vault PAT is scoped to exactly one repo. **Keep the PAT scoped to that single repo** — this
server needs read and write on the vault, but nothing beyond it.

### Login provider

`AUTH_PROVIDER` selects who verifies the user; it defaults to `github`. Each provider has
its own OAuth app secrets and its own allowlist, because the identity it yields differs:

| `AUTH_PROVIDER` | OAuth app secrets | Allowlist (comma-separated) | Identity matched |
| --- | --- | --- | --- |
| `github` (default) | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | `VAULT_ALLOWED_GITHUB_LOGINS` | GitHub login |
| `google` | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `VAULT_ALLOWED_GOOGLE_EMAILS` | verified Google email (case-insensitive) |
| `oidc` | `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | `VAULT_ALLOWED_OIDC_EMAILS` | verified email from the IdP's `userinfo` (case-insensitive) |

Only the selected provider's keys are required. Accounts whose email is not verified are
rejected before the allowlist is consulted.

The `oidc` provider works with any OpenID Connect IdP — Microsoft Entra ID, Okta, Auth0,
Keycloak, Slack, … — and resolves its endpoints from
`<OIDC_ISSUER_URL>/.well-known/openid-configuration`. Two optional secrets tune it:

- `OIDC_DISPLAY_NAME` — the name shown on the approval dialog (default `OpenID`).
- `OIDC_ALLOW_UNVERIFIED_EMAIL=true` — accept a `userinfo` response that omits
  `email_verified`. Some IdPs (Entra ID among them) never send the claim, so without this the
  login is rejected. An explicit `email_verified: false` is rejected regardless. Only enable
  this on an IdP you control where every account's email is provisioned by an admin; on a
  multi-tenant or self-service IdP an attacker could register the allowlisted address.

### Storage backend

`VAULT_STORAGE` selects where the vault lives; it defaults to `github`.

| `VAULT_STORAGE` | Needs | Sync from Obsidian | Mutations |
| --- | --- | --- | --- |
| `github` (default) | `VAULT_GITHUB_TOKEN`, `VAULT_OWNER`, `VAULT_REPO` | Obsidian Git | git commits — revertable |
| `r2` | an R2 bucket bound as `VAULT_BUCKET` | any S3-compatible sync (e.g. Remotely Save) | overwrite/delete in place — **not** recoverable |
| `s3` | `VAULT_S3_BUCKET`, `VAULT_S3_REGION`, `VAULT_S3_ACCESS_KEY_ID`, `VAULT_S3_SECRET_ACCESS_KEY` | any S3-compatible sync (e.g. Remotely Save) | overwrite/delete in place — recoverable only with bucket versioning |
| `dropbox` | `VAULT_DROPBOX_APP_KEY`, `VAULT_DROPBOX_APP_SECRET`, `VAULT_DROPBOX_REFRESH_TOKEN` | the Dropbox desktop app (vault folder inside the app folder) | overwrite/delete in place — recoverable from Dropbox's version history / deleted files |

For `r2`, object keys must be vault-relative paths at the bucket root (sync with no remote
prefix and **encryption off** — the server reads plain markdown). The binding is not in the
committed `wrangler.jsonc`, so add it to your copy:

```jsonc
"r2_buckets": [{ "binding": "VAULT_BUCKET", "bucket_name": "<your-vault-bucket>" }]
```

then run `pnpm cf-typegen`. The binding reaches only that one bucket, and no storage secret
is needed. R2 has no content index, so `search_notes` scans up to the 500 most recently changed
visible notes per query
(listing is capped at 20,000 objects) to stay within the Workers subrequest limits. Check that
your sync plugin picks up notes the server writes before relying on it for two-way edits.

For `s3`, the object layout is the same as `r2` (vault-relative keys at the bucket root,
encryption off). Requests are SigV4-signed with an access key that must be limited to the one
vault bucket — for AWS, an IAM user with only this policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::<your-vault-bucket>"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::<your-vault-bucket>/*"
    }
  ]
}
```

Other providers have an equivalent (e.g. a Backblaze B2 application key restricted to one
bucket). Leave `VAULT_S3_ENDPOINT` unset for AWS (virtual-hosted URLs); set it for anything else,
e.g. `https://s3.us-west-004.backblazeb2.com`, and requests go path-style to
`<endpoint>/<bucket>/<key>`. It must be https (plain http is accepted only for `localhost`). For an
AWS bucket whose name contains dots, set `VAULT_S3_ENDPOINT=https://s3.<region>.amazonaws.com`
so TLS is not checked against `<bucket.with.dots>.s3…`.

Every S3 call is an external subrequest, and the Workers **Free** plan allows only **50 per
request**. So listing is capped at 5,000 objects and `search_notes` scans the **40** most
recently changed visible notes by default. On the Paid plan raise the scan with
`VAULT_S3_SEARCH_SCAN` (up to 1000). Turn on bucket versioning if you want overwrites and deletes
to be recoverable. An overwrite keeps the object's `x-amz-meta-*` user metadata (what sync plugins
store) but resets other attributes such as `Cache-Control`, tags, and storage class.

For `dropbox`, the vault is the **app folder** of a Dropbox app you create, so the token can reach
nothing else in your Dropbox:

1. In the [Dropbox App Console](https://www.dropbox.com/developers/apps), create an app with
   **Scoped access** and **App folder** access (never Full Dropbox). Under *Permissions*, enable
   `files.metadata.read`, `files.content.read`, and `files.content.write`, then submit.
2. Put the vault's contents directly in `Dropbox/Apps/<app name>/` (the folder name may be
   localized) — e.g. move the vault folder's contents there and open that folder as the vault in
   Obsidian desktop, with the Dropbox desktop app syncing it.
3. Dropbox only issues short-lived access tokens, so get a **refresh token** once. Open
   `https://www.dropbox.com/oauth2/authorize?client_id=<APP_KEY>&token_access_type=offline&response_type=code`,
   allow access, copy the code, and exchange it:

   ```bash
   curl https://api.dropboxapi.com/oauth2/token \
     -d grant_type=authorization_code -d code=<CODE> \
     -u <APP_KEY>:<APP_SECRET>
   ```

   Store `refresh_token` from the response as `VAULT_DROPBOX_REFRESH_TOKEN`. It does not expire
   until you revoke it (Dropbox → Settings → Connected apps).

The Worker mints a 4-hour access token from it and reuses it within an isolate. Dropbox paths
are case-insensitive, so `VAULT_ALLOWED_PREFIXES` / `VAULT_DENIED_PREFIXES` are matched ignoring
case for this backend (`.OBSIDIAN/x.md` is still hidden). Content search scans like S3 rather
than using Dropbox's search API, whose content search depends on the account's plan: the
Free plan's 50 subrequests cap listing at 10,000 entries and `search_notes` at the **40** most
recently changed visible notes; raise the scan with `VAULT_DROPBOX_SEARCH_SCAN` (up to 1000) on
the Paid plan. Deletes are pinned to the file revision just looked up, so a folder is never
deleted.

## Access scope

Path visibility is controlled by two settings that default in `src/config.ts`; override
either per deploy with a secret of the same name (`wrangler secret put`):

- `VAULT_ALLOWED_PREFIXES` — if non-empty, only paths under these prefixes are exposed (default: empty = whole repo).
- `VAULT_DENIED_PREFIXES` — always hidden (default: `.git/,.obsidian/,.claude/`).

`read_note`, `write_note`, and `delete_note` all reject absolute paths and `..` traversal, and
`write_note`/`delete_note` only accept markdown paths — the deny/allow policy applies equally to
reads, writes, and deletes, so a mutation can never escape into `.git/`, `.obsidian/`, or agent
dirs. To hide (and block writes/deletes to) additional folders, override `VAULT_DENIED_PREFIXES`
with your extra prefixes.

## Quick start (C3)

Scaffold your own copy with Cloudflare's [C3](https://developers.cloudflare.com/pages/get-started/c3/):

```bash
npm create cloudflare@latest vault-mcp -- --template wakita181009/vault-mcp
cd vault-mcp
```

That clones the project and installs dependencies — but not the one-time setup:
you still create the KV namespace, the OAuth app (GitHub or Google), and the fine-grained PAT
(Contents: Read and write), and set the secrets. Continue with [Setup](#setup) from **step 2** (step 1 is done for
you). Cloning the repo directly works too; then start from step 0.

## Setup

### 0. Prereqs

```bash
pnpm install
pnpm exec wrangler login    # Cloudflare auth
```

### 1. Point it at your vault

Your vault target (`VAULT_OWNER` / `VAULT_REPO`) and login allowlist
(`VAULT_ALLOWED_GITHUB_LOGINS` or `VAULT_ALLOWED_GOOGLE_EMAILS`) are **secrets**, set in step 5 — you don't edit
`wrangler.jsonc` to point it at your repo. The committed `wrangler.jsonc` ships
generic; its only per-deploy value is the KV namespace id (step 2). Everything
else defaults in `src/config.ts` and is optional — override any of these per deploy
with `wrangler secret put <NAME>`:

- `VAULT_BRANCH` — branch of the vault repo to read (default `main`).
- `VAULT_ALLOWED_PREFIXES` / `VAULT_DENIED_PREFIXES` — see [Access scope](#access-scope) above.

### 2. Create the KV namespace (stores OAuth grants)

```bash
pnpm exec wrangler kv namespace create OAUTH_KV
```

Put the returned `id` into `wrangler.jsonc` under `kv_namespaces[0].id`.

### 3. Create the PAT for accessing the vault

GitHub → Settings → Developer settings → **Fine-grained tokens** → Generate:

- Resource owner: your account, Repository access: **Only** your vault repo
- Permissions: **Contents → Read and write**

Save the token for `VAULT_GITHUB_TOKEN` below.

### 4. Create the OAuth app for login

Pick one provider (see [Login provider](#login-provider)). Either way you need **two** apps
(or one with a second callback): local + production. The callback URL is `<origin>/callback`:

- **Local:** `http://localhost:8788/callback`
- **Prod:** `https://vault-mcp.<subdomain>.workers.dev/callback`

**GitHub (default):** GitHub → Settings → Developer settings → **OAuth Apps** → New. Note the
Client ID and generate a Client Secret (`GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`).

**Google:** Google Cloud Console → APIs & Services → **Credentials** → Create OAuth client ID
(type: Web application) with the callback above as an authorized redirect URI; configure the
OAuth consent screen if prompted. Note the Client ID and Client Secret
(`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`) and set `AUTH_PROVIDER=google`.

**OIDC:** register a confidential web client with your IdP, add the callback above as a
redirect URI, and grant it the `openid`, `email`, and `profile` scopes. Note the issuer URL
(e.g. `https://login.microsoftonline.com/<tenant-id>/v2.0` for Entra ID, or
`https://<org>.okta.com` for Okta), the Client ID, and the Client Secret
(`OIDC_ISSUER_URL` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET`) and set `AUTH_PROVIDER=oidc`.

### 5a. Run locally

```bash
cp .dev.vars.example .dev.vars    # LOCAL OAuth app, PAT, vault owner/repo, allowlist
openssl rand -hex 32              # value for COOKIE_ENCRYPTION_KEY
pnpm dev                          # http://localhost:8788/mcp
```

Test with the MCP inspector:

```bash
pnpm dlx @modelcontextprotocol/inspector@latest
# connect to http://localhost:8788/mcp, complete the login
```

### 5b. Deploy to production

```bash
pnpm exec wrangler secret put GITHUB_CLIENT_ID            # PROD OAuth app (GitHub login)
pnpm exec wrangler secret put GITHUB_CLIENT_SECRET
pnpm exec wrangler secret put VAULT_ALLOWED_GITHUB_LOGINS # comma-separated allowed GitHub logins
pnpm exec wrangler secret put COOKIE_ENCRYPTION_KEY       # openssl rand -hex 32
pnpm exec wrangler secret put VAULT_GITHUB_TOKEN          # fine-grained PAT, Contents R/W on the vault repo
pnpm exec wrangler secret put VAULT_OWNER                 # GitHub owner of the vault repo
pnpm exec wrangler secret put VAULT_REPO                  # vault repo name
pnpm run deploy
```

For Google login, replace the first three secrets with:

```bash
pnpm exec wrangler secret put AUTH_PROVIDER               # google
pnpm exec wrangler secret put GOOGLE_CLIENT_ID            # PROD OAuth client (Google login)
pnpm exec wrangler secret put GOOGLE_CLIENT_SECRET
pnpm exec wrangler secret put VAULT_ALLOWED_GOOGLE_EMAILS # comma-separated allowed Google emails
```

For a generic OIDC IdP, replace them with:

```bash
pnpm exec wrangler secret put AUTH_PROVIDER               # oidc
pnpm exec wrangler secret put OIDC_ISSUER_URL             # e.g. https://login.microsoftonline.com/<tenant-id>/v2.0
pnpm exec wrangler secret put OIDC_CLIENT_ID              # PROD OIDC client
pnpm exec wrangler secret put OIDC_CLIENT_SECRET
pnpm exec wrangler secret put VAULT_ALLOWED_OIDC_EMAILS   # comma-separated allowed emails
pnpm exec wrangler secret put OIDC_DISPLAY_NAME           # optional, e.g. "Acme SSO"
pnpm exec wrangler secret put OIDC_ALLOW_UNVERIFIED_EMAIL # optional: "true" for IdPs that omit email_verified
```

For an R2 vault, add the `VAULT_BUCKET` binding (see [Storage backend](#storage-backend)) and
replace the three `VAULT_GITHUB_TOKEN` / `VAULT_OWNER` / `VAULT_REPO` secrets with:

```bash
pnpm exec wrangler secret put VAULT_STORAGE               # r2
```

For an S3-compatible vault, replace the same three secrets with:

```bash
pnpm exec wrangler secret put VAULT_STORAGE               # s3
pnpm exec wrangler secret put VAULT_S3_BUCKET
pnpm exec wrangler secret put VAULT_S3_REGION             # e.g. us-east-1, us-west-004 (B2)
pnpm exec wrangler secret put VAULT_S3_ACCESS_KEY_ID      # bucket-scoped key (see Storage backend)
pnpm exec wrangler secret put VAULT_S3_SECRET_ACCESS_KEY
pnpm exec wrangler secret put VAULT_S3_ENDPOINT           # omit for AWS; e.g. https://s3.us-west-004.backblazeb2.com
pnpm exec wrangler secret put VAULT_S3_SEARCH_SCAN        # optional, Paid plan only: e.g. 500
```

For a Dropbox vault, replace the same three secrets with:

```bash
pnpm exec wrangler secret put VAULT_STORAGE               # dropbox
pnpm exec wrangler secret put VAULT_DROPBOX_APP_KEY
pnpm exec wrangler secret put VAULT_DROPBOX_APP_SECRET
pnpm exec wrangler secret put VAULT_DROPBOX_REFRESH_TOKEN # see Storage backend
pnpm exec wrangler secret put VAULT_DROPBOX_SEARCH_SCAN   # optional, Paid plan only: e.g. 500
```

Endpoint: `https://vault-mcp.<subdomain>.workers.dev/mcp`

### 6. Connect the clients

- **claude.ai (Web):** Settings → Connectors → add custom connector with the `/mcp` URL.
  Registration is Web-only; it then syncs to Desktop and the iPhone app.
- **Claude Code:** `claude mcp add --transport http vault https://vault-mcp.<subdomain>.workers.dev/mcp`
  (completes the OAuth flow in the browser). Works even on a Mac that has not cloned the vault.

## Development

```bash
pnpm typecheck     # verify generated Worker types, then run tsc --noEmit
pnpm lint          # biome check: lint + format check (pnpm lint:fix applies both)
pnpm test          # vitest run
pnpm cf-typegen    # regenerate worker-configuration.d.ts after editing wrangler.jsonc
pnpm dev           # local Worker at :8788 (vite dev + @cloudflare/vite-plugin)
pnpm build         # vite build → dist/vault_mcp (bundle + generated wrangler.json)
```

Secrets are typed in `src/env.d.ts` (they are not part of the `wrangler types` output).
After changing `wrangler.jsonc` bindings/vars, rerun `pnpm cf-typegen`.

### Build pipeline

The Worker is built with Vite via [`@cloudflare/vite-plugin`](https://developers.cloudflare.com/workers/vite-plugin/).
`vite build` writes the bundle and a generated `wrangler.json` to `dist/vault_mcp/`,
plus a `.wrangler/deploy/config.json` redirect so a plain `wrangler deploy` (and
`wrangler deploy --dry-run`) picks up the built output. `pnpm deploy` chains both steps.

MCP tool input schemas live in `src/schemas.ts` (plain Zod, no other imports) and are
compiled at build time by [`zod-aot`](https://github.com/wakita181009/zod-aot)
(`autoDiscover` scoped to that file — it executes matched files during the build, so the
schema module must stay side-effect free). Inspect compilation coverage with:

```bash
pnpm exec zod-aot check src/schemas.ts --auto-discover
```

## Layout

```
src/
├── index.ts                   # Worker entry: stateless MCP handler; registers the tools
├── oauth-provider.ts          # OAuthProvider built per request (canonical resource = origin + /mcp)
├── schemas.ts                 # MCP tool input schemas (compiled at build time by zod-aot)
├── tools.ts                   # MCP tool handlers (list/read/write/delete/search) + result & allowlist helpers
├── guard.ts                   # login-allowlist gate wrapping the MCP API handler (per AUTH_PROVIDER)
├── vault.ts                   # Backend-agnostic policy layer: list/read/write/delete/search + path guards
├── storage/
│   ├── index.ts               # storageFromEnv: picks the backend from VAULT_STORAGE
│   ├── schema.ts              # storageEnvSchema: VAULT_STORAGE union of the backend schemas
│   ├── types.ts               # VaultStorage interface every backend implements (+ VaultError)
│   ├── github/                # GitHub API backend (Octokit): index.ts + schema.ts (env keys)
│   ├── scan-search.ts         # bounded recency-ordered content scan shared by r2, s3, and dropbox
│   ├── r2/                    # Cloudflare R2 backend (VAULT_BUCKET binding): index.ts + schema.ts
│   ├── s3/                    # S3-compatible backend (aws4fetch SigV4): index.ts + xml.ts + schema.ts
│   └── dropbox/               # Dropbox app-folder backend (refresh-token auth): index.ts + schema.ts
├── config.ts                  # common env schema + defaults; parseEnv composes auth + storage
├── env.d.ts                   # secret bindings type augmentation
└── auth/
    ├── handler.ts             # provider-agnostic OAuth login flow (Hono)
    ├── approval-dialog.ts     # OAuth approval dialog + HTML sanitization
    ├── session.ts             # OAuth state / CSRF / approved-clients cookie
    ├── upstream.ts            # upstream OAuth authorize URL + token exchange
    ├── props.ts               # identity captured at login, surfaced to the MCP handler as ctx.props
    └── providers/             # upstream identity providers (selector in index.ts)
        ├── types.ts           # UpstreamProvider interface
        ├── schema.ts          # authEnvSchema: AUTH_PROVIDER union of the provider schemas
        ├── github/            # index.ts + schema.ts (env keys)
        ├── google/            # preset of the OIDC factory with pinned endpoints; index.ts + schema.ts
        └── oidc/              # generic OIDC: factory + provider, discovery, fetch options, schema
```

Tests live in `tests/` (Vitest), mirroring the `src/` layout.

To add another data source, implement `VaultStorage` from `src/storage/types.ts`, add a zod-only `src/storage/<name>/schema.ts` to
`storageEnvSchema` (`src/storage/schema.ts`), and construct it in `storageFromEnv` (`src/storage/index.ts`). Backends only move bytes; path policy stays in `VaultClient`. A backend that resolves paths
case-insensitively must set `caseInsensitivePaths` so the prefix policy folds case.

Derived from Cloudflare's `remote-mcp-github-oauth` template.
