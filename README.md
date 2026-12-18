# Telegram Cloud Storage

Self-hosted file storage with Telegram as the only file-content
backend. A **Cloudflare Worker** serves the API, web pages, and MCP
endpoint; **Cloudflare D1** stores metadata; a pool of **Telegram
bots** stores file bytes as document messages in one private
channel. No R2, S3, MTProto, or Telegram user sessions.

Files are split into 16 MiB chunks striped across the bots, so a
client that sends one part per bot in parallel uploads faster with
more bots. Uploads are resumable, downloads stream with HTTP Range,
and a surviving sibling bot can usually retrieve a dead bot's chunks.

**Status:** implemented and running a real deployment, but not
production-hardened — no load testing, alerting, or runbooks
([TECHNICAL.md](./TECHNICAL.md) §18.4). MIT licensed.

> **Single-tenant. There is no per-user ownership yet.** Scopes are
> the only boundary: any token with `files:read` sees every active
> file (including encrypted telemetry archives), `files:delete`
> deletes anyone's file, and upload sessions are not tied to their
> creator. Only hand tokens to people and agents you trust with the
> whole instance. Details: TECHNICAL.md §12.

## What it does

- **Striped, resumable uploads.** Chunks are assigned to enabled
  bots by weighted round-robin (`priority`, default 100, is the
  weight). Status reports accepted/missing parts; re-sending
  identical bytes is a no-op. Sessions expire after 1 hour by
  default and are not extended.
- **Bot failure mid-upload.** A hard failure (dead token, kicked,
  permission lost) re-places that bot's unlanded chunks onto the
  session's remaining bots and retries inside the same request, if
  one remains.
- **Streaming downloads.** Chunks are fetched in order, SHA-256
  verified, and streamed with one chunk prefetched. A single
  `Range` fetches only the chunks it touches, so video seeking
  works. Signed links last 15 minutes by default.
- **Bot failure at download.** Telegram `file_id`s are per-bot, so
  an enabled sibling bot in the same channel forwards the chunk
  message to get a `file_id` valid for itself (TECHNICAL.md §9.4).
  This needs that sibling to still be a channel admin.
- **Chunk deduplication.** An unpinned upload whose chunk bytes
  match a live, still-referenced chunk reuses that Telegram
  document. Clients still upload every byte — there is no hash
  preflight — and some duplicates survive races or predate dedup
  (§8.7).
- **Scoped tokens, signed transfers.** API tokens are stored as
  SHA-256 hashes; file bytes move through short-lived HMAC-signed
  URLs; bot tokens are AES-256-GCM encrypted in D1 and managed at
  runtime.
- **Local telemetry, REST, and MCP** (§15, §17). No phone-home.

Telegram is not object storage: Bot API limits, channel
permissions, and the bots/channel continuing to exist bound this
design. Each chunk exists once — keep independent backups of
irreplaceable data.

## Quick start

You need a Telegram account, a Cloudflare account, and **Node.js
24** (what CI uses; the tests need `node:sqlite`). Values below are
examples.

### 1. Bots and channel (Telegram)

1. Create one or more bots with [@BotFather](https://t.me/BotFather)
   (`/newbot`) and save each token. More bots = more parallel parts.
2. Create **one private channel** and add every bot as an
   administrator with post permission. Grant delete permission
   too, or physical cleanup may not be able to remove messages.
3. Note the channel's numeric `chat_id` (like `-1001234567890`),
   e.g. by forwarding a channel message to a chat-ID helper bot
   you trust.

All bots must admin the *same* channel — that is what lets a
sibling retrieve a dead bot's chunks.

### 2. Database, deploy, secrets (Cloudflare)

```bash
git clone https://github.com/dev-ansung/telegram-cloud-storage
cd telegram-cloud-storage
npm ci
npx wrangler login
npx wrangler d1 create telegram-cloud-storage   # note the database_id
```

Edit `wrangler.jsonc` (a template): replace `YOUR_DATABASE_ID`,
and either replace `storage.example.com` with a hostname **in a
Cloudflare zone on your account** (`custom_domain` requires it) or
delete the `routes` block to use `*.workers.dev`.

```bash
npx wrangler d1 migrations apply telegram-cloud-storage --remote
npm run deploy
```

Now the two secrets. Generate, **back up**, then store them —
losing `MASTER_ENCRYPTION_KEY` makes stored bot tokens (and
telemetry archives) unrecoverable:

```bash
MASTER_ENCRYPTION_KEY=$(openssl rand -base64 32)   # exactly 32 bytes, base64
SIGNING_SECRET=$(openssl rand -base64 48)
echo "$MASTER_ENCRYPTION_KEY"; echo "$SIGNING_SECRET"   # save both offline now
printf %s "$MASTER_ENCRYPTION_KEY" | npx wrangler secret put MASTER_ENCRYPTION_KEY
printf %s "$SIGNING_SECRET" | npx wrangler secret put SIGNING_SECRET
```

Config is validated before routing, so even `/healthz` returns 500
until valid secrets are set. After that,
`GET https://storage.example.com/healthz` returns `{"ok":true}`.

### 3. First API token

There is no sign-up endpoint; the first token goes directly into
D1 as a SHA-256 hash. This one has all 12 scopes (admin — treat it
like a password):

```bash
export TOKEN="tcs_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
echo "$TOKEN"   # save it; only the hash is stored
HASH=$(node -e 'console.log(require("crypto").createHash("sha256").update(process.env.TOKEN).digest("hex"))')
npx wrangler d1 execute telegram-cloud-storage --remote --command \
"INSERT INTO api_tokens (id, name, token_hash, scopes_json, created_at) VALUES ('tok_admin', 'admin', '$HASH', '[\"uploads:create\",\"uploads:read\",\"uploads:complete\",\"uploads:cancel\",\"files:read\",\"files:download\",\"files:delete\",\"channels:read\",\"channels:write\",\"channels:delete\",\"credentials:write\",\"stats:read\"]', strftime('%Y-%m-%dT%H:%M:%SZ','now'));"
```

After this, manage tokens in the dashboard (**Settings → Tokens**):
one per client or device, from a preset (Admin, Files, Upload &
download, Read only) or explicit scopes, optionally with your own
memorable value.

### 4. Register bots, upload a file

Open `https://storage.example.com/dashboard`, paste the admin
token, and in **Settings** use **Add bot** per bot (bot token +
channel `chat_id`; name defaults to the bot's username). The
Worker checks the token and channel access with `getMe`/`getChat`
before saving — it does not verify post/delete permission, so a
mis-permissioned bot fails on first use, not here.

Then open `https://storage.example.com/` and drop a file.

## Using it

- **`/`** — the simple page: sign in with any valid token, upload,
  list, open/download/delete as its scopes allow. Small separate
  build, phone-friendly.
- **`/dashboard`** (`/admin` redirects there) — admin only: it
  requires a full 12-scope token and sends limited tokens to `/`.
  Overview, Telemetry, Upload, Download (paginated, with a chunk
  Details drawer), API, MCP, and Settings (bots, tokens,
  load-balancing priority, cleanup lookup).

Both pages are unauthenticated HTML; the token you paste stays in
that origin's localStorage, is shared by both pages, and is sent
only as a Bearer header to same-origin `/api/*`.

### API in five steps

Bearer token with the matching scope; full contract in
TECHNICAL.md §11.

1. `POST /api/uploads` `{filename, mime_type, size}` (optional
   `channel` pin, `allow_failover`, `Idempotency-Key` header) →
   `201` with `upload_id`, `upload_url`, `chunk_size`,
   `total_chunks`, `part_assignments`, `expires_at`.
2. `PUT` each part's raw bytes to `upload_url` with `/{part_number}`
   inserted before `?token=...`. The signed capability authorizes
   it; no bearer token. Send one part in flight per bot — that
   scheduling is the client's job, not server-enforced.
3. `GET /api/uploads/{id}` — accepted/missing parts and current
   assignments. This is the resume endpoint.
4. `POST /api/uploads/{id}/complete` — publish the file
   (file ID = upload ID).
5. Download via `GET /api/files/{id}/content` (`files:read`) or
   mint a signed link with `POST /api/files/{id}/download-url`
   (`files:download`).

Zero-byte files are rejected; default max size is 10 GiB. Playable
types are served inline; `?download=1` on a signed link forces
attachment. Deleting hides a file immediately (`202`); Telegram
message removal is an asynchronous, best-effort cleanup job.

Never put bot tokens, bearer tokens, signed URLs, or Telegram file
URLs in logs or public messages. Signed URLs are bearer
credentials until they expire.

### MCP

Stateless Streamable HTTP at `POST /mcp`, scoped bearer token on
every request; `tools/list` shows only what the scopes allow.
Tools never carry file bytes — `create_upload` returns a signed
part-URL template, `get_download_url` a signed download URL. MCP
covers files, transfers, stats, and pool administration, **not**
tokens, telemetry, admin metadata, or health (§15).

```bash
claude mcp add --transport http telegram-storage https://storage.example.com/mcp \
  --header "Authorization: Bearer YOUR_SCOPED_API_TOKEN"

export TELEGRAM_STORAGE_TOKEN=YOUR_SCOPED_API_TOKEN
codex mcp add telegram-storage --url https://storage.example.com/mcp \
  --bearer-token-env-var TELEGRAM_STORAGE_TOKEN
```

Give an agent only the scopes it needs — remembering there is no
ownership, so `files:delete` means *any* file.

### Telemetry

Local operational/audit events only: HTTP requests, Telegram
attempts, app-context DB calls, cron. No bodies, query strings,
headers, parameter values, filenames, chat IDs, or secrets are
recorded as fields (§17 states the exact shape). Today and
yesterday (UTC) stay in D1; older days are cron-archived to an
encrypted regular file in Telegram and decrypted on demand in the
dashboard. Deleting an archive file or losing the master key loses
that day's logs.

## Configuration

`wrangler.jsonc` vars, all optional: `CHUNK_SIZE` (16 MiB, capped
at 20 MiB — downloads must fit the Bot API limit, not just
uploads), `MAX_FILE_SIZE` (10 GiB), `UPLOAD_TTL_SECONDS` (3600),
`DOWNLOAD_TTL_SECONDS` (900),
`MAX_CONCURRENT_TELEGRAM_OPERATIONS` (2), `MAX_PART_RETRIES` (3),
`CLEANUP_BATCH_SIZE` (25 jobs per cron run). Caps and meanings:
§16. A `*/5 * * * *` cron runs cleanup, reclaims expired uploads,
and archives telemetry.

## Development

```bash
npm ci
npm --prefix web ci     # web/ is a separate package; check rebuilds it
cp .env.example .dev.vars   # fill in both secrets, for wrangler dev
npx wrangler d1 migrations apply telegram-cloud-storage --local
npm run dev
npm run check           # Biome lint + typecheck + web freshness + tests
```

Page changes: edit `web/`, run `npm run build:web`, and commit the
regenerated `src/http/admin-html.ts` / `root-html.ts` with it —
`check` fails if either is stale. CI runs `npm run check` on Node
24 for pushes and PRs to `main`. Tests use a mock Telegram API and
SQLite fake D1; they are not a live end-to-end suite (§18).

## Limitations

- **No ownership, no replication.** See the box up top; each chunk
  is one Telegram message. If every bot dies, the channel is
  deleted, or D1 is lost, the data is gone.
- **Telegram limits apply** — file size, rate limits, permissions,
  availability. Rate limiting is retried, then surfaced; it never
  triggers failover.
- **Orphans are possible.** A Telegram send whose outcome is
  ambiguous (timeout after acceptance) is not reconciled; the
  message can stay in the channel unreferenced. This is accepted,
  not planned work (§10.3).
- **No key rotation.** One master key (version `1`), one signing
  secret; changing either is a manual, breaking operation (§13).
- **Not production-hardened.** No load test, alerting, runbooks, or
  tested backup/restore; MCP has not been verified with a second
  real client or mid-call disconnects (§18.4).

## Documentation

[`TECHNICAL.md`](./TECHNICAL.md) — how it actually works: pool,
striping, dedup, REST/MCP contracts, auth, telemetry, config,
decisions and limitations, testing.

## License

MIT — see [LICENSE](./LICENSE).
