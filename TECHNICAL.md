# Technical reference — Telegram Cloud Storage

How the code in this repo actually works today. The short version
is in [README.md](./README.md), the design rationale and capacity
model in [DESIGN.md](./DESIGN.md); manual setup, custom domains, and
recovery are in [docs/SETUP.md](docs/SETUP.md). Anything not built is
labelled as a limitation, not described as a requirement. Section
numbers are stable because source comments cite them.

## 1. Scope

One Cloudflare Worker (API, two web pages, MCP, cron), one D1
database (all metadata), and a pool of Telegram bots storing file
bytes as document messages in private channels — normally one
shared channel. Hosted Bot API only: no MTProto, user sessions, R2,
or S3.

Not built: sharing/quotas/ownership transfer, replication, hash preflight,
ambiguous-send reconciliation, key rotation, health polling,
alerting. See §10.3, §12, §13, §18.4.

## 2. Invariants

1. A chunk's recorded origin (destination, credential version,
   Telegram `file_id`/`message_id`) is never rewritten. Failover
   retrieves around it; it does not update it.
2. Telegram side effects and D1 writes are not one transaction.
   Code orders them so known messages get cleanup work, but an
   ambiguous send can still orphan a message (§10.3).
3. Chunk bytes are SHA-256 verified (size + digest) before a
   download emits them. An integrity failure is final.
4. Bot tokens exist in plaintext only in a request that submits one
   and in memory while calling Telegram. D1 holds ciphertext;
   responses, telemetry, and errors never carry them, signed
   capabilities, or Telegram file URLs.
5. State transitions that race (complete/cancel/expire, delete,
   chunk reuse/retirement, cleanup claim) are conditional SQL
   updates or atomic batches, not check-then-write.
6. File content is immutable: a file ID names one byte sequence
   until deletion.

## 3. Components

**Diagram — metadata/data plane: one Worker, D1 coordination, single-copy Telegram channel**

<img src="docs/diagrams/architecture.png" width="520" alt="Architecture: browser, API and MCP clients call one Cloudflare Worker, which keeps metadata in D1 and stores chunk messages through a pool of Telegram bots in one private channel; cron runs cleanup, expiry, and telemetry archival">

*One Worker, one D1, one channel; cron `*/5` runs cleanup, expiry,
and telemetry archival. Rationale: [DESIGN.md](./DESIGN.md#2-metadatadata-plane-separation-d1-is-the-map-telegram-is-the-bytes) §2.*

`buildContext` validates config and both secrets before routing,
so invalid config makes **every** route 500, including `/healthz`
and the pages.

### 3.1 Source layout

| Path | What |
|---|---|
| `src/index.ts`, `context.ts`, `config.ts` | Worker + cron entry, per-request context, config |
| `src/http/` | Route table, CORS, errors, REST handlers, committed page HTML |
| `src/storage/` | Uploads, placement, dedup, downloads, cleanup, files |
| `src/pool/` | Bots/channels, credentials, striping, health |
| `src/telegram/` | Bot API client, error classification, retries |
| `src/auth/`, `src/crypto/` | API tokens, HMAC capabilities, AES-GCM |
| `src/db/` | All SQL, grouped by concern |
| `src/mcp/`, `src/telemetry/` | MCP transport/tools; events, archive, routes |
| `web/` | React source for `/` and `/dashboard` (separate package) |
| `migrations/`, `test/` | D1 migrations; Vitest suite (mock Telegram, fake D1, mocked setup wizard) |
| `scripts/` | Setup wizard (`setup.mjs`, `setup/`), deploy config detection, web-freshness check, screenshots |

REST and MCP handlers call the same services. The pages are built
to single HTML files committed as `src/http/root-html.ts` and
`admin-html.ts`.

## 4. Telegram pool model

A **bot identity** is a Telegram bot (`getMe` ID). A **credential**
is one versioned, encrypted token for it. A **destination**
("channel" in the API) pairs a bot identity with a `chat_id`, a
current credential, `enabled`, and `priority` (1–1000, default
100). The intended setup is several destinations, different bots,
same `chat_id`; the schema does not enforce one chat, and sibling
failover only works within a chat (§9.4).

There is no retired/circuit-breaker/health state. A destination is
enabled or disabled; failure is discovered per operation.

### 4.2 Provisioning

`POST /api/channels` validates `chat_id` shape (numeric or
`@username`), calls `getMe` (identity; name defaults to username)
and `getChat` (bot can see the chat), refuses a **public** channel
(`getChat` returns a username or collectible active usernames
exactly then — anyone could read the chunks. One service, so the
dashboard, REST, and MCP all get it, as does a destination whose
chat changes; unrelated edits are not re-checked, and nothing
notices a channel made public afterwards), rejects a duplicate name
(409), then stores the encrypted token. It does **not** verify
post or delete permission — a bot without them provisions fine and
fails on first upload/cleanup.

### 4.3 Credential rotation and retirement

Rotation `getMe`-checks the new token is the **same** bot identity
(else 422 `bot_identity_mismatch`), stores a new credential
version, and points the destination at it. Historical chunks keep
their recorded credential version, and downloads/cleanup decrypt
that version — so revoking an old token at BotFather can break
reads of chunks recorded under it until sibling failover covers
them. Retirement is refused (409 `credential_in_use`) while chunks,
staging parts, or active cleanup items reference the version, and
rejected if the credential belongs to another bot.

### 4.4 Destination lifecycle

`PATCH` renames, changes priority/enabled, or changes `chat_id`.
Changing `chat_id` is refused with 409 `channel_in_use` while the
destination holds live chunks, staging parts, or pending cleanup —
those rows resolve their chat through the destination, so moving
it would orphan them. Add the new chat as a new destination. An
unused destination's new chat is `getChat`-checked first.
`DELETE` only disables: no new placement, history and reads kept.
Note disabled bots are also excluded as download siblings.

## 5. Routing and failover

### 5.1 Striped placement

At session creation, enabled destinations are ordered by a
consistent hash of the upload ID (priority = virtual-node count),
then parts are assigned by smooth weighted round-robin (priority =
weight again — it genuinely has both meanings, clamped 1–1000).
Consequences: over a long file, priority 200 gets about twice
priority 100; with unequal priorities the highest-priority bot
takes part 0, so single-chunk files are not hash-spread. Candidates
and per-part assignments are persisted; pool changes do not move a
session's assignments, but re-placement re-reads each candidate's
current `enabled` and `priority`. Diagram and trade-offs:
[DESIGN.md](./DESIGN.md#3-multipart-upload-striping-across-bot-identities-checkpoint-resume) §3.

A pinned `channel` (ID or name) gets every part. Without
`allow_failover` it is the only candidate; with it, the rest of the
pool follows as failover candidates. Pinned uploads skip dedup
(§8.7). `allow_failover` is not persisted or returned — only its
effect on the candidate list survives.

**One part in flight per bot is client scheduling, not server
enforcement.** The bundled pages and MCP instructions do it; the
server accepts concurrent parts for one bot, and the Telegram
client semaphore is per client instance (§14), so nothing bounds
per-bot concurrency across requests. This is accepted for a
single-operator instance, not planned work.

### 5.2 Mid-upload re-placement

Per part PUT: the Bot API client first retries transient and
rate-limited calls itself (§14). Then, at the service layer:

- **Rate limited:** no failover. The PUT fails 502 and the client
  retries later.
- **Transient:** same bot retried up to `MAX_PART_RETRIES` with
  bounded backoff; exhaustion is treated as a hard failure.
- **Hard** (authentication, permission, invalid resource,
  permanent, missing channel/credential): the bot is marked failed
  for this session, its unlanded parts are re-placed across the
  session's remaining enabled candidates, and this part retries in
  the same request. The response then carries updated
  `part_assignments`. Landed parts never move.

If no candidate remains, the PUT fails 502 and assignments are left
untouched, so the session can resume later — within its TTL.

### 5.3 Pool health

On demand only, nothing stored: `GET /api/channels/{id}/health`
calls `getMe` **and** `getChat` with the current credential.
`reachable` means both succeeded just now; it does not prove post
or delete permission.

## 6. Chunk and file model

### 6.1 Chunk sizing

Default 16 MiB (16,777,216 bytes), one Telegram document per
chunk. `CHUNK_SIZE` is capped at 20 MiB because a chunk must fit
the hosted Bot API's `getFile`/download limit, not just its larger
upload limit. Chunk size is recorded per session/file, so changing
the var only affects new uploads.

### 6.2 Chunk math

`total_chunks = ceil(size / chunk_size)`; every part except the
last is exactly `chunk_size`, the last is the remainder. Size must
be a positive safe integer — **zero-byte files are rejected** —
and at most `MAX_FILE_SIZE` (413). A file needing more than 4096
chunks is refused too (§9.3) — 10 GiB at the default chunk size is
640, so that only bites a tiny `CHUNK_SIZE`. A part PUT must be
exactly its expected length.

### 6.3 Integrity

The server hashes received part bytes itself (SHA-256); client
digests are never accepted. Downloads re-verify size and digest
per chunk before emitting. There is no whole-file hash: the server
never sees the file in order. The admin `manifest_hash` (§10.4)
hashes `part:sha256:size` lines — it identifies chunk content and
order, **not** the bot/message map.

## 7. D1 schema

Migrations are the schema; this is only a map. Entity diagram:
[DESIGN.md](./DESIGN.md#21-logical-vs-physical-chunks-the-load-bearing-entity-split) §2.1.
`0001_init` (pool, files, sessions, tokens, cleanup),
`0002_part_assignments`, `0003_telemetry`, `0004_chunk_dedup`
(`physical_chunks` + links), `0005_upload_creator`
(`created_by_token_id`), `0006_ownership` (`owners`; `owner_id` on
tokens, sessions, files). Upgrade = apply new migrations, then
deploy promptly — old code running against 0006 inserts NULL
session/file owners, which read as system. There is no downgrade
path. 0004 backfills active files and live staging only, and does
not merge historical duplicates. 0006 seeds a `Default` owner
(`owner_default`) and backfills everything to it except telemetry
archive files/sessions, which stay NULL (system, §12).

| Table | Holds |
|---|---|
| `bot_identities`, `bot_credentials`, `storage_channels` | Pool (§4); token ciphertext + nonce + key version |
| `files`, `file_chunks` | Published files; logical chunk map with origin + `physical_chunk_id` |
| `physical_chunks` | One row per confirmed Telegram document: content hash, origin, `live`/`retiring`/`retired` |
| `upload_sessions`, `upload_session_candidates`, `upload_part_assignments`, `upload_parts` | Session state (incl. creator token, nullable), candidate snapshot, part→bot map, accepted staging parts |
| `owners`, `api_tokens`, `idempotency_keys` | Owners (§12); token hashes/scopes/owner; upload idempotency, part reservations, dedup claims |
| `cleanup_jobs`, `cleanup_job_items` | Durable deletion work (§10.2) |
| `telemetry_events`, `telemetry_archives` | Hot events; archive manifest (§17) |

### 7.3 Schema rules

No reference counters: a live reference is a row (active file chunk
or live-session staging part), and reuse/retirement serialize on
`physical_chunks.status` in single conditional statements.
`created_by_token_id` is nullable with no foreign key (pre-0005
sessions and system uploads have none) and is display metadata, not
authorization. Telegram calls happen outside D1 batches.

## 8. Uploads

States: `created → uploading → finalizing → completed`, or
`cancelled` / `expired` / `failed`. (`cancelling` exists only to
finish sessions stranded by older code.)

**Diagram — multipart upload: checkpointed parts, capability URLs, atomic publish**

<img src="docs/diagrams/upload-sequence.png" width="540" alt="Upload sequence: a client creates a session, PUTs parts to signed URLs while the Worker stores chunks in Telegram and records them in D1, then completes the upload to publish the file">

*Happy path. Part PUTs carry the signed capability, not a bearer
token; dedup (§8.7), re-placement (§5.2), and races (§8.3–§8.6)
are the text below, not the picture.*

### 8.1 Session creation

`POST /api/uploads`: `filename` (sanitized, ≤1024 chars in),
optional `mime_type` (default `application/octet-stream`), `size`,
optional `channel`, `allow_failover`. No enabled destination → 422
`no_destination`; pinned-but-disabled → 422 `channel_disabled`.
TTL is `UPLOAD_TTL_SECONDS` from creation, fixed: status calls
re-mint the capability but never extend `expires_at`, and part
PUTs after expiry get 409 `session_expired`. Resume therefore
means "within the TTL"; after it, start over.

`Idempotency-Key` header (MCP: `idempotency_key`): same key + same
fingerprint returns the original session, even if terminal;
different fingerprint → 409 `idempotency_conflict`. The fingerprint
covers filename, MIME type, size, and `channel` — **not**
`allow_failover`, so a replay that only flips it returns the
original session unchanged. Keys are scoped by owner (the owner is
folded into the stored key), not per-token; pre-0006 keys are
honoured only for the owner of the session they name.

### 8.2 Signed upload capability

`upload_url` is `/transfer/uploads/{id}?token=...`; insert
`/{part_number}` before the query to PUT a part (MCP returns a
ready `part_url_template`). The HMAC capability binds session,
scope, method, max part size, and expiry (§12.3). Only `created`/
`uploading` sessions get one: terminal and in-transition sessions
return `upload_url: null`.

### 8.3 Chunk acceptance

The body is read bounded by the capability's max part size — one
chunk in memory, never the file. Identical bytes for a committed
part are a no-op (including after completion); different bytes →
409. A short-lived reservation stops two concurrent PUTs of one
part both sending to Telegram (the loser waits briefly, then 409
`part_in_progress`). Unpinned parts try dedup first (§8.7);
otherwise the part is sent (§5.2) and recorded only if the session
still accepts writes. If Telegram accepted but recording failed or
the session closed mid-send, that known message is queued for
cleanup and the PUT fails so the client retries.

### 8.5 Status and completion

`GET /api/uploads/{id}` returns status, `uploaded_chunks`,
`missing_chunks`, current `part_assignments`, `upload_url` (or
null), and `file_id`. A completed session reports its parts from
the published chunk map — all of them — and `file_id` if the file
record exists; other states report staging rows as recorded.

Completion claims the session by status+version CAS, validates all
parts present at exact sizes (incomplete → 409 and the session
returns to `uploading`), and publishes file + chunk map in one
atomic batch. File ID = upload ID. Repeating completion returns
the same file; a session stranded in `finalizing` is re-claimable
by completion alone.

### 8.6 Cancellation and expiration

Cancel and cron expiry transition the session and queue cleanup
for accepted parts atomically; only sessions still accepting
writes can be taken, so cleanup can never target a published file.
Cancelling a cancelled/completed session is a no-op.

### 8.7 Chunk deduplication

Content key is server-computed SHA-256 + size, global across the
instance. Reuse is one conditional insert selecting a `live`
physical chunk that still has a live reference, while the session
accepts writes; retirement (§10.2) claims `live → retiring` only
with no live reference, so exactly one side wins. Concurrent first
uploads of new content coordinate through a short-lived claim:
others poll ~15 s, then send their own copy.

**Diagram — content-addressed deduplication: derived references, conditional retirement**

<img src="docs/diagrams/dedup-lifecycle.png" width="520" alt="Deduplication lifecycle: two files share one physical chunk, deleting one file spares the shared chunk, and a chunk is retired only when its last live reference goes">

*No reference counters: a live reference is a row, and reuse and
retirement serialize on the physical chunk's status.*

Honest edges: clients upload every byte (no preflight — issue #7
Phase 2 is **not built**); pinned uploads always send fresh;
retiring/retired and unreferenced chunks are ineligible; historical
duplicates were never merged; a slow concurrent race can leave two
physical copies. Files stay independent: own IDs, own deletion,
and a message is deleted only when its last live reference goes.
Dedup stays global across owners, so a
`deduplicated: true` response does reveal that identical chunk
content already exists somewhere on the instance, though not whose
file holds it (§12).

## 9. Downloads and Range

Two doors, same service: `GET|HEAD /api/files/{id}/content`
(bearer, `files:download`) and `GET|HEAD /transfer/downloads/{id}`
(signed link, `DOWNLOAD_TTL_SECONDS`, default 900). Only `active`
files are visible; anything else is 404. `?download=1` forces
`attachment` **on the signed route only**; playable types (video,
audio, image, PDF, text) are otherwise `inline`, the rest
`attachment`. HEAD returns headers without fetching chunks.

Stored bytes are untrusted — the MIME type is uploader-chosen and a
signed link opens same-origin — so every file response (200, 206,
HEAD, both routes) carries `X-Content-Type-Options: nosniff` and
`Referrer-Policy: no-referrer`, and scriptable types (`text/html`,
any `+xml`, any `…/xml` — SVG and XHTML included, case-insensitive)
additionally get `Content-Security-Policy: sandbox`: they render in
an opaque origin with scripts off, so a stored page cannot run or
reach this origin's token storage. Media, PDF, images, and plain
text get **no** CSP on purpose — a sandbox breaks Chrome playback
and Range streaming, and nosniff already stops re-interpretation.
Pages, errors, and health get nosniff/no-referrer too. There is no
separate content origin; the sandbox is the isolation.

### 9.1 Full download

Chunks stream in order, each fetched from its recorded bot and
credential version, verified, then emitted; the next chunk
prefetches meanwhile, so at most two chunks are in memory. The
whole file is never buffered **here** — the exception in the
codebase is telemetry archives, which buffer a whole day (§17).
Client disconnect aborts in-flight and prefetched Telegram reads
and backoff waits. A chunk failure mid-stream errors the stream;
headers (including `Content-Length`) were already sent.

### 9.2 Range parsing

One `bytes` range: closed, open-ended, or suffix, clamped to the
file. Malformed, multi-range, and unsatisfiable ranges all get 416
with `Content-Range: bytes */{size}`. A range queries and fetches
only intersecting chunks. Responses carry a strong
`ETag: "<file_id>"` (content is immutable) and `Accept-Ranges:
bytes`. `If-Range` is honored only on an exact ETag match (206);
a weak validator, a date, or anything else ignores `Range` and
serves the full 200 — never a 416. No `If-None-Match`/304 or
`Last-Modified`.

### 9.3 Memory and concurrency

Per request: one chunk uploading, up to two downloading, plus
Telegram client copies. Budgets that do exist: request bodies
(§11.2), part size (the signed capability), 32 live upload sessions
per owner (one conditional INSERT, so concurrent creates cannot race
past it; system sessions exempt, expired ones don't count), 4096
chunks per file, and a cron budget of 50 cleanup items / 25 seconds
per run (§10.2). Constants, not config — far above personal use, and
every env var is a setup question. What does not exist: distributed
concurrency control. A Durable Object per bot could bound per-bot
operations server-side, but client scheduling (§5.1) plus Telegram's
own rate limiting has been enough for a personal instance, so that
is a documented decision, not pending work. Cloudflare plan limits
remain the ceiling and are untested (§18.4).

### 9.4 Download failover via forward-retrieval

**Diagram — alternate access path: sibling forward-retrieval, no replication**

<img src="docs/diagrams/failover.png" width="520" alt="Download failover: a chunk's own bot hard-fails, so a sibling bot in the same channel forwards the message, downloads through the fresh file ID, and best-effort deletes the copy">

*The shared channel is what makes a dead bot's chunks reachable.
A rate-limited origin bot does not take this path.*

`file_id`s are per-bot. When a chunk's own bot hard-fails (or
transient retries run out), each eligible sibling in turn forwards
the chunk message inside the channel, downloads via the fresh
`file_id`, and best-effort deletes the forwarded copy (without
delete permission the copy stays). Any sibling failure, rate
limiting included, moves to the next sibling; the own bot being
rate-limited does **not** fail over (502). Provenance is unchanged,
so failover repeats on every download while the own bot is down.

Eligible sibling = enabled destination, different bot identity,
same current `chat_id` as the origin — and in practice still a
channel admin with a working token. So "one surviving bot reads
everything" holds only for such a bot, for chunks whose messages
still exist. A missing origin row cannot fail over.

## 10. Deletion and cleanup

### 10.1 Logical deletion

`DELETE /api/files/{id}` atomically moves `active → deleting` and
queues a cleanup job, one item per logical chunk row (a deduped
message can appear in several jobs). Returns 202
`{cleanup_job_id, status: "deleting"}`. The file is immediately
invisible to list/download; deleting again is 409.

### 10.2 Cleanup worker

**Diagram — asynchronous garbage collection: leases, retries, still-referenced chunks spared**

<img src="docs/diagrams/cleanup-state.png" width="520" alt="Cleanup states: a deletion job and its items move through queued, running, retry, and terminal states, with shared chunks spared while still referenced">

*Leases and requeue mean a crashed run or one exhausted item
cannot strand the rest; exact status meanings are below.*

Cron claims up to `CLEANUP_BATCH_SIZE` **jobs** per run, and spends
at most 50 items or 25 seconds across all of them — the rest stays
pending for the next run
with 60-second leases, one conditional UPDATE per claim. A
`running` job whose lease expired is due again — a crashed run is
reclaimed, finished items are not redone, and item backoff is
respected. Items retry with bounded backoff up to 10 attempts;
outcomes `deleted` / `unavailable` / `retry_wait` / `failed`, jobs
derive `completed` / `partial` / `retry_wait` / `failed`.

Unfinished items outrank failed ones in the job status, and each run
first requeues any `failed` job that still holds pending items, so
one exhausted item can never strand the rest.

Before touching Telegram, an item claims retirement of its physical
chunk. Read the statuses honestly: item `deleted` with
`last_error_code: "still_referenced"` means **nothing was deleted** —
another file or live upload still uses that shared chunk, and the
last reference to go queues the job that really removes it. Plain
`deleted` also covers "already retired" and "message already gone".
`unavailable` means no usable
channel/credential or a hard Telegram refusal (e.g. no delete
permission) — the message may still be in the channel. A
`completed`/`partial` job moves its file to `deleted`; a `completed`
upload job drops the session's staging rows; `failed` does neither. `GET /api/cleanup-jobs/{id}` (`files:read`) reports job and
per-item status, including Telegram message IDs.

### 10.3 Orphans (accepted)

If a `sendDocument` outcome is ambiguous — Telegram accepted it
but the response was lost, and a client retry may send again — the
unrecorded message is never reconciled. There is no channel scan
(the Bot API cannot list channel history anyway); orphans stay
until a human cleans the channel. Known-but-unrecorded messages
do get cleanup jobs (§8.3). Decided won't-fix, not pending work.

### 10.4 Admin file metadata and pagination

Full 12-scope token only. `GET /api/admin/files`: `page` (1),
`page_size` (25, max 100), `sort` = `name|size|uploaded`
(`uploaded`), `dir` (`desc`), `q` (filename substring, ≤200 chars),
`include_deleted` (`0|1`), `owner_id` (exact owner, or `system`
for NULL-owner rows; omitted = all owners). This is the one
all-owners listing. Returns page, totals, owner, bot count/name,
latest cleanup job. `GET /api/files/{id}/metadata`: the same view
plus `manifest_hash` (§6.3), `uploaded_by` (token ID/name or null),
and per-chunk hash, bot, credential version, message ID, physical
chunk status, and live-reference count. Deleted files included.

## 11. REST API contract

### 11.1 Route matrix

`src/http/router.ts` is the source of truth. Success is 200 unless
shown. "Admin" = all 12 scopes.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/`, `/dashboard` | public HTML | Token checked by the page via `/api/me` |
| GET | `/admin` | public | 302 → `/dashboard` |
| GET | `/healthz` | public | `{"ok":true}`; still needs valid config |
| OPTIONS | `/api/*`, `/transfer/*`, `/healthz`, `/mcp` | public | 204 CORS preflight; 404 elsewhere |
| POST | `/mcp` | bearer | §15; other methods 405 |
| PUT | `/transfer/uploads/{id}/{part}` | signed | §8.3 |
| GET, HEAD | `/transfer/downloads/{id}` | signed | `?download=1`; 200/206/416 |
| POST | `/api/uploads` | `uploads:create` | 201, also for idempotent replays |
| GET | `/api/uploads/{id}` | `uploads:read` | §8.5 |
| POST | `/api/uploads/{id}/complete` | `uploads:complete` | Idempotent |
| DELETE | `/api/uploads/{id}` | `uploads:cancel` | `{status:"cancelled"}` even if already completed |
| GET | `/api/files` | `files:read` | Active, caller's owner only (admin included); `limit` 1–100 (50), `cursor` |
| GET | `/api/files/{id}` | `files:read` | Active only |
| GET, HEAD | `/api/files/{id}/content` | `files:download` | §9 |
| POST | `/api/files/{id}/download-url` | `files:download` | Signed URL + `expires_at` |
| DELETE | `/api/files/{id}` | `files:delete` | 202 |
| GET | `/api/admin/files`, `/api/files/{id}/metadata` | admin | §10.4 |
| GET | `/api/cleanup-jobs/{id}` | `files:read` | §10.2 |
| GET | `/api/stats` | `stats:read` | Instance-wide active files/bytes, bots, queued/retry jobs |
| GET | `/api/me` | any token | `{id, name, scopes, owner_id, owner_name}` |
| GET, POST | `/api/tokens` | admin | POST 201, plaintext once (§12.1) |
| DELETE | `/api/tokens/{id}` | admin | Revoke |
| GET | `/api/telemetry/events`, `/summary`, `/archives`, `/archives/{day}/download` | admin | §17; operator data, root-only |
| GET | `/api/channels`, `/api/channels/{id}` | `channels:read` | Safe metadata, incl. `chat_id` |
| POST | `/api/channels` | `channels:write` | 201; `{chat_id, bot_token, name?, priority?, enabled?}` |
| GET | `/api/channels/{id}/health` | `channels:read` | §5.3; 200 even when unreachable |
| PATCH | `/api/channels/{id}` | `channels:write` | `{name?, chat_id?, priority?, enabled?}` |
| DELETE | `/api/channels/{id}` | `channels:delete` | Disable only |
| POST | `/api/channels/{id}/credentials` | `credentials:write` | 201; `{bot_token}` |
| POST | `/api/channels/{id}/credentials/{cred}/retire` | `credentials:write` | §4.3 |

### 11.2 Response and error conventions

Errors: `{"error": {"code", "message", "request_id"}}`, where
`request_id` is a per-request UUID (also the telemetry key).
Internal and upstream bodies are never echoed; Telegram failures
that propagate map by kind to fixed messages (400
`invalid_resource`, 401, 403, 429 `rate_limited`, 502
`upstream_error`), while upload/download paths report their own
failures as 502. In use: 400, 401 (`unauthorized`,
`invalid_capability`), 403, 404, 409 (state conflicts, named codes
above), 413, 416, 422, 429, 500, 502. **No 503 is ever emitted.**
A known path with the wrong method is 404, not 405 — MCP is the
only 405. REST JSON bodies over 65,536 characters are 413; a body
must be a JSON object (empty = `{}`).

CORS on every response, errors included:
`Access-Control-Allow-Origin: *`, methods
`GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS`, headers including
`Authorization` and the MCP headers, max-age 86400, no
`Allow-Credentials` (bearer tokens, never cookies). Any origin can
call the API; the token is the only gate.

### 11.3 Payload notes

Channel responses carry ID, name, `chat_id`, bot identity/username,
current credential ID, enabled, priority, timestamps — never token
material. File views: ID, filename, MIME type, size, chunk
size/count, status, `created_at`. Filenames are sanitized metadata
(path separators, controls, and most punctuation removed, ≤255
chars), so the stored name may differ from the uploaded one.

## 12. Authentication and authorization

Scopes say what kind of thing a token may do; its **owner** says
whose files. An owner is the identity shared by tokens (a person, a
phone, an agent): every token belongs to exactly one, and upload
sessions and files carry the owner of the token that created them.
A NULL file/session owner is the system itself (telemetry archives,
§17.2). Owner names are unique case-insensitively; owners are never
deleted, and there is no sharing, quota, or transfer.

- **Normal listing is own-owner only, for everyone** — the admin
  included. The admin endpoints (§10.4) are the one all-owners view.
- **Direct access by ID** (metadata, content, download URL, delete,
  upload status/complete/cancel, cleanup job) is the owner, plus
  **root**: any full 12-scope token, whichever owner it belongs to,
  is a superuser for the whole instance, system rows included.
  Anyone else gets the same 404 as a row that does not exist, never
  a 403 confirming the ID. The rule lives in the shared services,
  so REST and MCP inherit it.
- **Signed capabilities are not re-checked against ownership**
  (§12.3): minting one is checked, using one is not, which is what
  makes a signed link shareable until it expires.
- **Still instance-wide:** dedup (§8.7, with its chunk-existence
  leak), `stats:read` aggregate counts (telemetry itself is
  root-only, §17), and the bot
  pool — `channels:*`/`credentials:write` are not per-owner.
  Idempotency keys are per-owner (§8.1). `created_by_token_id`
  remains display only.

### 12.1 API tokens

Random `tcs_…` bearer tokens, SHA-256 hash stored, plaintext shown
once, optional expiry, `last_used_at` updated at most every five
minutes (a read must not become a D1 write). Revoked or
expired tokens fail 401. Token management requires all 12 scopes —
there is no `tokens:write`, so a limited token cannot escalate.
Presets (wire names): `admin` (all 12), `files` (uploads + files
read/download/delete), `upload_download` (uploads + files
read/download), `read_only` (`files:read`, `files:download`) — or
explicit `scopes`. Generated tokens are 256-bit random, and they are the
recommendation, administrators above all: the admin token is root
for the whole instance, so it should come from the generator and
live in a password manager. A chosen `value` stays allowed — a
phone token you can type is the point —
but the API is on the public internet, so creation enforces a floor:
12 characters (16 for a full-scope token), at most 256 printable
ASCII, no spaces or quotes, not a common password or one repeated
character. Existing tokens are untouched. A value must never have
been used:
**a revoked token's value cannot be reused** (409 `token_exists`,
the hash row remains). You cannot revoke your own token (409
`current_token`) or the last live admin (409 `last_admin`).

Creating a token takes `owner_id` (existing owner) or `owner_name`
(creates one, reusing a case-insensitive match); neither means the
caller's own owner, and both together must agree. `GET /api/tokens`
also returns the owner list. The bootstrap insert in
[docs/SETUP.md](docs/SETUP.md#3-first-api-token) needs no
`owner_id` — the column defaults to `owner_default`.

`files:read` alone sees metadata, never bytes: content and signed
links both need `files:download` (§11.1). Every preset that
downloads carries it.

### 12.2 Scopes

`uploads:create`, `uploads:read`, `uploads:complete`,
`uploads:cancel`, `files:read`, `files:download`, `files:delete`,
`channels:read`, `channels:write`, `channels:delete`,
`credentials:write`, `stats:read`. Missing/invalid token 401,
missing scope 403. The dashboard UI additionally requires all 12;
the root page gates each control on its exact scope. UI gating is
convenience — the API enforces scopes per route.

### 12.3 Signed transfer capabilities

HMAC-SHA-256 over canonical JSON, `base64url(payload).base64url(mac)`,
constant-time verify. Binds version 1, subject (one session or
file), scope, methods, expiry, and for uploads max part size. No
key ID, no rotation, no revocation: a capability is valid until it
expires or `SIGNING_SECRET` changes (which invalidates all of
them). Download links are not re-checked against scopes, only
against the file still being active. That is the revocation story,
in full: short TTLs, delete the file, or rotate the secret — see the
incident playbook in [docs/SETUP.md](docs/SETUP.md#if-something-leaks).
A session's part-write capability is minted only for a caller with
`uploads:create` (or system work): a read-only status check returns
`upload_url: null`, because the capability *is* a write credential.

Browser credential, decided: the pages keep the pasted token in
`localStorage`. Cookie sessions would need a login service, CSRF
handling, and a second credential type for the API and MCP, which
are bearer-only anyway; the sandbox CSP above is what stops stored
content reaching that storage. Operators who want another gate can
put Cloudflare Access in front of `/dashboard`
([docs/SETUP.md](docs/SETUP.md#optional-cloudflare-access)).

## 13. Credential encryption and key management

AES-256-GCM, 32-byte `MASTER_ENCRYPTION_KEY`, fresh 12-byte nonce
per encryption, AAD `credential_id|bot_identity_id|version`.
Telemetry archives use a domain-separated subkey (§17).

### 13.1 What does not exist

Key version is hardcoded `"1"`. There is no master-key rotation or
re-encryption tool, and no signing-secret rotation beyond "change
it and break outstanding links". Evaluated and left manual: versioned
rotation means a keyring, dual-read, and a re-encryption pass over
credentials and archives, for a key that only changes if it leaks —
and if it leaks, the bot tokens it protects must be revoked at
BotFather anyway, which is the same hand-work. Losing the master key
loses every stored bot token and telemetry archive; recovery is
re-entering bot tokens by hand. Back the key up offline; D1
backup/restore is documented in
[docs/SETUP.md](docs/SETUP.md#backups) but not rehearsed here (§18.4).

File chunks are **not encrypted**. Optional authenticated chunk
encryption was evaluated and not built: per-chunk keys break global
dedup (identical plaintext must map to one stored chunk, or dedup
goes), Range reads must fetch and decrypt whole chunks to serve any
slice (true today, but authentication makes partial reads all-or-
nothing), and the key would live in the same Worker that serves the
files — it protects against a channel reader, not against this
instance. What does protect chunks today: a private channel
(public ones are refused on create and on chat change), opaque
random document names that reveal neither filename nor part
grouping, and bots as the only channel admins. Anyone who can read
the channel, or who holds a bot token, can read chunk bytes — that
is the trust boundary. Every bot in the pool can read every owner's
chunks (forward-retrieval depends on it), and dedup is global, so
owners are isolated by this API, not by Telegram. Owner-scoped
dedup and per-owner channels are the price of hostile multi-tenancy,
which is not the target.

## 14. Telegram client and retry policy

One client per bot token per operation, 30-second request timeout.
Error kinds by code: 429/`retry_after` → `rate_limited`, 401
authentication, 403 permission, 400/404 invalid resource, 5xx and
network failures transient, rest permanent. Bot API calls retry
transient and rate-limited failures up to 3 times (fixed, not
config) with exponential backoff + jitter; `retry_after` is
honored but **capped at 60 seconds**, so a longer Telegram wait is
retried early and can fail again. The file-byte fetch itself is not
retried in the client; services retry transient failures up to
`MAX_PART_RETRIES` (§5.2, §9.4). Hard failures are never retried by
the client.

`MAX_CONCURRENT_TELEGRAM_OPERATIONS` sizes a semaphore inside one
client instance. Clients are built per operation, so in practice
it bounds almost nothing — it is not per-bot or global concurrency
control. `deleteMessage` treats "already gone" as success.

## 15. MCP contract

Stateless Streamable HTTP, JSON responses, no session, fresh
server per request. `POST /mcp` only: every other method is 405,
except the CORS `OPTIONS` preflight (204). Every POST, `initialize`
included, needs a valid bearer token (401 JSON-RPC error otherwise).
Bodies over 64 KiB are 413. `tools/list` is filtered to the token's
scopes; handlers enforce scope again. Tool failures return MCP
`isError` results with a stable `{code, message}`, not HTTP errors.

MCP is a subset of REST, not parity: **no token management,
telemetry, admin files/metadata, channel health, `/api/me`, or
authenticated content download.** Bytes never move through MCP.

### 15.1 Tool inventory

16 tools, scopes mirroring REST:

- Files/transfers: `create_upload`, `get_upload_status`,
  `complete_upload`, `cancel_upload`, `list_files`,
  `get_file_info`, `get_download_url`, `delete_file`,
  `get_cleanup_status`, `get_storage_stats`.
- Pool: `list_channels`, `create_channel`, `update_channel`,
  `rotate_channel_credential`, `retire_channel_credential`,
  `disable_channel`.

Schemas in `src/mcp/schemas.ts` are the contract; `tools/list`
serves them.

### 15.2 Tool rules

Same services, same scopes, same ownership rules as REST (§12):
tools are filtered by scope, files by owner.
`create_upload` accepts `idempotency_key` and returns
`part_url_template`, assignments, and a state-appropriate
instruction; terminal sessions get null URLs and `file_id` when
completed. `get_download_url` mints the same signed link as REST.
Bot tokens are accepted only by the pool tools and never returned.
Verified with the official MCP client in tests; a second real
client and mid-call disconnect behavior are unverified (§18.4).

## 16. Configuration contract

Bindings/secrets: `DB` (D1), `MASTER_ENCRYPTION_KEY` (base64,
exactly 32 bytes), `SIGNING_SECRET` (at least 32 characters; setup
generates 48 random bytes — a shorter one was typed by hand, and
upgrading with one means rotating it first, which breaks
outstanding signed links).
Missing or invalid → 500 on every route. Local dev reads them from
`.dev.vars` (see `.env.example`); production from
`wrangler secret put`.

| Var | Default | Cap | Meaning |
|---|---|---|---|
| `CHUNK_SIZE` | 16777216 | 20971520 (20 MiB) | Bytes per chunk, new uploads only; must be ≤ `MAX_FILE_SIZE` |
| `MAX_FILE_SIZE` | 10737418240 | — | 10 GiB; larger uploads 413 |
| `UPLOAD_TTL_SECONDS` | 3600 | 86400 | Fixed session lifetime |
| `DOWNLOAD_TTL_SECONDS` | 900 | 86400 | Signed-link lifetime |
| `MAX_CONCURRENT_TELEGRAM_OPERATIONS` | 2 | 32 | Per-client-instance semaphore (§14) |
| `MAX_PART_RETRIES` | 3 | 10 | Service-layer transient retries per part/chunk |
| `CLEANUP_BATCH_SIZE` | 25 | 100 | Cleanup **jobs** claimed per cron run |

All must be positive integers; anything else is a config error
(500 everywhere). Cron `*/5 * * * *` runs cleanup, then expired-
upload reclaim, then telemetry archive/prune, in that order — a
failure stops the later steps that run.

## 17. Telemetry and operations

Local only, no phone-home. One event shape (UTC day, request ID,
sequence, category, name, outcome, duration, status/error code,
actor/channel/resource IDs, bytes, small `detail`), buffered per
request/cron run and flushed best-effort — telemetry failure never
fails the operation, and events can be lost.

### 17.1 Event capture

- **HTTP:** one event per request that gets a context (config
  failures before that are not recorded), named by route template,
  e.g. `GET /api/files/:id`. Health checks, CORS preflights, and
  unauthenticated 404s write no rows at all — scanner noise must not
  be able to write D1 at will; authenticated and signed-link 404s
  are kept.
- **Telegram:** every Bot API attempt including retries and file
  downloads — method, attempt, outcome, error kind/code,
  `retry_after`, bytes.
- **DB:** calls through the app-context wrapper only — verb, table,
  SQL-template fingerprint, parameter **count**, row counts. The
  telemetry sink and archive reads/writes use the raw binding and
  are not logged, so this is not literally every DB call.
- **System:** cron and archive outcomes.

No field holds headers, query strings, bodies, parameter values,
filenames, chat IDs, signed URLs, Telegram file IDs/paths, or
secrets. Caller-influenced fields are bounded once, at the buffer:
names and detail strings truncated and stripped of control
characters, an ID that is not ID-shaped dropped, an MCP method kept
only if protocol-shaped, a DB batch collapsed to one event with a
statement count. Audit is a filter
(authenticated mutating HTTP events; mutating MCP tool calls count,
read-only ones don't), not a separate log.

Queries (root-only — events name every owner's activity;
`GET /api/stats` stays `stats:read` bare aggregates): `events` takes `day` (default today UTC),
`limit` 1–500 (100), `offset`, `category`, `name` (substring),
`outcome`, `request_id`, `channel_id`, `audit=1`; newest first.
`summary` takes `day`. `archives` lists the manifest;
`archives/{day}/download` returns decrypted JSONL, `no-store`,
never via signed URL. Future days 400; missing archive 404;
incomplete archive 409 `archive_not_ready`.

### 17.2 Retention and cold archive

Days are UTC. Cron archives the oldest unarchived complete day,
one per run (empty yesterday gets a manifest row too), and prunes
hot rows only for archived days older than yesterday — so today
and yesterday stay hot, and an archive failure keeps the rows. An
archive is a regular file, `telemetry-YYYY-MM-DD.jsonl.gz.enc`,
uploaded through the normal path: JSONL → gzip → AES-256-GCM with
a domain-separated master subkey. Cron has no actor, so the file is
system-owned (NULL): absent from every normal listing, visible in
the admin listing under the `system` filter, and reachable or
deletable directly only by root, like every telemetry route.
Aggregate stats still count archive files. Reading an old day
buffers and decrypts the whole day in the Worker — the one
whole-file buffer in the codebase — with no decrypted cache.
Losing the master key, the archive file, or every usable bot loses
that day.

### 17.3 Still missing

No alerting, metrics export, health polling, or tested
backup/restore; the runbook is the incident playbook and backup
steps in docs/SETUP.md. `/healthz` proves the Worker and config
load; it does not touch D1 or Telegram.

## 18. Testing and release gates

`npm run check` = Biome lint, typecheck, web-freshness (rebuilds
`web/`, so `npm --prefix web ci` first), Vitest. Node 24 in CI;
the fake D1 is `node:sqlite` running the real migrations, Telegram
is a deterministic mock.

### 18.1–18.3 What the suite covers

Unit and integration together, by file in `test/`: chunk math,
range/ETag/`If-Range`, striping and re-placement, signing and
AES-GCM, tokens and presets, CORS, router and pages, upload races
(complete/cancel/expire, concurrent parts), dedup reuse/retirement
races, download failover and abort, cleanup leases, ownership
(isolation, root, system rows, 0006 backfill), admin
files/metadata, telemetry and archives, MCP tools/scopes with the
official client, and a mock-Telegram end-to-end flow. Security
(`security-*.test.ts`): the file-header matrix (sandbox only for
scriptable types, never on media/PDF; 200/206/HEAD, signed and
content routes), a negative scope matrix over every REST route and
MCP tool, 11-of-12-is-not-root, capability misuse, credential
floors, session/chunk/cron budgets, stranded-job requeue, retained
shared chunks, public-channel refusal, telemetry bounds. Setup
(`setup-*.test.mjs`): the wizard against mocked Wrangler, Telegram,
and Cloudflare APIs — credentials, marker discovery, config
merge/preservation, resume, smoke transfer. Mocked is the word: it
has not run against a fresh Cloudflare account.

What it does not cover: real Telegram or Cloudflare behavior. Live
verification so far is the operator's own deployment, by hand —
striped upload, verified download, Range, cleanup, telemetry
archival. There is no automated live end-to-end suite, no load
test, and mock behavior (permissions, rate limits, `file_id`
rules) is assumed, not proven.

### 18.4 Production release gates

Not production-ready until, at minimum:

- Load-tested on the target Cloudflare plan (request size, memory,
  CPU, subrequests, concurrency) with realistic file sizes and bot
  counts.
- Telegram limits and permission behavior verified against the
  real Bot API, including rate limiting and cleanup without delete
  permission.
- MCP verified with a second real client and mid-call disconnects.
- Backup/restore for D1 and the master key documented and actually
  rehearsed.
- Monitoring, alerting, and runbooks exist.
- The setup wizard run end to end on a fresh Cloudflare account
  (today: mock-tested only), and Cloudflare free-tier compatibility
  checked on a real free plan rather than assumed.
- Ownership (§12) exercised live with more than one real owner, or
  the instance stays explicitly single-operator.

Accepted as-is, not gates: ambiguous-send orphans (§10.3),
client-scheduled per-bot concurrency with no Durable Object (§5.1,
§9.3), manual key rotation and unencrypted chunks (§13.1),
`localStorage` bearer tokens instead of cookie sessions (§12.3),
global dedup and a shared bot trust boundary (§13.1) — revisit if
the instance stops being single-operator.

## 19. References

- [Telegram Bot API](https://core.telegram.org/bots/api)
- [Cloudflare Workers](https://developers.cloudflare.com/workers/)
  and [D1](https://developers.cloudflare.com/d1/)
- [Model Context Protocol](https://modelcontextprotocol.io/specification)
