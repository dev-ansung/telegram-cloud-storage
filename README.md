# Telegram Cloud Storage

Self-hosted file storage that uses Telegram as its only file-content
backend. A **Cloudflare Worker** serves the API and an admin
dashboard, **Cloudflare D1** stores metadata, and a pool of
**Telegram bots** stores the file bytes as document messages in a
private channel. No R2, S3, MTProto, or Telegram user sessions.

Files are split into 16 MiB chunks and **striped across the bot
pool**, so upload speed scales with the number of bots. Uploads are
resumable, downloads stream with HTTP Range support, and a dead bot
does not block your files while another pool bot survives.

The full implementation contract is in
[`TECHNICAL.md`](./TECHNICAL.md). This README is the front door:
what it is, how to run your own instance, and where details live.

## Status

- **Phase 1 is implemented and live-verified** end to end against a
  real Telegram channel and Cloudflare deployment.
- **Not production-ready.** No load testing, no operational
  runbooks yet (release gates: TECHNICAL.md §18.4).
- **MCP is live.** Stateless Streamable HTTP at `/mcp` with scoped
  bearer auth (contract: TECHNICAL.md §15). License: MIT.

## How it works

- **Chunks.** A file is split into 16 MiB chunks
  (`16,777,216` bytes). Each chunk is one Telegram document message.
  D1 records which bot posted it, in which channel, with which
  credential version — that record is never rewritten.
- **Striping.** At upload creation, chunks are assigned to the
  enabled bots by weighted round-robin. Each bot's `priority`
  (default 100) is its weight: priority 200 gets twice the chunks
  of priority 100. The assignment is persisted with the session.
- **One part in flight per bot.** Clients send each bot's parts one
  at a time. Parallelism comes only from having more bots, never
  from concurrent parts to a single bot — that keeps each bot
  comfortably inside Telegram's rate limits.
- **Deduplication.** A chunk whose exact bytes are already stored is
  reused instead of sent to Telegram again — duplicate files, shared
  chunks, and repeats inside one file all share one physical
  document, with independent file IDs and deletion. A message is
  physically deleted only when the last reference goes. Clients
  still upload every byte; there is no hash preflight yet
  (TECHNICAL.md §8.7).
- **Resumable uploads.** Upload status reports which parts are
  accepted and which are missing. Re-sending a part with identical
  bytes is a no-op; different bytes for the same part conflict.
  Sessions expire after 1 hour by default.
- **Bot failure mid-upload.** If a bot hard-fails (dead token,
  kicked, permission lost), its unlanded chunks are re-placed onto
  the remaining healthy bots and the part retries inside the same
  request. The client sees one slow part, not an error.
- **Streaming downloads.** Chunks are fetched in order, each from
  its own bot, SHA-256-verified before being sent, and streamed —
  the whole file is never buffered. A single HTTP `Range` fetches
  only the chunks it intersects, so video seeking works.
- **Bot failure at download.** Telegram `file_id`s are per-bot, so a
  sibling bot cannot fetch a dead bot's chunk directly. Instead it
  forwards the chunk's message inside the channel, receives a fresh
  `file_id` valid for itself, and downloads that
  (TECHNICAL.md §9.4). One surviving bot can read every file.
- **Deletion.** Deleting a file hides it immediately and queues a
  background cleanup job that deletes the Telegram messages.
  Physical deletion needs the bots to have delete permission in the
  channel; without it, cleanup cannot remove the messages.
- **Auth.** Management endpoints require a scoped bearer token
  (stored only as a SHA-256 hash). File bytes move through
  short-lived HMAC-signed transfer URLs. Bot tokens are encrypted
  in D1 with AES-256-GCM and managed at runtime, no redeploy.

``` text
Applications / dashboard
          |
   Cloudflare Worker ---- Cloudflare D1 (metadata, sessions, jobs)
          |
   Telegram Bot API
     |         |         |
   Bot A     Bot B     Bot C      <- all admins of one private channel
     \         |         /
      chunk messages (16 MiB each)
```

A **destination** is one bot paired with the channel. All pool bots
are admins of the *same* private channel — that shared channel is
what lets a surviving bot retrieve a dead bot's chunks.

Telegram is not object storage: Bot API limits, channel
permissions, and the bots/channel continuing to exist all bound
this design. Keep independent backups of irreplaceable data.

## Quick start

You need a Telegram account, a Cloudflare account, and Node.js.
All values below are examples — substitute your own.

### 1. Create the bots and channel (Telegram)

1. Create one or more bots with [@BotFather](https://t.me/BotFather)
   (`/newbot`). Save each bot token; you will paste it into the
   dashboard later. More bots = faster uploads.
2. Create **one private channel** to hold the chunk messages.
3. Add every bot as an administrator of that channel, with
   permission to post messages. Grant **delete messages**
   permission too, or physical cleanup (and removal of forwarded
   failover copies) will not work.
4. Note the channel's numeric `chat_id` (looks like
   `-1001234567890`). One way: forward any message from the channel
   to a chat-ID helper bot you trust and read the forwarded-from ID.

### 2. Create the database and deploy (Cloudflare)

``` bash
git clone https://github.com/dev-ansung/telegram-cloud-storage
cd telegram-cloud-storage
npm install

# Create the D1 database; note the database_id it prints.
npx wrangler d1 create telegram-cloud-storage
```

Edit `wrangler.jsonc` (it is a template):

- Replace `YOUR_DATABASE_ID` with the ID from the previous step.
- Replace the route pattern `storage.example.com` with your own
  hostname, or delete the `routes` block to use the default
  `*.workers.dev` subdomain.

Generate and store the two Worker secrets:

``` bash
# MASTER_ENCRYPTION_KEY must be base64 of exactly 32 random bytes.
# It encrypts bot tokens in D1. Back it up offline: losing it makes
# stored bot credentials unrecoverable.
openssl rand -base64 32 | npx wrangler secret put MASTER_ENCRYPTION_KEY

# SIGNING_SECRET signs transfer URLs. Any high-entropy value works.
openssl rand -base64 48 | npx wrangler secret put SIGNING_SECRET
```

Apply migrations and deploy:

``` bash
npx wrangler d1 migrations apply telegram-cloud-storage --remote
npm run deploy
```

Check it is up: `GET https://storage.example.com/healthz` should
return `{"ok":true}` (use your hostname).

### 3. Create your first API token

There is no sign-up endpoint. The first token is inserted directly
into D1; only its SHA-256 hash is stored.

``` bash
# Generate a token and keep the plaintext somewhere safe.
TOKEN="tcs_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
echo "$TOKEN"
printf %s "$TOKEN" | shasum -a 256   # copy the hex digest
```

Insert the hash with the scopes you want. This example grants all
12 scopes (an admin token — treat it like a password):

``` bash
npx wrangler d1 execute telegram-cloud-storage --remote --command \
"INSERT INTO api_tokens (id, name, token_hash, scopes_json, created_at)
 VALUES ('tok_admin', 'admin', '<SHA256_HEX_FROM_ABOVE>',
 '[\"uploads:create\",\"uploads:read\",\"uploads:complete\",\"uploads:cancel\",\"files:read\",\"files:download\",\"files:delete\",\"channels:read\",\"channels:write\",\"channels:delete\",\"credentials:write\",\"stats:read\"]',
 strftime('%Y-%m-%dT%H:%M:%SZ','now'));"
```

That SQL is only for the first token. After that, use **Settings →
Tokens** in the dashboard: create one token per client or device
from a preset (Admin, Files, Upload & download, Read only), or set
your own memorable value, and revoke tokens there. Scope list and
token rules: TECHNICAL.md §12.

### 4. Register your bots

Open `https://storage.example.com/dashboard`. Paste your API token
to connect, go to
**Settings**, and use **Add bot** once per bot: paste the bot token
and the channel `chat_id`, leave the name blank to default to the
bot's username. The Worker verifies the token and channel access
before saving; the token is encrypted and never shown again.

Use **Refresh** in Settings to health-check every bot (a successful
Telegram `getMe` is the health signal; bots have no presence).

### 5. Upload your first file

Open your deployment root (`https://storage.example.com/`) and drop
a file — it chunks and stripes automatically — or use the API, see
the summary below. In the file list: **Open** plays/views playable files in
the browser, **Download** saves the file, **Copy signed link**
gives a short-lived shareable URL.

## Pages

`GET /` is the simple page: sign in with a password or token, drop a
file, see your files. Any valid token works, and the page adapts to
its scopes — Delete only exists when the token has `files:delete`.
It is a separate, much smaller build than the dashboard, so opening
it on a phone never downloads the admin tabs. Both pages share one
saved token per device.

## Dashboard

The Worker serves the dashboard at `GET /dashboard` (`GET /admin`
redirects there), a React + shadcn/ui app built to one self-contained HTML
file; every number comes live from the API. The page is
unauthenticated HTML — you paste an API token into it, it stays in
your browser's localStorage on that origin, is sent only as a
Bearer header to same-origin `/api/*`, and is cleared by
Disconnect or on a 401. No token is embedded in the page.

| Tab | What it does |
|---|---|
| Overview | Live stats: files, bytes, bots, cleanup queue |
| Telemetry | Local operational + audit logs by day: summary, filters, request timeline |
| Upload | Browser uploader; resumable if interrupted |
| Download | Paginated file list (server-side search/sort, deleted toggle), Open / Download / Copy signed link / Delete, and a Details drawer with chunk map, bots, hashes, and uploader |
| API | The REST contract, in-page |
| MCP | Connect an MCP client: endpoint, commands, tool inventory |
| Settings | Bot pool (Add bot / Edit bot / Refresh health), API tokens (create from presets, revoke), load-balancing pie with inline priority editing, cleanup-job lookup |

Priority is edited inline in the load-balancing legend in Settings;
the pie updates as you type and saves on blur/Enter. New bots
default to priority 100.

## API summary

All management endpoints require `Authorization: Bearer <API_TOKEN>`
with the matching scope. Errors use a stable envelope:
`{"error": {"code": "...", "message": "...", "request_id": "..."}}`.
Full contract: TECHNICAL.md §11.

Upload lifecycle:

1. `POST /api/uploads` — create a session. Body: `filename`,
   `mime_type`, `size`, optional `channel` (pin one destination
   instead of striping) and `allow_failover`. Returns `upload_id`,
   `upload_url`, `chunk_size`, `total_chunks`, `part_assignments`
   (which bot gets which part), and `expires_at`.
2. `PUT /transfer/uploads/{upload_id}/{part_number}?token=...` —
   send each part's raw bytes (`application/octet-stream`), one in
   flight per bot. The signed capability in `upload_url` authorizes
   this; no bearer token needed.
3. `GET /api/uploads/{upload_id}` — status: accepted parts, missing
   parts, current `part_assignments`. This is the resume endpoint.
4. `POST /api/uploads/{upload_id}/complete` — finalize into a file.
5. `DELETE /api/uploads/{upload_id}` — cancel and queue cleanup.

Other endpoints:

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/healthz` | Liveness (public) |
| `GET` | `/api/files` | List files (cursor-paginated) |
| `GET` | `/api/files/{id}` | File metadata |
| `GET`, `HEAD` | `/api/files/{id}/content` | Authenticated download; supports `Range` |
| `POST` | `/api/files/{id}/download-url` | Mint a signed download URL |
| `GET`, `HEAD` | `/transfer/downloads/{id}?token=...` | Signed download; supports `Range` |
| `DELETE` | `/api/files/{id}` | Logical delete + cleanup job |
| `GET` | `/api/admin/files` | Admin-only paginated file list (`page`, `page_size`, `sort`, `dir`, `q`, `include_deleted`) |
| `GET` | `/api/files/{id}/metadata` | Admin-only chunk map, manifest hash, bots, uploader |
| `GET` | `/api/cleanup-jobs/{id}` | Cleanup status |
| `GET` | `/api/stats` | File/bot/cleanup statistics |
| `GET` | `/api/me` | The calling token's name and scopes |
| `GET` | `/api/tokens` | List API tokens (full admin only) |
| `POST` | `/api/tokens` | Create a token: `preset` or `scopes`, optional own `value`; plaintext once |
| `DELETE` | `/api/tokens/{id}` | Revoke a token (full admin only) |
| `GET` | `/api/telemetry/events?day=YYYY-MM-DD` | Telemetry events for one day (`stats:read`) |
| `GET` | `/api/telemetry/summary?day=YYYY-MM-DD` | Telemetry summary for one day (`stats:read`) |
| `GET` | `/api/telemetry/archives` | Telemetry archive index (`stats:read`) |
| `GET` | `/api/telemetry/archives/{day}/download` | Decrypted telemetry log, JSONL (`stats:read`) |
| `GET` | `/api/channels` | List bots |
| `POST` | `/api/channels` | Add a bot + channel (name optional) |
| `GET` | `/api/channels/{id}` | One bot |
| `GET` | `/api/channels/{id}/health` | Is the bot reachable right now? |
| `PATCH` | `/api/channels/{id}` | Rename, change chat ID, priority, enabled |
| `POST` | `/api/channels/{id}/credentials` | Rotate bot token (new credential version) |
| `POST` | `/api/channels/{id}/credentials/{credential_id}/retire` | Retire an old credential version |
| `DELETE` | `/api/channels/{id}` | Disable a bot (history preserved) |
| `POST` | `/mcp` | MCP Streamable HTTP (scoped bearer token; tools filtered by scope) |

Download notes: playable types (video, audio, image, PDF, text)
are served inline so a signed link plays in the browser;
`?download=1` forces attachment. One `Range` per request;
unsatisfiable ranges return `416`. Deletion hides the file
immediately; Telegram message removal is asynchronous and
best-effort, reported per chunk by the cleanup job.

Never put bot tokens, bearer tokens, signed URLs, or Telegram file
URLs in logs or public messages. Signed URLs are bearer
credentials with a short lifetime.

## Telemetry

Local operational + audit telemetry only — no product analytics, no
phone-home. Every HTTP request, every Telegram Bot API attempt
(including retries and file downloads), and every database call is
recorded as one uniform event (route template / method / SQL
fingerprint, outcome, duration, actor/bot/resource IDs, byte counts).
Secrets, authorization headers, query strings, bodies, database
parameter values, filenames, chat IDs, signed URLs, and Telegram
file IDs are never stored. Audit is a filter over authenticated
mutating API events, not a separate log.

Backend telemetry days are UTC for simplicity; the dashboard
displays event times in local time. Today and yesterday (UTC) stay
hot in D1. Older days are archived by
cron to an encrypted regular file
(`telemetry-YYYY-MM-DD.jsonl.gz.enc`, AES-256-GCM with a
domain-separated subkey of `MASTER_ENCRYPTION_KEY`) stored through
the normal upload path — visible and counted like any file, but a
normal download only ever exposes ciphertext. Picking an older day
in the Telemetry tab loads and decrypts it in the Worker on demand;
there is no decrypted cache and no signed URL for decrypted logs.
Hot rows are deleted only after the archive manifest is confirmed,
so an archive failure keeps the rows. Losing
`MASTER_ENCRYPTION_KEY`, deleting an archive file, or losing every
bot makes that day's logs unreadable. Full design: TECHNICAL.md §17.

## MCP

Remote MCP over stateless Streamable HTTP at `POST /mcp` (JSON
responses, no session; `GET`/`DELETE` return `405`), authenticated
with a scoped bearer token on every request. `tools/list` only shows
tools the token's scopes allow, and handlers enforce the same scopes
as REST. Tools never carry file bytes: `create_upload` returns a
signed part URL template to PUT parts over HTTP (one part in flight
per bot, parallel only across bots), and `get_download_url` returns a
signed HTTP download URL.

``` bash
claude mcp add --transport http telegram-storage https://storage.example.com/mcp \
  --header "Authorization: Bearer YOUR_SCOPED_API_TOKEN"

export TELEGRAM_STORAGE_TOKEN=YOUR_SCOPED_API_TOKEN
codex mcp add telegram-storage --url https://storage.example.com/mcp \
  --bearer-token-env-var TELEGRAM_STORAGE_TOKEN
```

Tools — file/transfer: `create_upload`, `get_upload_status`,
`complete_upload`, `cancel_upload`, `list_files`, `get_file_info`,
`get_download_url`, `delete_file`, `get_cleanup_status`,
`get_storage_stats`; pool administration: `list_channels`,
`create_channel`, `update_channel`, `rotate_channel_credential`,
`retire_channel_credential`, `disable_channel` (TECHNICAL.md §15).
Give an agent only the scopes it needs; pool/credential mutation
needs admin scopes.

## Configuration

Bindings and secrets (see `wrangler.jsonc`):

| Name | Type | Purpose |
|---|---|---|
| `DB` | D1 binding | Metadata database |
| `MASTER_ENCRYPTION_KEY` | Worker secret | Base64 of 32 random bytes; encrypts bot tokens |
| `SIGNING_SECRET` | Worker secret | Signs transfer URLs |

Optional vars, with defaults: `CHUNK_SIZE` (16777216),
`MAX_FILE_SIZE` (10737418240, 10 GiB), `UPLOAD_TTL_SECONDS` (3600),
`DOWNLOAD_TTL_SECONDS` (900), `MAX_CONCURRENT_TELEGRAM_OPERATIONS`
(2), `MAX_PART_RETRIES` (3), `CLEANUP_BATCH_SIZE` (25). A cron
trigger (`*/5 * * * *`) reclaims expired sessions, runs cleanup,
and archives/prunes telemetry (TECHNICAL.md §16–§17).

Chunk size caution: 16 MiB fits the hosted Bot API's upload and
download limits with headroom. Do not raise it based on the upload
limit alone — downloads must also fit (TECHNICAL.md §6.1).

## Development

``` bash
npm install
npm run dev              # wrangler dev
npm test                 # Vitest suite (mock Telegram + SQLite fake D1)
npm run check            # the gate: Biome lint + typecheck + web freshness + tests
```

- **Page changes:** edit `web/`, then `npm run build:web`
  regenerates the committed `src/http/admin-html.ts` and
  `src/http/root-html.ts`. `npm run check` fails if either is stale,
  so commit them together.
- **Conventions:** Biome 1.9.4 lint/format; strict TypeScript
  (incl. `noUncheckedIndexedAccess`, `verbatimModuleSyntax`);
  2-space indent, double quotes, line width 100. CI runs
  `npm run check` on every push and pull request to `main`.
- **Local database:** `npx wrangler d1 migrations apply
  telegram-cloud-storage --local`.

## Limitations

- **No replication.** Each chunk exists once. Download failover
  needs at least one pool bot alive and still admin of the channel;
  if every bot dies or the channel is deleted, the data is gone.
- **Physical cleanup needs delete permission.** Without it,
  deleted files' messages (and forwarded failover copies) stay in
  the channel even though the files are gone from the API.
- **Telegram limits apply.** Bot API file-size and rate limits,
  channel permissions, and Telegram availability bound throughput
  and durability. This is not a substitute for real object storage
  or backups.
- **Not production-ready.** No load testing, no operational
  runbooks, and no alerting yet (TECHNICAL.md §18.4). Local
  telemetry exists (§17) but nothing pages you.

## Documentation

- [`TECHNICAL.md`](./TECHNICAL.md) — normative spec: pool model,
  striping and failover, schema, upload/download protocols, REST
  and MCP contracts, auth, encryption, configuration, operations,
  testing and release gates.
- [Telegram Bot API](https://core.telegram.org/bots/api)
- [Cloudflare Workers](https://developers.cloudflare.com/workers/)
  and [D1](https://developers.cloudflare.com/d1/) documentation
- [Model Context Protocol](https://modelcontextprotocol.io/specification)

## License

MIT — see [LICENSE](./LICENSE).
