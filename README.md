# ![Telegram Cloud Storage — self-hosted file storage with Telegram as the only backend, chunks striped across bots in one private channel](docs/banner.png)

A lightweight file storage service powered by Telegram and
Cloudflare Workers — no storage server, no VPS. Built for personal
storage and developer workflows. Bot API only: no MTProto, no
Telegram user sessions.

## Features

<table>
<tr>
<td align="center" width="33%" valign="top"><img src="docs/features/large-files.webp" width="300" alt="A document labeled 10 GiB"><br><strong>Large files</strong><br><sub>Up to 10 GiB by default</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/parallel-transfers.webp" width="300" alt="Three bots each transferring a chunk"><br><strong>Parallel transfers</strong><br><sub>Chunks across multiple bots</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/automatic-failover.webp" width="300" alt="A failed bot handing work to two healthy bots"><br><strong>Automatic failover</strong><br><sub>Siblings cover a failed bot</sub></td>
</tr>
<tr>
<td align="center" width="33%" valign="top"><img src="docs/features/deduplication.webp" width="300" alt="Two files sharing stored chunks"><br><strong>Deduplication</strong><br><sub>Identical chunks reused</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/media-streaming.webp" width="300" alt="A video player with a seek bar"><br><strong>Media streaming</strong><br><sub>Play and seek with HTTP Range</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/resumable-uploads.webp" width="300" alt="Completed chunks and an upload resuming"><br><strong>Resumable uploads</strong><br><sub>Continue where you left off</sub></td>
</tr>
<tr>
<td align="center" width="33%" valign="top"><img src="docs/features/rest-mcp.webp" width="300" alt="A terminal with an MCP badge"><br><strong>REST &amp; MCP</strong><br><sub>For apps and AI agents</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/file-ownership.webp" width="300" alt="Two owners, each with their own files"><br><strong>File ownership</strong><br><sub>Tokens see their owner's files</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/serverless.webp" width="300" alt="A database in a cloud"><br><strong>Serverless</strong><br><sub>Cloudflare Workers + D1</sub></td>
</tr>
</table>

### Developer capabilities

- **Dashboard** — browse files, manage bots and tokens, inspect
  every file's chunk map, watch local telemetry. No external
  telemetry.
- **Expiring links** — signed download URLs for sharing a file
  without handing out a token, with a configurable lifetime.
- **Transfer mechanics** — 16 MiB chunks, one part in flight per
  bot (add bots, add parallelism); dedup happens server-side on
  each uploaded chunk; streaming is HTTP `Range`, fetching only the
  chunks it touches.

## Screenshots

Drop a file in, then open, download, share a signed link, or
delete it:

![The files page: a drop zone, then every file with open, download, copy a signed link, or delete](docs/screenshots/files.png)

Every chunk is inspectable — which bot holds it, its hash, message
id, and whether another file shares it:

<img src="docs/screenshots/file-details.png" width="620" alt="Admin file details: an 11-chunk video striped across four bots, each chunk with its bot, message id, and hash, one chunk shared with another file">

## How it works

Files split into 16 MiB chunks, striped across a pool of Telegram
bots into one private channel. The Worker coordinates auth,
placement, dedup, and streaming; D1 holds only metadata and chunk
maps. Downloads reassemble chunks on the fly, SHA-256 verified.
Clients see one storage API however many bots are behind it.

## Quick start

You need a Telegram account, a Cloudflare account, and **Node.js
24** (what CI uses; the tests need `node:sqlite`). Values below are
examples.

### 1. Bots and channel (Telegram)

1. Create one or more bots with [@BotFather](https://t.me/BotFather)
   (`/newbot`) and save each token. More bots = more parallel parts.
2. Create **one private channel** and add every bot as an
   administrator with post and delete permission — delete is what
   lets physical cleanup remove messages.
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

Config is validated before routing: `/healthz` returns 500 until
valid secrets are set. After that,
`GET https://storage.example.com/healthz` returns `{"ok":true}`.

### 3. First API token

The first token is created directly in D1 as a SHA-256 hash. This one has all 12 scopes (admin — treat it
like a password):

```bash
export TOKEN="tcs_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
echo "$TOKEN"   # save it; only the hash is stored
HASH=$(node -e 'console.log(require("crypto").createHash("sha256").update(process.env.TOKEN).digest("hex"))')
npx wrangler d1 execute telegram-cloud-storage --remote --command \
"INSERT INTO api_tokens (id, name, token_hash, scopes_json, created_at) VALUES ('tok_admin', 'admin', '$HASH', '[\"uploads:create\",\"uploads:read\",\"uploads:complete\",\"uploads:cancel\",\"files:read\",\"files:download\",\"files:delete\",\"channels:read\",\"channels:write\",\"channels:delete\",\"credentials:write\",\"stats:read\"]', strftime('%Y-%m-%dT%H:%M:%SZ','now'));"
```

`owner_id` defaults to the seeded
`Default` owner (`owner_default`). After this, manage tokens in the
dashboard (**Settings → Tokens**): one per client or device, each
assigned to an owner (existing, or a new name), from a preset
(Admin, Files, Upload & download, Read only) or explicit scopes,
optionally with your own memorable value.

### 4. Register bots, upload a file

Open `https://storage.example.com/dashboard`, paste the admin
token, and in **Settings** use **Add bot** per bot (bot token +
channel `chat_id`; name defaults to the bot's username). The
Worker checks the token and channel access with `getMe`/`getChat`
before saving. Post/delete permission is exercised on first use,
so set both when adding the bot to the channel.

Then open `https://storage.example.com/` and drop a file.

## Usage

`/` is the simple files page — any valid token, phone-friendly.
`/dashboard` is admin only (full 12-scope token; `/admin` redirects
there). Both are unauthenticated HTML; the token you paste stays in
that origin's localStorage and is sent only as a Bearer token to
same-origin `/api/*`.

### API in five steps

Bearer token with the matching scope; full contract in
TECHNICAL.md §11.

1. `POST /api/uploads` `{filename, mime_type, size}` (optional
   `channel` pin, `allow_failover`, `Idempotency-Key` header) →
   `201` with `upload_id`, `upload_url`, `chunk_size`,
   `total_chunks`, `part_assignments`, `expires_at`.
2. `PUT` each part's raw bytes to `upload_url` with `/{part_number}`
   inserted before `?token=...`. The signed capability authorizes
   it; no bearer token. Send one part in flight per bot;
   concurrency scheduling is client-side.
3. `GET /api/uploads/{id}` — accepted/missing parts and current
   assignments. This is the resume endpoint.
4. `POST /api/uploads/{id}/complete` — publish the file
   (file ID = upload ID).
5. Download via `GET /api/files/{id}/content` (`files:download`) or
   mint a signed link with `POST /api/files/{id}/download-url`
   (`files:download`).

Zero-byte files are rejected. Playable types are served inline; `?download=1` on a signed link forces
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
covers files, transfers, stats, and pool administration; tokens,
telemetry, admin metadata, and health stay in REST and the
dashboard (§15).

```bash
claude mcp add --transport http telegram-storage https://storage.example.com/mcp \
  --header "Authorization: Bearer YOUR_SCOPED_API_TOKEN"

export TELEGRAM_STORAGE_TOKEN=YOUR_SCOPED_API_TOKEN
codex mcp add telegram-storage --url https://storage.example.com/mcp \
  --bearer-token-env-var TELEGRAM_STORAGE_TOKEN
```

Give an agent only the scopes it needs, under its own owner if it
should not touch your files: a non-admin token lists and reaches
only its owner's files, and another owner's file ID is a plain 404.
A full 12-scope token is admin for the whole instance, whichever
owner it belongs to.

### Telemetry

Local operational/audit events only — HTTP, Telegram, DB, cron; no
bodies, headers, filenames, chat IDs, or secrets (§17). Two UTC days
in D1; older days are cron-archived to Telegram and read back in the
dashboard. Deleting an archive or losing the master key loses that day.

## Configuration

`wrangler.jsonc` vars, all optional: `CHUNK_SIZE` (16 MiB, capped
at 20 MiB — downloads must fit the Bot API limit, not just
uploads), `MAX_FILE_SIZE` (10 GiB), `UPLOAD_TTL_SECONDS` (3600),
`DOWNLOAD_TTL_SECONDS` (900),
`MAX_CONCURRENT_TELEGRAM_OPERATIONS` (2), `MAX_PART_RETRIES` (3),
`CLEANUP_BATCH_SIZE` (25 jobs per cron run). Caps and meanings:
§16. A `*/5 * * * *` cron runs cleanup, reclaims expired uploads,
and archives telemetry.

## Project status & limitations

Running in a real deployment, scoped for personal self-hosted
operation. Load testing, alerting, runbooks, and tested
backup/restore are outside the current release
([TECHNICAL.md](./TECHNICAL.md) §18.4); second-client MCP and
mid-call disconnect verification is pending. Cloudflare free tier
is untested: hashing and streaming 16 MiB chunks may hit free-plan
CPU/subrequest limits.

- **Ownership and access model.** Tokens belong to an owner,
  and the normal file list shows only that owner's files — even for
  the admin, whose all-owners view is the dashboard. Direct access
  by ID is the owner plus any full 12-scope (admin) token, which is
  a superuser for the whole instance. Owners are created by the
  admin when minting a token; sharing between owners, quotas,
  ownership transfer, and sign-up are outside the model. Dedup is global,
  so a `deduplicated: true` response reveals that identical chunk
  content already exists somewhere on the instance. Instance-wide
  scopes stay instance-wide: `stats:read` sees aggregate counts and
  hot telemetry, and bot management is not per-owner
  (TECHNICAL.md §12).
- **Single-copy storage.** Each chunk is one Telegram message,
  with no replication. If every bot dies, the channel is deleted,
  or D1 is lost, the data is gone. Keep independent backups of
  irreplaceable data.
- **Telegram limits apply** — file size, rate limits, permissions,
  availability. Rate limiting is retried, then surfaced; it never
  triggers failover.
- **Ambiguous sends.** A Telegram send whose outcome is ambiguous
  (timeout after acceptance) is left unreconciled by design; the
  message can stay in the channel unreferenced (§10.3).
- **Key management.** One master key (version `1`), one signing
  secret; changing either is a manual, breaking operation (§13).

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
`check` fails if either is stale. README screenshots are regenerated
from demo fixtures by `scripts/screenshots.mjs`; `docs/banner.png`
and `docs/features/` are supplied artwork, not generated here.
Tests run against a mock Telegram API and SQLite fake D1; a live
end-to-end suite is not included (§18).

## Documentation

[`TECHNICAL.md`](./TECHNICAL.md) — how it actually works: pool,
striping, dedup, REST/MCP contracts, auth, telemetry, config,
decisions and limitations, testing.

## License

MIT — see [LICENSE](./LICENSE).
