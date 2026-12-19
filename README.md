# ![Telegram Cloud Storage — self-hosted file storage with Telegram as the only backend, chunks striped across bots in one private channel](docs/banner.png)

Turn Telegram into your own cloud storage. Store large files,
stream media, and connect your applications and AI agents — without
running a dedicated storage server or paying traditional per-GB
storage fees.

Self-hosted on Cloudflare Workers, powered by the Telegram Bot API.
No VPS, no MTProto, no Telegram user sessions. Built for personal
storage and developer workflows.

[Quick Start](#quick-start) · [Screenshots](#screenshots) · [REST API](#api-in-five-steps) · [MCP](#mcp) · [Design](DESIGN.md)

## Features

<table>
<tr>
<td align="center" width="33%" valign="top"><img src="docs/features/large-files.webp" width="300" alt="A document labeled 10 GiB"><br><strong>Large files</strong><br><sub>Up to 10 GiB by default</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/parallel-transfers.webp" width="300" alt="Three bots each transferring a chunk"><br><strong>Parallel multi-bot transfers</strong><br><sub>Add bots, add parallelism</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/automatic-failover.webp" width="300" alt="A failed bot handing work to two healthy bots"><br><strong>Automatic failover</strong><br><sub>Recover through healthy bots</sub></td>
</tr>
<tr>
<td align="center" width="33%" valign="top"><img src="docs/features/deduplication.webp" width="300" alt="Two files sharing stored chunks"><br><strong>Deduplication</strong><br><sub>Identical chunks reused</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/media-streaming.webp" width="300" alt="A video player with a seek bar"><br><strong>Media streaming</strong><br><sub>Play and seek with HTTP Range</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/resumable-uploads.webp" width="300" alt="Completed chunks and an upload resuming"><br><strong>Resumable uploads</strong><br><sub>Continue where you left off</sub></td>
</tr>
<tr>
<td align="center" width="33%" valign="top"><img src="docs/features/rest-mcp.webp" width="300" alt="A terminal with an MCP badge"><br><strong>REST &amp; MCP</strong><br><sub>For apps and AI agents</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/file-ownership.webp" width="300" alt="Two owners, each with their own files"><br><strong>Owner-scoped file access</strong><br><sub>Tokens see their owner's files</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/serverless.webp" width="300" alt="A database in a cloud"><br><strong>Serverless</strong><br><sub>Cloudflare Workers + D1</sub></td>
</tr>
</table>

### Developer capabilities

- **Dashboard** — browse files, manage bots and tokens, inspect
  every file's chunk map, watch local telemetry. No external
  telemetry.
- **Expiring links** — signed download URLs for sharing a file
  without handing out a token. Lifetime is instance-wide
  (`DOWNLOAD_TTL_SECONDS`, 15 minutes by default), not per link.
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

You'll need **Node.js 24**, a Telegram account, and a Cloudflare
account.

```bash
git clone https://github.com/dev-ansung/telegram-cloud-storage
cd telegram-cloud-storage
npm ci
npm run setup
```

**Beta:** the wizard is mock-tested and has not yet been verified on
a fresh Cloudflare account. If you'd rather run each step yourself,
use the [manual setup](docs/SETUP.md#manual-setup).

The interactive wizard guides you through creating one Telegram bot
and a private channel, finds the channel's `chat_id` from a marker
post you make in the channel, creates the database, deploys the
Worker to `workers.dev`, and verifies a test upload and download. A
public channel (one with a public `@username`) is refused. Follow the
prompts to back up your credentials. If interrupted, rerun
`npm run setup` to resume — reruns keep your edits to the generated
`.setup/wrangler.json` (custom domain, vars), and later
`npm run deploy` finds that config on its own.

One bot is enough to start. Add more bots later in the dashboard
(**Settings**) for parallel transfers and failover.

For manual installation, custom domains, troubleshooting, and
recovery, see the [Setup guide](docs/SETUP.md). Cloudflare free-tier
compatibility has not been verified.

## Usage

`/` is the simple files page — any valid token, phone-friendly.
`/dashboard` is admin only (full 12-scope token; `/admin` redirects
there). Both are unauthenticated HTML; the token you paste stays in
that origin's localStorage and is sent only as a Bearer token to
same-origin `/api/*`. Use generated tokens — especially for
administrators. A token value you choose yourself is allowed, with
a length floor, but a generated one is the better default for
anything on the public internet ([SECURITY.md](./SECURITY.md)).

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

Worker vars (in `wrangler.jsonc`, or `.setup/wrangler.json`
for wizard installs), all optional: `CHUNK_SIZE` (16 MiB, capped
at 20 MiB — downloads must fit the Bot API limit, not just
uploads), `MAX_FILE_SIZE` (10 GiB), `UPLOAD_TTL_SECONDS` (3600),
`DOWNLOAD_TTL_SECONDS` (900),
`MAX_CONCURRENT_TELEGRAM_OPERATIONS` (2), `MAX_PART_RETRIES` (3),
`CLEANUP_BATCH_SIZE` (25 jobs per cron run). Caps and meanings:
§16. A `*/5 * * * *` cron runs cleanup, reclaims expired uploads,
and archives telemetry.

## Project status & limitations

**v0.1.0-beta**, running in a real deployment, scoped for personal
self-hosted operation ([CHANGELOG.md](./CHANGELOG.md)). The setup
wizard is beta too: mock-tested, not yet verified on a fresh
Cloudflare account. Load testing has not been done; backup/restore
is documented, not rehearsed; alerting and runbooks are outside the
current release ([TECHNICAL.md](./TECHNICAL.md) §18.4). MCP is
verified with the official client in tests — a second real client
and mid-call disconnects are unverified. Cloudflare free-tier
compatibility is unverified: hashing and streaming 16 MiB chunks
may hit free-plan CPU/subrequest limits.

- **Ownership and access model.** Tokens belong to an owner,
  and the normal file list shows only that owner's files — even for
  the admin, whose all-owners view is the dashboard. Direct access
  by ID is the owner plus any full 12-scope (admin) token, which is
  a superuser for the whole instance. Owners are created by the
  admin when minting a token; sharing between owners, quotas,
  ownership transfer, and sign-up are outside the model. Dedup is global,
  so a `deduplicated: true` response reveals that identical chunk
  content already exists somewhere on the instance. Instance-wide
  scopes stay instance-wide: `stats:read` sees aggregate counts
  (telemetry itself is admin-only), and bot management is not per-owner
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
  secret, and no rotation tool; changing either is a manual,
  breaking operation (§13).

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

[Setup guide](docs/SETUP.md) — manual installation, custom
domains, the generated wizard config, troubleshooting and recovery.

[`DESIGN.md`](./DESIGN.md) — the system-design case study:
requirements, capacity model, architecture, trade-offs, limitations.

[`TECHNICAL.md`](./TECHNICAL.md) — how it actually works: pool,
striping, dedup, REST/MCP contracts, auth, telemetry, config,
decisions and limitations, testing.

[`SECURITY.md`](./SECURITY.md) — trust boundaries, what is and is
not protected, and how to report a vulnerability privately.

[`CHANGELOG.md`](./CHANGELOG.md) — release notes and known
limitations per version.

## License

MIT — see [LICENSE](./LICENSE).
