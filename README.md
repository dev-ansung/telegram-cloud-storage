> **Implementation status — Phase 1 done:** The core Worker is implemented: config validation, scoped API tokens, HMAC-signed transfer capabilities, AES-256-GCM credential envelope, D1 repositories, chunk striping across the bot pool (weighted round-robin placement, persisted per-part assignment snapshots, transparent mid-upload re-placement on bot failure), credential rotation/retirement, a typed Telegram Bot API client (classified errors, `retry_after`, bounded retries), resumable chunked uploads (idempotent parts, completion, cancel/expire), streaming downloads with single-range support, per-chunk SHA-256 verification, and sibling-bot forward-retrieval failover when a chunk's bot is down, file listing/metadata/logical deletion, and durable cleanup jobs run by the cron trigger — all behind the REST route matrix in TECHNICAL.md §11.1. It is still **not production-ready**: the §18.4 release gates are not all met (live end-to-end verification against a real Telegram channel and Cloudflare deployment is done — real multi-part striped uploads, hash-verified downloads, Range reads, and delete/cleanup — but there is no load testing and no operational runbooks yet), and the MCP endpoint is Phase 3 (`src/mcp/*` are still stubs). License: MIT (see [LICENSE](./LICENSE)).

# Telegram Cloud Storage

A Telegram-backed file storage service for applications and AI agents.
It runs on **Cloudflare Workers**, stores metadata in **Cloudflare D1**,
and uses the **Telegram Bot API** as its only file-content backend.

It provides a small REST API and a remote **Model Context Protocol
(MCP)** endpoint over the same application services. Files are split
into bounded chunks, uploaded to a configurable pool of Telegram bots
and private channels, and reconstructed on demand. Upload sessions are
resumable; downloads support streaming and HTTP byte ranges.

> **Project status:** Architecture and API contract. This repository is
> not production-ready until the implementation, migrations, tests,
> deployment checks, and operational procedures described in
> [`TECHNICAL.md`](./TECHNICAL.md) are complete. Telegram and Cloudflare
> limits must be verified against the actual deployment before enabling
> production traffic.

## Highlights

-   **Telegram-only content storage.** No MTProto, Telegram user
    sessions, R2, S3, or other object-storage backend.
-   **Multi-bot storage pool.** Each storage destination pairs a
    Telegram bot identity with a private channel.
-   **Chunk striping.** An upload's chunks are striped across the
    enabled bots by weighted round-robin (`priority` is the weight),
    with the per-part assignment persisted as the session's routing
    snapshot. Clients send one part in flight per bot, so parallelism
    comes from the pool size — never from concurrent parts to one bot.
    Callers may explicitly pin a destination instead.
-   **Mid-upload re-placement.** When a bot hard-fails mid-upload, its
    unlanded chunks are re-placed onto the remaining healthy bots and
    the part retries inside the same request, without rewriting the
    origin of chunks already stored.
-   **Immutable chunk provenance.** Every chunk records its destination
    and credential version, so downloads and cleanup use the original
    Telegram identity.
-   **Resumable chunk uploads.** Upload status reports accepted and
    missing parts. Retries are idempotent when the bytes match.
-   **Streaming downloads.** Files are reconstructed from Telegram
    chunks without buffering the complete file in memory. If a
    chunk's bot hard-fails at download time, a sibling bot in the
    same channel retrieves the chunk by forwarding its message
    (forward-retrieval failover, TECHNICAL.md §9.4), so one dead bot
    does not block a striped file as long as one sibling survives.
-   **HTTP Range support.** Single byte ranges are served from only the
    intersecting chunks.
-   **Asynchronous cleanup.** Logical deletion is immediate; Telegram
    message cleanup is processed as a retryable background job.
-   **REST and MCP.** Both interfaces call the same application services
    and enforce scoped authorization.
-   **Runtime credential management.** Bot credentials can be added,
    rotated, disabled, and retired without redeploying Worker secrets.

## Architecture

``` text
                    Applications / AI agents
                              |
                   +----------+----------+
                   |                     |
                REST API             MCP endpoint
                   |                     |
                   +----------+----------+
                              |
                    Shared application layer
       +----------------------+----------------------+
       |                      |                      |
   Upload service        File service          Pool service
   Download service      Cleanup service       Credential service
       |                      |                      |
       +----------------------+----------------------+
                              |
                       Cloudflare D1
        metadata · upload sessions · chunk origins · jobs
                              |
                      Telegram pool adapter
                              |
             +----------------+----------------+
             |                |                |
           Bot A            Bot B            Bot C
             |                |                |
         Channel A        Channel B        Channel C
```

### Responsibilities

  -----------------------------------------------------------------------
  Component                           Responsibility
  ----------------------------------- -----------------------------------
  Cloudflare Worker                   REST routes, MCP transport, signed
                                      transfer routes, streaming

  Cloudflare D1                       File metadata, upload state,
                                      immutable chunk references,
                                      credentials, API-token hashes,
                                      cleanup jobs

  Telegram Bot API                    Stores and serves document chunks

  Worker Cron Trigger                 Reclaims expired sessions and
                                      dispatches/retries cleanup work

  Optional Cloudflare Queues          May be added as a delivery
                                      mechanism for cleanup jobs; D1
                                      remains the durable job source of
                                      truth
  -----------------------------------------------------------------------

The system deliberately separates the public interfaces from application
services. REST handlers and MCP tools must not contain independent
storage, routing, or credential logic.

## Storage model

A file is represented by metadata plus an ordered set of Telegram
document messages.

``` text
archive.tar (100 MiB; 16 MiB chunks)
  |
  +-- part 0 -> Bot A / Channel A / credential version 3
  +-- part 1 -> Bot A / Channel A / credential version 3
  +-- part 2 -> Bot B / Channel B / credential version 1  <- striped
  +-- part 3 -> Bot B / Channel B / credential version 1
  ...
  |
  +-- file metadata and immutable chunk map -> D1
```

The normal path stripes an upload's chunks across the enabled bots.
If a bot fails mid-upload, its unlanded chunks are re-placed onto the
remaining bots; already accepted chunks remain where they are. Each
chunk's recorded origin is authoritative for reads and deletion.
There is no replication, but a dead bot no longer blocks downloads:
Telegram `file_id`s are per-bot, yet any admin bot can forward a
channel message by ID and receive a fresh `file_id` valid for
itself, so a surviving sibling bot in the same channel can retrieve
a dead bot's chunks at download time (§9.4). The forwarded copy is
deleted best-effort; without delete permission it stays visible in
the channel. At least one sibling bot must survive and remain an
admin of the channel.

Telegram is not a conventional object-storage service. This design
depends on Bot API behavior, channel permissions, file-size limits, rate
limits, and the continued availability of the bot and channel that own
each message. Keep independent backups of irreplaceable data.

## Telegram setup

1.  Create one or more bots with [@BotFather](https://t.me/BotFather).
2.  Create a private Telegram channel for each storage destination.
3.  Add the corresponding bot as a channel administrator with permission
    to post messages. Grant deletion permission if physical cleanup is
    required.
4.  Obtain the channel's `chat_id` using a trusted setup procedure.
5.  Add each bot/channel pair through the authenticated
    channel-management API or MCP tool.
6.  Verify the bot identity and channel access before enabling the
    destination for placement.

A destination is a **bot identity + channel** pair. The implementation
must not assume that rotating a token preserves access to messages
created by the previous bot.

## Limits and chunk sizing

The default application chunk size is **16 MiB** (`16,777,216` bytes).
This is a conservative application default, not a claim that every
Telegram Bot API deployment supports the same limits.

The standard hosted Bot API documents restrictions on `getFile`
downloads and `sendDocument` uploads. These limits can differ when using
a separately operated Local Bot API Server and may change over time.
Before deployment:

-   Verify the current [Telegram Bot API
    documentation](https://core.telegram.org/bots/api).
-   Verify upload and download limits for the exact Bot API endpoint in
    use.
-   Ensure `CHUNK_SIZE` is within both the upload and download limits,
    with headroom.
-   Ensure the Worker request-body limit and runtime resource limits
    permit the configured chunk size.
-   Test a complete upload, download, range read, and deletion against
    the real deployment.

Do not increase chunk size based solely on the upload limit: download
capability is also required. The application should reject unsafe
configuration at startup or deployment validation.

## API overview

All management endpoints require a scoped bearer token:

``` http
Authorization: Bearer <API_TOKEN>
```

All JSON request and response bodies use UTF-8. Error responses use a
stable envelope:

``` json
{
  "error": {
    "code": "invalid_request",
    "message": "The requested chunk is outside this upload.",
    "request_id": "req_..."
  }
}
```

Never include bot tokens, decrypted credentials, Telegram file URLs,
bearer tokens, or signed transfer capabilities in API responses or logs.

### Upload lifecycle

1.  **Create:** `POST /api/uploads`
2.  **Transfer parts:**
    `PUT /transfer/uploads/{upload_id}/{part_number}?token={signed_capability}`
3.  **Resume/status:** `GET /api/uploads/{upload_id}`
4.  **Complete:** `POST /api/uploads/{upload_id}/complete`
5.  **Cancel:** `DELETE /api/uploads/{upload_id}`

Example create request:

``` http
POST /api/uploads
Authorization: Bearer <API_TOKEN>
Idempotency-Key: client-generated-key
Content-Type: application/json

{
  "filename": "archive.tar",
  "mime_type": "application/x-tar",
  "size": 104857600,
  "channel": "optional-destination-name"
}
```

Example response:

``` json
{
  "upload_id": "upl_...",
  "upload_url": "https://storage.example.com/transfer/uploads/upl_...",
  "chunk_size": 16777216,
  "total_chunks": 7,
  "channel": "destination-a",
  "part_assignments": [
    { "part_number": 0, "channel_id": "ch_...", "channel": "destination-a" },
    { "part_number": 1, "channel_id": "ch_...", "channel": "destination-b" }
  ],
  "expires_at": "2026-12-10T18:00:00Z"
}
```

The `channel` field is optional. Without it, the service stripes the
upload's chunks across the enabled bots by weighted round-robin
(`priority` is the weight) and returns the per-part assignment as
`part_assignments`; clients schedule one part in flight per bot from
that map. With `channel` set, every chunk goes to that destination;
`allow_failover: true` additionally permits re-placement onto other
bots if it fails mid-upload. The assignment snapshot and ordered
fallback candidates are persisted for the lifetime of the session.
Changing the pool later must not silently reroute an existing session.
When a part PUT re-places chunks after a bot failure, its response
carries the updated `part_assignments` so clients can re-schedule.

Chunk requests use `Content-Type: application/octet-stream`. The final
part may be smaller than `CHUNK_SIZE`; every part must have its exact
expected length. Repeating a part with identical bytes returns the
existing result. Repeating the same part with different bytes returns
`409 Conflict`.

The status endpoint returns the session state, total part count,
accepted parts, missing parts, the current `part_assignments` map, and
expiration time.

### Files

  -------------------------------------------------------------------------------------------
  Method                  Endpoint                                    Purpose
  ----------------------- ------------------------------------------- -----------------------
  `GET`                   `/api/files`                                Cursor-paginated file
                                                                      listing

  `GET`                   `/api/files/{file_id}`                      File metadata

  `GET`, `HEAD`           `/api/files/{file_id}/content`              Authenticated content
                                                                      access

  `POST`                  `/api/files/{file_id}/download-url`         Create a short-lived
                                                                      download capability

  `GET`, `HEAD`           `/transfer/downloads/{file_id}?token=...`   Signed content access

  `DELETE`                `/api/files/{file_id}`                      Logical deletion and
                                                                      cleanup-job creation

  `GET`                   `/api/cleanup-jobs/{job_id}`                Cleanup status

  `GET`                   `/api/stats`                                Storage and pool
                                                                      statistics
  -------------------------------------------------------------------------------------------

Downloads support full responses and a single `Range: bytes=...` range.
A valid partial response returns `206 Partial Content`; an unsatisfiable
range returns `416 Range Not Satisfiable` and
`Content-Range: bytes */{file_size}`. Playable types (video, audio,
image, PDF, text) are served `Content-Disposition: inline`, so a signed
link pasted in a browser plays instead of downloading; `?download=1`
forces `attachment`. Multi-range requests are not
supported in the initial API.

Deletion first makes the file unavailable to normal reads and creates a
durable cleanup job. Telegram message deletion is best-effort and may be
unavailable due to Telegram's message deletion rules or missing bot
access. The cleanup endpoint reports per-chunk outcomes; logical
deletion does not imply that every Telegram message has been physically
removed.

### Channel and credential management

  -----------------------------------------------------------------------------------------------------------------
  Method                  Endpoint                                                          Purpose
  ----------------------- ----------------------------------------------------------------- -----------------------
  `GET`                   `/api/channels`                                                   List destinations and
                                                                                            safe credential status

  `POST`                  `/api/channels`                                                   Add a destination and
                                                                                            initial bot credential
                                                                                            (name optional —
                                                                                            defaults to bot name)

  `PATCH`                 `/api/channels/{channel_id}`                                      Update destination
                                                                                            name, chat ID, priority
                                                                                            or enabled

  `POST`                  `/api/channels/{channel_id}/credentials/{credential_id}/retire`   Retire a credential
                                                                                            version when safe

  `DELETE`                `/api/channels/{channel_id}`                                      Disable a destination;
                                                                                            preserve historical
                                                                                            references
  -----------------------------------------------------------------------------------------------------------------

A channel-management response may include the bot's verified numeric
identity, channel ID, enabled state, priority, and whether a credential
is configured. It must never return the raw token.

Credential rotation creates a new immutable credential version.
Historical chunk records continue to reference the credential version
that originally uploaded them. A credential version must not be
destroyed while any retained chunk or in-progress cleanup operation
depends on it.

## Admin dashboard

The Worker serves a single-page admin dashboard at `GET /` and
`GET /admin` (same page on both paths; the root is the entry point).
It is a React + shadcn/ui app (Vite, Tailwind CSS) built to one
self-contained HTML file — JS and CSS inlined, no external assets —
and served by the Worker exactly like the API. It is live-only —
every number and list comes from the Worker, never mock data.

The dashboard source lives in `web/` (`src/App.tsx` shell, one
component per tab in `src/components/`, one hook per concern in
`src/hooks/`, API client and token handling in `src/lib/`). No code
file in the dashboard is longer than 300 lines. Build it with:

``` text
npm run build:web        # web typecheck + Vite build, then regenerates src/http/admin-html.ts
```

`src/http/admin-html.ts` is the built output, committed to the repo
so GitHub and API-script deploys work without running Vite at deploy
time. `npm run check` fails if that committed file is stale relative
to `web/` (`scripts/check-web-fresh.mjs` rebuilds and compares), so
always run `npm run build:web` after changing the dashboard and
commit the regenerated file with the change. The built HTML is about
850 KB (about 252 KB gzipped, most of it Recharts for the
load-balancing pie chart); the whole Worker bundle stays well under
the 1 MB compressed script limit.

The page itself is unauthenticated HTML. The admin API token is
entered by the operator in the page, stored only in the browser's
localStorage on the Worker's origin, and sent only as an
`Authorization: Bearer` header to same-origin `/api/*` calls.
Disconnect clears it. No token, bot token, or channel ID is ever
embedded in the page or in this repository. Pasted tokens are
normalized before use (whitespace, smart punctuation, fullwidth and
zero-width characters are stripped) because pasting from chat can
otherwise make `fetch` reject the header.

The dashboard has six use-case tabs: Overview (live stats),
Upload (real browser uploader: 16 MiB parts via signed transfer
URLs), Download (file list, signed links, delete), API (the REST
contract), MCP (tool inventory — Phase 3, not live yet), and
Settings (pool/bots, load-balancing
weights, cleanup-job lookup). Per-bot health is available at
`GET /api/channels/{channel_id}/health` and through the pool's
Refresh button in Settings, which health-checks every bot at once
and shows the result in each row's Health column: it calls Telegram
`getMe` (and `getChat` for the channel) with the channel's current
credential and reports whether the bot is reachable right now.
Telegram bots have no presence, so a successful `getMe` is the
health signal. The pool has a single Add bot button and each bot row
has an Edit bot button; the add/edit forms only appear when opened,
and priority (1–1000, default 100) is a field in both forms.

## MCP integration

The remote MCP endpoint is:

``` text
https://storage.example.com/mcp
```

Use the Streamable HTTP transport and authenticate with a scoped bearer
token. MCP tools are a convenience interface over the same service
layer; they do not receive or return file bytes.

### MCP tools

**File and transfer tools**

-   `create_upload`
-   `get_upload_status`
-   `complete_upload`
-   `cancel_upload`
-   `list_files`
-   `get_file_info`
-   `get_download_url`
-   `delete_file`
-   `get_cleanup_status`
-   `get_storage_stats`

**Pool administration tools**

-   `list_channels`
-   `create_channel`
-   `update_channel`
-   `rotate_channel_credential`
-   `retire_channel_credential`
-   `disable_channel`

Destructive and administrative tools require explicit scopes. Do not
expose credential-management tools to general-purpose upload/download
tokens.

Example Claude Code configuration (replace the URL and token with
deployment-specific values):

``` bash
claude mcp add \
  --transport http \
  telegram-storage \
  https://storage.example.com/mcp \
  --header "Authorization: Bearer YOUR_SCOPED_API_TOKEN"
```

MCP clients use the signed HTTPS transfer URL returned by
`create_upload` or `get_download_url` to move binary data. Signed URLs
are bearer credentials: keep their lifetime short, scope them to one
operation and resource, and do not place them in logs or public
messages.

## Configuration

The exact Wrangler schema depends on the selected Cloudflare
compatibility date and installed package versions. The following is an
illustrative binding layout, not a copy-paste deployment file:

``` jsonc
{
  "name": "telegram-cloud-storage",
  "main": "src/index.ts",
  "compatibility_date": "YYYY-MM-DD",
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "telegram-cloud-storage",
      "database_id": "YOUR_DATABASE_ID",
      "migrations_dir": "migrations"
    }
  ],
  "triggers": {
    "crons": ["*/5 * * * *"]
  },
  "vars": {
    "CHUNK_SIZE": "16777216",
    "MAX_FILE_SIZE": "10737418240",
    "UPLOAD_TTL_SECONDS": "3600",
    "DOWNLOAD_TTL_SECONDS": "900",
    "MAX_CONCURRENT_TELEGRAM_OPERATIONS": "2"
  }
}
```

Provision secrets separately:

``` bash
npx wrangler secret put SIGNING_SECRET
npx wrangler secret put MASTER_ENCRYPTION_KEY
```

Provision the initial API credential through a one-time bootstrap
procedure or an administrative token-management command. Do not
hard-code it in `wrangler.jsonc`, source control, or migrations.
Runtime-managed Telegram bot tokens are encrypted in D1; Worker secrets
are not dynamically mutated by the application.

`MASTER_ENCRYPTION_KEY` must be a cryptographically random 32-byte key,
encoded in the format expected by the implementation. `SIGNING_SECRET`
must be independently generated. Keep secure offline backups of both.
Losing the encryption key makes stored bot credentials unrecoverable;
rotating it requires a planned re-encryption migration.

## Development and deployment

The repository should provide scripts equivalent to:

``` bash
npm install
npm run typecheck
npm test
npm run test:integration
npm run dev
```

Create and configure D1:

``` bash
npx wrangler d1 create telegram-cloud-storage
# Add the returned database_id to wrangler.jsonc.
npx wrangler d1 migrations apply telegram-cloud-storage --local
```

Before production deployment:

``` bash
npx wrangler d1 migrations apply telegram-cloud-storage --remote
npm run deploy
```

Exact package scripts and Wrangler commands must match the checked-in
implementation. Do not deploy this architecture document as if it were a
completed application.

### Development conventions

-   **Lint + format:** [Biome](https://biomejs.dev/) 1.9.4 (`biome.json`).
    `npm run lint` checks, `npm run format` fixes.
-   **Gate before every push:** `npm run check` — Biome lint, then
    `tsc --noEmit`, then the Vitest suite. CI runs the same command on
    every push and pull request to `main` (`.github/workflows/ci.yml`).
-   **Strict TypeScript** (`tsconfig.json`): `strict`,
    `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`,
    `noImplicitOverride`, `noFallthroughCasesInSwitch`,
    `verbatimModuleSyntax`. Do not weaken a flag to silence an error;
    guard possibly-undefined values instead.
-   **Formatting:** 2-space indent, double quotes, semicolons, line
    width 100 (enforced by Biome; see `.editorconfig`).

## Security model

-   Management APIs require scoped bearer authentication.
-   API tokens are stored as one-way hashes; raw tokens are shown only
    once at creation.
-   Telegram bot tokens are encrypted with AES-256-GCM using a dedicated
    256-bit master key and a fresh 96-bit nonce per encryption.
-   Credential encryption uses authenticated associated data to bind
    ciphertext to its credential and channel identity.
-   Signed URLs use HMAC-SHA-256, a short expiry, a narrow scope, and a
    resource binding.
-   Signed URLs are not substitutes for TLS, rate limiting, or log
    redaction.
-   Telegram's internal file download URL contains a bot token and must
    remain server-side.
-   User-supplied filenames are metadata only; sanitize them for
    response headers and never use them as filesystem paths.
-   Enforce request-size limits, per-token quotas, upload expiration,
    concurrency limits, and rate limits.
-   Never log authorization headers, signed URL query strings, raw bot
    tokens, decrypted credentials, or Telegram download URLs.
-   Restrict channel and credential administration to trusted operators.

## Reliability and operational notes

-   D1 is the source of truth for file state, chunk provenance, upload
    sessions, and cleanup jobs.
-   Telegram side effects and D1 writes are not one atomic transaction.
    Use explicit pending/accepted states and reconciliation for
    uncertain outcomes.
-   A timeout after Telegram accepts a message but before D1 records it
    can create an orphan message. Record enough operation context to
    reconcile or clean it up.
-   Honor Telegram `retry_after`; use bounded retries with exponential
    backoff and jitter for transient failures.
-   Do not automatically retry permanent permission, invalid-token, or
    invalid-channel errors.
-   Coordinate rate limits per bot identity, not just per Worker
    request.
-   Background cleanup must be idempotent and safe to run more than
    once.
-   Keep historical channel and credential records while referenced by
    chunks or jobs.
-   Monitor upload failures, download failures, Telegram latency,
    rate-limit responses, cleanup backlog, D1 errors, and credential
    decryption failures.

## Documentation

-   [`TECHNICAL.md`](./TECHNICAL.md) --- implementation contract,
    schema, state machines, failure handling, security, and test
    requirements.
-   [Telegram Bot API](https://core.telegram.org/bots/api)
-   [Cloudflare Workers
    documentation](https://developers.cloudflare.com/workers/)
-   [Cloudflare D1 documentation](https://developers.cloudflare.com/d1/)
-   [Model Context Protocol
    specification](https://modelcontextprotocol.io/specification)

## License

MIT — see [LICENSE](./LICENSE).
