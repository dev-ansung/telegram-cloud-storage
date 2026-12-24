# Technical reference — Telegram Cloud Storage

Contracts and invariants of the code as built. Rationale and
capacity: [DESIGN.md](./DESIGN.md); setup and recovery:
[docs/SETUP.md](docs/SETUP.md). Unbuilt work is labelled a
limitation. Section numbers are stable — source comments cite them.

## 1. Scope

One Worker (API, two pages, MCP, cron), one D1, a bot pool storing
bytes as documents in private channels — normally one shared
channel. Hosted Bot API only ([DESIGN.md](./DESIGN.md#1-requirements-single-operator-single-copy-no-server) §1).

Sharing is short-lived capability links (§12.3–§12.5), plus
published custom aliases — standing public names until revoked.
Not built: persistent ACLs/quotas/ownership transfer,
replication, ambiguous-send reconciliation, key-rotation tooling,
health polling, alerting (§10.3, §12, §13, §18.4).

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
   responses, logs, and errors never carry them, signed
   capabilities, or Telegram file URLs.
5. State transitions that race (complete/cancel/expire, delete,
   chunk reuse/retirement, cleanup claim) are conditional SQL
   updates or atomic batches, not check-then-write.
6. File content is immutable: a file ID names one byte sequence
   until deletion.

## 3. Components

Architecture diagram and plane split: [DESIGN.md](./DESIGN.md#2-metadatadata-plane-separation-d1-is-the-map-telegram-is-the-bytes) §2. Cron
`*/5` runs cleanup, expiry, retention, and the error prune (§16).

`buildContext` validates config and both secrets before routing,
so invalid config makes **every** route 500, including `/healthz`
and the pages.

### 3.1 Source layout

| Path | What |
|---|---|
| `src/index.ts`, `cron.ts`, `context.ts`, `config.ts` | Worker entry, cron run, per-request context, config |
| `src/http/` | Route tables, CORS, errors, REST handlers, API docs (`docs/`), committed page HTML |
| `src/storage/` | Uploads, placement, dedup, downloads, cleanup, files |
| `src/pool/` | Bots/channels, credentials, striping, health |
| `src/telegram/` | Bot API client, error classification, retries |
| `src/auth/`, `src/crypto/` | API tokens, HMAC capabilities, AES-GCM |
| `src/db/` | All SQL, grouped by concern |
| `src/mcp/`, `src/observability.ts` | MCP transport/tools; log line, Telegram errors (§17) |
| `src/invocation-budget.ts`, `src/cancellation.ts` | Counted per-invocation D1/external budget (§10.2); abort, timeout, cancellable sleep |
| `web/` | Page source: React `/` and `/dashboard`, framework-free `/request` (separate package) |
| `migrations/`, `test/` | D1 migrations; Vitest suite (mock Telegram, fake D1, mocked setup wizard) |
| `scripts/` | Setup wizard (`setup.mjs`, `setup/`), deploy config detection, web-freshness check, screenshots |

REST and MCP call the same services. Pages build to single HTML
files committed as `src/http/*-html.ts`.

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
exactly then), rejects a duplicate name (409), then stores the
encrypted token. One service, so dashboard, REST, and MCP all get
the public check, as does a destination whose chat changes;
unrelated edits are not re-checked, and nothing notices a channel
made public afterwards. Post/delete permission is **not** verified
— a bot without them provisions fine and fails on first
upload/cleanup.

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
enforcement** (bundled pages and MCP instructions do it; the server
accepts more, §14). Why accepted: [DESIGN.md](./DESIGN.md#5-bounded-concurrency-and-buffering--client-scheduled-no-global-backpressure) §5.

### 5.2 Mid-upload re-placement

Per part PUT: the Bot API client first retries transient and
rate-limited calls itself (§14). Then, at the service layer:

- **Rate limited:** no failover. The PUT fails 502, carrying
  Telegram's `retry_after` as `Retry-After` +
  `retry_after_seconds` when it named one, and the client retries
  after that wait.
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
chunk. `CHUNK_SIZE` caps at 20 MiB — the download limit sizes the
chunk ([DESIGN.md](./DESIGN.md#3-multipart-upload-striping-across-bot-identities-checkpoint-resume) §3). Recorded per session/file, so changing
the var only affects new uploads.

### 6.2 Chunk math

`total_chunks = ceil(size / chunk_size)`; every part except the
last is exactly `chunk_size`, the last is the remainder. Size must
be a positive safe integer — **zero-byte files are rejected** —
and at most `MAX_FILE_SIZE` (413). A file needing more than 4096
chunks is refused too (§9.3). A part PUT must be
exactly its expected length.

### 6.3 Integrity

Recorded digests are server-computed. A client digest is accepted
in exactly one place — preflight (§8.7), where it can only adopt a
chunk the server already hashed and the caller's owner already
holds; it never becomes the record of new bytes.
Downloads re-verify size + digest per chunk before emitting. No
whole-file hash ([DESIGN.md](./DESIGN.md#6-random-access-range-and-chunk-checksumming-detection-not-repair) §6). Admin `manifest_hash` (§10.4)
hashes `part:sha256:size` lines: chunk content and order, **not**
the bot/message map.

## 7. D1 schema

Migrations are the schema; this is only a map. Entity diagram:
[DESIGN.md](./DESIGN.md#21-logical-vs-physical-chunks-the-load-bearing-entity-split) §2.1.
`0001_init` (pool, files, sessions, tokens, cleanup),
`0002_part_assignments`, `0003_telemetry`, `0004_chunk_dedup`
(`physical_chunks` + links), `0005_upload_creator`
(`created_by_token_id`), `0006_ownership` (`owners`; `owner_id` on
tokens, sessions, files), `0007_guest_uploads`
(`upload_invitations`, §12.4), `0008_share_aliases` (memorable-link
names and tombstones, §12.5), `0009_alias_key_generation` (the
signing-secret generation each generated/guest name was minted
under; rows from before it stay NULL and fail closed, never
backfilled — those names live 15 minutes by default, 24 hours at
the cap, and their tombstones stay; published custom names carry
no generation binding, §12.5), `0010_token_suffix`, `0011_telemetry_indexes`,
`0012_telegram_errors` (drops the telemetry tables, §17),
`0013_rows_read_indexes` (covering indexes so the live-session cap,
admin cleanup lookup, and alias caps read only matching rows — D1
bills rows read, and the cap count alone cost millions a day once an
owner held thousands of sessions). Upgrade
order depends on what is pending (procedure:
[docs/SETUP.md](docs/SETUP.md)): with prior migrations in, deploy
first, then apply 0012 — new code tolerates the missing table
(§17.2), old code needs the telemetry tables 0012 drops; 0011 is
then moot (indexes on a table 0012 drops). If 0007–0010 are also
pending, take a maintenance window, apply the migrations, and
deploy immediately — neither code version fits the whole span
(old code against 0006 likewise inserts NULL session/file owners,
which read as system). There is no downgrade path. 0004 backfills active files and live staging only, and does
not merge historical duplicates. 0006 seeds a `Default` owner
(`owner_default`) and backfills everything to it except system files/sessions, which stay NULL (§12).

| Table | Holds |
|---|---|
| `bot_identities`, `bot_credentials`, `storage_channels` | Pool (§4); token ciphertext + nonce + key version |
| `files`, `file_chunks` | Published files; logical chunk map with origin + `physical_chunk_id` |
| `physical_chunks` | One row per confirmed Telegram document: content hash, origin, `live`/`retiring`/`retired` |
| `upload_sessions`, `upload_session_candidates`, `upload_part_assignments`, `upload_parts` | Session state (incl. creator token, nullable), candidate snapshot, part→bot map, accepted staging parts |
| `owners`, `api_tokens`, `idempotency_keys` | Owners (§12); token hashes/scopes/owner; upload idempotency, part reservations, dedup claims |
| `upload_invitations` | One redemption row per guest link: reserved session, guest-secret hash, fingerprint (§12.4) |
| `share_aliases` | One row per memorable name, ever: type, owner, capability claims, published target, or tombstone (§12.5) |
| `cleanup_jobs`, `cleanup_job_items` | Durable deletion work (§10.2) |
| `telegram_errors` | Telegram calls the client gave up on (§17.2) |

### 7.3 Schema rules

No reference counters (§8.7); reuse/retirement serialize on
`physical_chunks.status`. `created_by_token_id` is nullable, no
foreign key (pre-0005 and system sessions have none), display only.
Telegram calls happen outside D1 batches.

## 8. Uploads

States: `created → uploading → finalizing → completed`, or
`cancelled` / `expired` / `failed`. (`cancelling` exists only to
finish sessions stranded by older code.)

**Diagram — multipart upload: checkpointed parts, capability URLs, atomic publish**

<img src="docs/diagrams/upload-sequence.png" width="540" alt="Upload sequence: a client creates a session, PUTs parts to signed URLs while the Worker stores chunks in Telegram and records them in D1, then completes the upload to publish the file">

*Happy path; dedup (§8.7), re-placement (§5.2), and races
(§8.3–§8.6) are the text below.*

### 8.1 Session creation

`POST /api/uploads`: `filename` (sanitized, ≤1024 chars in),
optional `mime_type` (default `application/octet-stream`), `size`,
optional `channel`, `allow_failover`. No enabled destination → 422
`no_destination`; pinned-but-disabled → 422 `channel_disabled`.
TTL is `UPLOAD_TTL_SECONDS` from creation, fixed: status calls
re-mint the capability but never extend `expires_at`, and part
PUTs after expiry get 409 `session_expired`.

`Idempotency-Key` header (MCP: `idempotency_key`): same key + same
fingerprint returns the original session, even if terminal;
different fingerprint → 409 `idempotency_conflict`. The fingerprint
covers filename, MIME type, size, and `channel` — **not**
`allow_failover`, so a replay that only flips it returns the
original session unchanged. Keys are scoped by owner (the owner is
folded into the stored key), not per-token; pre-0006 keys are
honoured only for the owner of the session they name. Session,
routing snapshot, and key commit in one D1 batch, the session
insert conditional on the owner's live-session cap — a capped
owner writes nothing, and no crash leaves a session without
placement.

### 8.2 Signed upload capability

`upload_url` is `/transfer/uploads/{id}?token=...`; insert
`/{part_number}` before the query to PUT a part (MCP returns a
ready `part_url_template`; capability contract §12.3). Only `created`/
`uploading` sessions get one: terminal and in-transition sessions
return `upload_url: null`.

### 8.3 Chunk acceptance

The body is read bounded by the capability's max part size.
Identical bytes for a committed part are a no-op (including after completion); different bytes →
409. A short-lived reservation stops two concurrent PUTs of one
part both sending to Telegram (the loser waits briefly, then 409
`part_in_progress`). Unpinned parts try dedup first (§8.7);
otherwise the part is sent (§5.2) and recorded only if the session
still accepts writes. If Telegram accepted but recording failed or
the session closed mid-send, that known message is queued for
cleanup and the PUT fails so the client retries.

### 8.5 Status and completion

`GET /api/uploads/{id}` returns status, `uploaded_chunks`,
`missing_chunks`, `accepted_parts` (this session's accepted parts
with server-computed SHA-256 and size), current `part_assignments`,
`upload_url` (or null), and `file_id`. A completed session reports
its parts from the published chunk map — all of them — and `file_id`
if the file record exists; other states report staging rows as
recorded.

**Resume integrity.** Metadata (name, type, size, mtime) cannot
prove the file picked after an interruption is the file that
started the upload, so before sending any missing part the bundled
pages — signed-in and guest (§12.4) alike — hash the selected file's
already-accepted parts, one chunk at a time, against
`accepted_parts`, and refuse a mismatch instead of publishing a mix
of two files. A completed guest retry is verified the same way
before it is reported delivered. Digests are session-scoped: the
session's owner or its guest, no other session's digests, nothing
about global dedup. The guarantee is exactly the accepted parts:
parts never uploaded have no server digest, so whatever the
selected file holds there is what gets sent. That prevents the
accidental wrong file; a client can always PUT any bytes its
capability allows, and the server trusts only its own digests of
what it received (§6.3). REST clients get the same `accepted_parts` in
status and may verify likewise; the server does not require it.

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
others poll 8 times 2 s apart (≤16 s, 16 D1 queries), then send
their own copy.

**Diagram — content-addressed deduplication: derived references, conditional retirement**

<img src="docs/diagrams/dedup-lifecycle.png" width="520" alt="Deduplication lifecycle: two files share one physical chunk, deleting one file spares the shared chunk, and a chunk is retired only when its last live reference goes">

*Reuse and retirement serialize on the physical chunk's status.*

Edges (trade-offs: [DESIGN.md](./DESIGN.md#4-content-addressed-deduplication-internal-only-fixed-offsets) §4):

- **Source-side preflight** (`POST /api/uploads/{id}/preflight`,
  `uploads:create`; MCP `preflight_upload`, ≤256 claims a call): the
  client hashes its chunks locally and offers `{part_number,
  sha256}` for one open session (≤4096, unique, in range; part sizes
  derived from the session). Each claim is adopted in one
  conditional insert requiring a `live` chunk referenced by the
  **same owner's** active file or live staging — root included, no
  global hash lookup exists. Returns `adopted_chunks` and the
  session's `missing_chunks`; a chunk deleted or retired first
  simply stays missing and uploads normally, and an adopted chunk's
  new reference protects it from cleanup, so no check-then-adopt
  window exists. Whole-file re-upload is the all-adopted case.
  Claims batch 100 per D1 query, so 4096 is ~41 queries before
  reads — most of a free invocation. Pinned uploads adopt nothing; guest sessions have no preflight
  route (a guest learns nothing about the owner's storage). The
  bundled pages hash chunk by chunk with progress and fall back to
  sending everything on any preflight failure.
- Retiring/retired and unreferenced chunks are ineligible;
  historical duplicates were never merged; a slow concurrent race
  can leave two physical copies.
- Files stay independent (own IDs, own deletion); a message is
  deleted only when its last live reference goes.
- Server-side dedup is global across owners: `deduplicated: true`
  reveals that identical chunk content exists somewhere on the
  instance, not whose file holds it (§12). That crossing requires
  transmitting the bytes; a bare digest crosses nothing.

### 8.8 Single-request upload: the same lifecycle, one round trip

`POST /api/files?filename=<URL-encoded name>`, raw bytes as the body,
for files of 1 through `CHUNK_SIZE` bytes inclusive (the current
config; 16 MiB default). Both `uploads:create` and
`uploads:complete` are required on the one caller, checked before the
body is read; no read, download, cancel, or admin scope, and the
token's owner owns the file, root included. The filename is decoded
exactly once, then multipart's validation and sanitization apply;
`Content-Type` is the file's MIME type (parameters dropped,
lowercased, omitted = `application/octet-stream`). No form data,
base64, channel pinning, preflight, or guest credentials. A declared
oversize is refused from `Content-Length`, the actual read is bounded
by the chunk size either way (a streamed body is cut at the cap, never
drained), and 413 names `POST /api/uploads` as the way up. Empty is
400. Success is 201 with the completion shape (`chunk_count: 1`), no
capability, signed URL, or Telegram identifier.

There is no second engine: the request runs
`createUpload → acceptPart(0) → completeUpload` internally
(`src/storage/single-upload.ts`), so placement, per-bot concurrency,
SHA-256 verification, server-side dedup, owner limits, atomic
publication, expiry, and cleanup are §8.1–§8.7 by construction. A new
unique file is one Telegram document, a dedup hit zero, under normal
operation; D1 work is the session's, unchanged — what drops is client
round trips (create + PUT + complete, often status or preflight too,
becomes one request). The session is real but never handed out.
Multipart stays preferable for larger files, resume across
connections, pinned bots, and preflight skipping bytes the owner's
storage already holds — which is why the bundled pages keep using it:
every unpinned browser upload preflights, pinned ones are ineligible
here, and the pages' progress, cancel, and resume are session-shaped.
Bytes never move through MCP; this route is REST only.

**Idempotency, bound to content.** Optional `Idempotency-Key`
(≤256 chars), claimed *before* the session exists, in its own
namespace of the shared table —
`files:single-upload:<owner>:<client key>`, beside
`uploads:create:...`, part reservations, and dedup claims, so the same
string on multipart create is a different key and no migration was
needed. The claim names a predetermined session ID: the table's
primary key picks one claim, and concurrent retries drive that one
session (creating it under the claimed ID if the claimant died first;
a duplicate-ID batch rolls back whole) instead of each creating a
session and racing for the key. The fingerprint is SHA-256 over the
normalized filename, MIME type, size, and the server-computed SHA-256
of the bytes — one hash pass, reused for part acceptance — so the same
name, type, and length with different bytes is 409
`idempotency_conflict`, including after completion. Multipart's
metadata-only fingerprint (§8.1) is untouched.

A lost response retried with the same key returns the original file,
still 201. Concurrent retries converge on one published file or
answer the lifecycle's retryable 409s (`part_in_progress`,
`session_conflict`); the retry uses the same key. A failure after the
part landed resumes without resending it to Telegram (the client
resends the body; its digest is checked against the recorded row),
even past `expires_at` while cron has not reclaimed the session;
ambiguous Telegram failures keep §8.3 handling, and exactly-once
external delivery is not claimed. Keys are never expired or purged,
like multipart create keys: one key names one logical upload for
good. A deleted file is 409 `file_deleted`, never revived; a
cancelled, expired, or failed session is 409 `session_state`
(`session_expired` past `expires_at` before cron reclaims it); a
capped owner (429) or missing destination (422) leaves the claim in
place, so the same key resumes once the block clears. Without a key,
repeats can create distinct logical files, and a failed attempt is
cancelled best-effort so no live session is left behind.

The filename rides in the URL. The log line records only the route
template (`POST /api/files`) — no query string, name, key, or body in
application logs — but external access logs (a proxy, Cloudflare) may
capture the name. Multipart keeps it in a body; use that when the name
itself is sensitive.

### 8.9 Document identity at the send boundary: opaque by default, opt-in names

Every physical send decides its Telegram name and MIME type in one
place (`src/storage/part-placement.ts`, sent by `src/telegram/client.ts`).
Default: `chunk_<uuid>.bin` and `application/octet-stream` — the
channel reveals neither a filename, a type, a part count, nor which
chunks belong together.

`TELEGRAM_PRESERVE_FILENAMES=true` (§16, off by default) lifts that
for exactly one case: a newly sent document whose session has
`total_chunks = 1` (chunk size is frozen at creation) **and** was
created by an authenticated token. It goes up under the session's
sanitized logical filename and validated MIME type, whether it
arrived single-request (§8.8), multipart, or from an MCP-created
session — all three land at the same boundary. Provenance is the
session's `created_by_token_id`: guest sessions (an owner, no actor),
internal system uploads (neither), and pre-`0005`
sessions carry null, so guest submissions and internal files stay
opaque, as does every multi-part file. The name was sanitized and the
type validated at creation; sanitization runs again at the boundary,
so paths, traversal, and control characters never reach Telegram,
length caps at 255 characters, and a name with nothing left falls
back to `file`. Still `sendDocument`, images and video included —
never a media method, never transcoded, and no Telegram preview is
guaranteed.

**First physical upload wins.** A dedup hit sends nothing, so it
never renames, copies, or re-uploads the existing document: identical
bytes under another name or type keep the first sender's Telegram
identity (a pinned upload sends its own copy, §8.3, under its own).
D1 is authoritative for every logical filename and MIME type, so
downloads are unchanged either way and nothing reads a Telegram name
back. Changing the flag applies to future physical uploads only; no
migration, no retroactive rename.

The trade-off is the point of the flag: with it on, anyone who can
read the channel — its members, a bot-token holder, Telegram — may
see those files' original names and types, sensitive metadata
included. Authorization does not change, and chunks are still not
encrypted (§13.1).

## 9. Downloads and Range

Three doors, same service: `GET|HEAD /api/files/{id}/content`
(bearer, `files:download`), `GET|HEAD /transfer/downloads/{id}`
(signed link, `DOWNLOAD_TTL_SECONDS`, default 900), and
`GET|HEAD /s/{alias}` for a published custom alias (§12.5; a
generated name there 302s into the signed path instead). Only
`active` files are visible; anything else is 404 at the origin.
`?download=1` forces `attachment` **on the signed route only**;
playable types (video, audio, image, PDF, text) are otherwise
`inline`, the rest `attachment`. HEAD returns headers without
fetching chunks.

Stored bytes are untrusted (uploader-chosen MIME, same-origin
signed and published links; no separate content origin). Every
file response (200, 206, HEAD, all three routes) carries
`X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`;
scriptable types (`text/html`, any `+xml`, any `…/xml` — SVG and
XHTML included, case-insensitive) add
`Content-Security-Policy: sandbox` (opaque origin, scripts off, so
stored content cannot reach this origin's token storage). Media,
PDF, images, and plain text get **no** CSP — a sandbox breaks
Chrome playback and Range streaming. Pages, errors, and health get
nosniff/no-referrer too.

### 9.1 Full download

Chunks stream in order from their recorded bot and credential
version, verified, then emitted; the next prefetches meanwhile —
at most two in memory, never the whole file — except a ≤10 MiB
byte-cache fill, which buffers the verified bytes (§9.2). Client
disconnect aborts in-flight/prefetched Telegram reads and waits. A mid-stream chunk failure errors a stream
whose headers (including `Content-Length`) already went out.
[DESIGN.md](./DESIGN.md#6-random-access-range-and-chunk-checksumming-detection-not-repair) §6.

### 9.2 Range parsing

One `bytes` range: closed, open-ended, or suffix, clamped to the
file. Malformed, multi-range, and unsatisfiable ranges all get 416
with `Content-Range: bytes */{size}`. A range queries and fetches
only intersecting chunks. Responses carry a strong
`ETag: "<file_id>"` (content is immutable) and `Accept-Ranges:
bytes`. `If-Range` is honored only on an exact ETag match (206);
a weak validator, a date, or anything else ignores `Range` and
serves the full 200 — never a 416. `If-None-Match` (weak
comparison, lists and `*` included) answers 304 with no body,
evaluated after the access check and before `Range`, so a deleted
or invisible file 404s at the origin rather than confirming a
cached copy (a published alias's edge/browser copy is the stated
exception, below), and
revalidation costs one D1 read and no Telegram fetch. No
`Last-Modified`.

Signed downloads carry `Cache-Control: private, max-age=N` where N
is the capability's remaining life: a browser may reuse the bytes
until the link itself expires, and no shared cache or CDN may store
a bearer-secret URL. Bearer content sends no `Cache-Control` (304
revalidation still applies). Generated-alias and guest redirects
stay `no-store`; following one lands on a signed URL whose max-age
ends at the alias expiry, because resolution never renews it.
A published custom alias is the opposite: bytes directly at
`/s/{alias}` with `Cache-Control: public, max-age=86400`, held in
the Workers Cache API at the edge up to 10 MiB — over that cap,
`public, max-age=0, must-revalidate`, so shared caches revalidate
(ETag/`If-None-Match` 304, HEAD included) instead of serving
stale. A Range answer is `206` with `no-store`, never cached.
Deletion or revocation purges only the local colo's edge copy;
other colos, browsers, and shared caches may serve theirs for up
to a day. A signed link's cached browser copy likewise dies only
at its max-age, at most `DOWNLOAD_TTL_SECONDS` (§12.5).

Behind those headers, a small (≤10 MiB) signed or bearer GET also
uses the Workers Cache API as a private byte cache, per colo, for
one day. Authorization and the download plan run first — a deleted
or invisible file 404s before the cache is consulted, so an orphan
entry is never served — and the key is file ID + ETag, never the
request URL or token, so both doors share one entry. The stored
response carries internal headers only (no filename or disposition;
a `public` max-age the Cache API will store, never sent as-is):
hits and misses answer with the requesting door's headers, so
disposition, sandbox CSP, and the signed private max-age are
unchanged. A miss buffers the verified chunk stream (bounded by
the cap) before the first byte; a hit skips Telegram's `getFile` +
download entirely. Range and HEAD bypass; a published alias keeps
its own public entry above. The bundled pages' Open/Download skip
the mint hop the same way: up to 50 MiB they fetch
`/api/files/{id}/content` with the bearer token and open a Blob
URL (inline types in a tab, the rest as a named download); larger
files, a failed fetch, and scriptable Open — a Blob URL inherits
the page origin and carries no sandbox CSP — use the signed link.

### 9.3 Memory and concurrency

Per request: one chunk uploading, up to two downloading, plus
Telegram client copies. Budgets (constants, not config): request
bodies (§11.2), part size (signed capability), 32 live upload
sessions per owner (one conditional INSERT, so concurrent creates
cannot race past it; system exempt, expired don't count), 4096
chunks per file, cron counted at 50 D1 queries / 50 external
subrequests, 25 seconds to *start* work, ~10 cleanup items a run
(§10.2). No distributed concurrency control or global backpressure,
by decision: [DESIGN.md](./DESIGN.md#5-bounded-concurrency-and-buffering--client-scheduled-no-global-backpressure) §5, [§13](./DESIGN.md#13-alternatives-and-trade-offs).

Downloads carry no server budget. A chunk is 2 fetches (`getFile` +
bytes) inside one invocation, so the free plan's 50 external
subrequests cap a full GET at ~25 chunks (~400 MiB at default
chunks), fewer with retries or failover. Nothing refuses it up
front: the stream is cut mid-file when the platform stops the
fetches. Range requests of ≤~25 chunks each are the workaround;
the server does not split a GET and the bundled pages send a plain
one. The exception is a file of 10 MiB or less on an edge-cache
hit — published alias (§12.5) or signed/bearer byte cache (§9.2):
no Telegram fetch at all, so no ceiling. Misses, larger files,
and Range follow the arithmetic above. 4096 chunks and 10 GiB are app caps, not free-plan reach.
Download D1 is O(bots) on the happy path (bot rows cached per
response); failover re-reads the pool per failing chunk (§9.4).
Counts are regression-tested (§18); CPU and Telegram rate limits
are unmeasured ([DESIGN.md](./DESIGN.md#12-capacity-arithmetic-assumptions-labelled-no-benchmarks) §12).

### 9.4 Download failover via forward-retrieval

**Diagram — alternate access path: sibling forward-retrieval, no replication**

<img src="docs/diagrams/failover.png" width="520" alt="Download failover: a chunk's own bot hard-fails, so a sibling bot in the same channel forwards the message, downloads through the fresh file ID, and best-effort deletes the copy">

*A rate-limited origin bot does not take this path. Pattern:
[DESIGN.md](./DESIGN.md#7-alternate-access-paths-sibling-failover-not-replication) §7.*

`file_id`s are per-bot. When a chunk's own bot hard-fails (or
transient retries run out), each eligible sibling in turn forwards
the message inside the channel, downloads via the fresh `file_id`,
and best-effort deletes the copy (without delete permission it
stays). Any sibling failure, rate limiting included, moves to the
next sibling; the own bot being rate-limited does **not** fail over.
Either way a chunk failure is a stream error, not a 502 — headers
are already out (§9.1); only an incomplete chunk map, caught
before streaming, is 502. Provenance is unchanged, so failover repeats on every
download while the own bot is down.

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
invisible to list/download at the origin; deleting again is 409.
One exception: cached copies of a published custom alias may keep
serving for up to a day — deletion purges only the local colo
(§9.2, §12.5).

### 10.2 Cleanup worker

**Diagram — asynchronous garbage collection: leases, retries, still-referenced chunks spared**

<img src="docs/diagrams/cleanup-state.png" width="520" alt="Cleanup states: a deletion job and its items move through queued, running, retry, and terminal states, with shared chunks spared while still referenced">

*Exact status meanings are below.*

Cron lists up to `CLEANUP_BATCH_SIZE` due jobs — a due-list
`LIMIT`, not jobs claimed — under one counted per-invocation
budget: at most 50 D1 queries (one `batch()` is one) and 50
external subrequests, the free plan's smaller published numbers
(DESIGN §12); the rest stays pending. Work is reserved at worst
case before it starts (job start 2 D1 queries; an item always 5,
though a cached bot spends 3, plus 4 Telegram attempts;
finalization 5; the cron tail — expired list, retention, prune,
error flush — 5), so no step discovers the limit by hitting it,
and expired-session reclaim spends only what cleanup left. The
budget stops well before the default 25 jobs, so raising
`CLEANUP_BATCH_SIZE` does not speed the drain: ~10 items a run, so
640 unique chunks take hours. A budget-stopped job derives
`retry_wait` but is not a failed attempt: it stays due for the
next cron run with its attempt count untouched. Only a real item
failure backs the job off (bounded, 5-minute cap), and never
sooner than the earliest waiting item when no pending item could
run sooner — Telegram's `retry_after` lives on the item.
The budget counts queries, not rows — retention alone can write
~1,100 rows a run (500 redemptions + 500 expired generated/guest
aliases + 100 error rows; published names never expire into it),
and one reclaim batch carries a cleanup item per staging part.
A 25-second deadline gates only *starting* a job or item; a started
item (30-second timeouts, retries, `retry_after` waits) can outlive
the run and its 60-second lease. Leases are one conditional UPDATE
per claim. A `running` job whose lease expired is due again — a crashed run is
reclaimed, finished items are not redone, item backoff is
respected. Items retry with bounded backoff up to 10 attempts;
outcomes `deleted` / `unavailable` / `retry_wait` / `failed`, jobs
derive `completed` / `partial` / `retry_wait` / `failed`.
Unfinished items outrank failed ones in the job status, and each
run first requeues any `failed` job still holding pending items, so
one exhausted item cannot strand the rest.

Before touching Telegram, an item claims retirement of its physical
chunk. Item `deleted` with `last_error_code: "still_referenced"`
means **nothing was deleted** — another file or live upload still
uses that shared chunk, and the last reference to go queues the job
that really removes it. Plain `deleted` also covers "already
retired" and "message already gone". `unavailable` means no usable
channel/credential or a hard Telegram refusal (e.g. no delete
permission) — the message may still be in the channel. A
`completed`/`partial` job moves its file to `deleted`; a `completed`
upload job drops the session's staging rows; `failed` does neither.
`GET /api/cleanup-jobs/{id}` (`files:read`) reports job and per-item
status, including Telegram message IDs.

### 10.3 Orphans (accepted)

An ambiguous `sendDocument` (accepted, response lost; a retry may
send again) leaves an unrecorded message that is never reconciled:
no channel scan exists, and the Bot API cannot list channel
history. Orphans stay until a human cleans the channel.
Known-but-unrecorded messages do get cleanup jobs (§8.3).
Won't-fix: [DESIGN.md](./DESIGN.md#8-conditional-sql-and-compensating-actions-saga-like-no-cross-system-transaction) §8.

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

`src/http/route-table.ts` is the source of truth; `router.ts`
dispatches from it and the API docs generate from it (§11.4).
Success is 200 unless shown. "Admin" = all 12 scopes.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/`, `/dashboard` | public HTML | Token checked by the page via `/api/me` |
| GET | `/request` | public HTML | Guest upload page (§12.4); strict CSP, no-store |
| GET | `/admin` | public | 302 → `/dashboard` |
| GET | `/healthz` | public | `{"ok":true}`; still needs valid config |
| OPTIONS | `/api/*`, `/transfer/*`, `/healthz`, `/mcp` | public | 204 CORS preflight; 404 elsewhere |
| GET | `/docs`, `/docs.md`, `/openapi.json`, `/llms.txt` | public | §11.4; 404 when `ENABLE_API_DOCS=false` |
| GET | `/swagger` | public | 302 → `/docs` |
| POST | `/mcp` | bearer | §15; other methods 405 |
| PUT | `/transfer/uploads/{id}/{part}` | signed | §8.3 |
| GET, HEAD | `/transfer/downloads/{id}` | signed | `?download=1`; 200/206/416 |
| POST | `/api/uploads` | `uploads:create` | 201, also for idempotent replays |
| GET | `/api/uploads/{id}` | `uploads:read` | §8.5 |
| POST | `/api/uploads/{id}/preflight` | `uploads:create` | Own-owner chunk adoption by digest (§8.7) |
| POST | `/api/uploads/{id}/complete` | `uploads:complete` | Idempotent |
| DELETE | `/api/uploads/{id}` | `uploads:cancel` | `{status:"cancelled"}` even if already completed |
| POST | `/api/upload-invitations` | `uploads:create` + `uploads:complete` | 201; one guest link for the caller's owner (§12.4) |
| POST | `/api/guest/redeem` | invitation in body | 201; claim or recover the one session |
| GET, DELETE | `/api/guest/uploads/{id}` | `X-Guest-Capability` | That session only |
| POST | `/api/guest/uploads/{id}/complete` | `X-Guest-Capability` | Publish; no file ID returned |
| POST | `/api/files?filename=` | `uploads:create` + `uploads:complete` | 201; raw bytes, one chunk at most, content-bound `Idempotency-Key` (§8.8) |
| GET | `/api/files` | `files:read` | Active, caller's owner only (admin included); `limit` 1–100 (50), `cursor` |
| GET | `/api/files/{id}` | `files:read` | Active only |
| GET, HEAD | `/api/files/{id}/content` | `files:download` | §9 |
| POST | `/api/files/{id}/download-url` | `files:download` | Signed URL + `expires_at` |
| POST | `/api/files/{id}/share-alias` | `files:download` | 201; generated short link, or `{alias, public:true}` chosen name = published, `expires_at: null` (§12.5) |
| POST | `/api/upload-invitations/alias` | `uploads:create` + `uploads:complete` | 201; short guest link, generated only |
| POST | `/api/aliases/revoke` | owner + type scope | `{alias}` in body; other owners 404; no list endpoint |
| GET, HEAD | `/s/{alias}` | the name | Custom: bytes directly, public cache (§9.2). Generated: 302 into the signed path. One generic 404 otherwise |
| GET | `/u/{alias}` | the name | 302 to `/request#<capability>`; one generic 404 otherwise |
| DELETE | `/api/files/{id}` | `files:delete` | 202 |
| GET | `/api/admin/files`, `/api/files/{id}/metadata` | admin | §10.4 |
| GET | `/api/cleanup-jobs/{id}` | `files:read` | §10.2 |
| GET | `/api/stats` | `stats:read` | Instance-wide active files/bytes, bots, queued/retry jobs |
| GET | `/api/me` | any token | `{id, name, scopes, owner_id, owner_name}` |
| GET, POST | `/api/tokens` | admin | POST 201, plaintext once (§12.1) |
| DELETE | `/api/tokens/{id}` | admin | Revoke |
| GET | `/api/telegram-errors` | admin | §17; recent Bot API failures, root-only |
| GET | `/api/channels`, `/api/channels/{id}` | `channels:read` | Safe metadata, incl. `chat_id` |
| POST | `/api/channels` | `channels:write` | 201; `{chat_id, bot_token, name?, priority?, enabled?}` |
| GET | `/api/channels/{id}/health` | `channels:read` | §5.3; 200 even when unreachable |
| PATCH | `/api/channels/{id}` | `channels:write` | `{name?, chat_id?, priority?, enabled?}` |
| DELETE | `/api/channels/{id}` | `channels:delete` | Disable only |
| POST | `/api/channels/{id}/credentials` | `credentials:write` | 201; `{bot_token}` |
| POST | `/api/channels/{id}/credentials/{cred}/retire` | `credentials:write` | §4.3 |

### 11.2 Response and error conventions

Errors: `{"error": {"code", "message", "request_id"}}`, where
`request_id` is a per-request UUID (also the log line's key, §17).
When Telegram named a `retry_after`, the envelope also carries
`retry_after_seconds` and the response a matching `Retry-After`
header — on the 429 mapping and on a part PUT's 502 alike.
Internal and upstream bodies are never echoed; Telegram failures
that propagate map by kind to fixed messages (400
`invalid_resource`, 401, 403, 429 `rate_limited`, 502
`upstream_error`), while upload paths report their own failures as
502. Downloads mostly cannot: headers precede the chunks, so a
chunk failure errors the stream (§9.1) and only a pre-stream
incomplete chunk map is 502. The 416 body carries the same
`request_id` as every other envelope (§9.2). In use: 400, 401 (`unauthorized`,
`invalid_capability`), 403, 404, 409 (state conflicts, named codes
above), 413, 416, 422, 429, 500, 502, and 503 in exactly one place:
five generated alias names colliding in a row (§12.5).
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
Alias minting returns the name, its URL, and `expires_at` — the
capability's expiry for generated/guest names, `null` for a
published custom name, which has none (§12.5).

### 11.4 Served docs: generated paths, hand-written contracts

The Worker documents itself, public and unauthenticated by default:
`/openapi.json` (OpenAPI 3.1), `/llms.txt` (agent guide: flow,
gotchas, MCP tools read from the tool metadata), `/docs` and
`/docs.md` (the same spec object rendered; self-contained HTML, no
JavaScript, no console, no token field), `/swagger` → `/docs`.
`ENABLE_API_DOCS=false` (or `0`) makes all five a plain 404 and
drops the `Link: service-desc/service-doc` headers root, `/healthz`,
and the docs otherwise carry. No-store, no D1 rows (§17),
strict CSP on the HTML. Nothing instance-specific is in them:
defaults are labelled defaults, examples synthetic, and a broken
config still 500s them like every route.

Hybrid generation, because the router is a table and handlers are
not schemas: paths and methods come from `route-table.ts` (the
pattern table plus exact-path public routes), contracts are
hand-written operation metadata in `src/http/docs/` keyed by
`METHOD /path`, scopes in `x-required-scopes` (AND list; all 12 is
root; alias revoke, whose scope follows the link type, carries
`x-required-scopes-any-of`). The builder throws on a dispatched
route with no metadata and no stated exclusion, and on metadata for
a route that no longer exists — the pages and the CORS preflight are
the only exclusions, named with reasons. MCP contributes its POST;
other methods are its 405, stated in the operation.

CI also runs the served document through `@readme/openapi-parser`
(dev only): the official OpenAPI 3.1 schema plus the semantic rules
a schema cannot state (duplicate `operationId`s or parameters,
undeclared path parameters, unresolved `$ref`s). It does not check
JSON Schema keyword values inside schemas, so the custom shape,
drift, and scope tests stay.

What generation cannot prove, tests probe (§18): every bearer
operation with exactly its documented scopes (never 403) and with
each documented scope missing (always 403), representative mock
responses against the documented schemas (extra fields fail), and a
fresh-agent flow that reads the docs and runs upload → resume →
complete → download → share → preflight. The published curl
quickstart is executed, not paraphrased: CI extracts the bash block
from the rendered `/llms.txt` and runs it with real bash/curl/jq
against the router over mocks — twice (a constant idempotency key
would fail the second run), interrupted mid-parts and resumed with
the same key (the server must see exactly the missing PUTs), plus
spent-key and bad-token runs that must exit nonzero. The
single-request curl (§8.8) is extracted and executed the same way,
including its same-key replay and one-request trace. Limits, stated plainly:
scope probes use dummy IDs, so a scope checked only after a row is
found needs a hand probe (alias revoke has one); schema checks cover
representative responses, not every route; descriptions are prose
and can still go stale where no test reads them.

## 12. Authentication and authorization

Scopes say what a token may do; its **owner** says whose files.
Every token belongs to exactly one owner; sessions and files carry
their creator token's owner. A NULL owner is a system or legacy row (§7; pre-`0012` archives,
§17.2). Owner names are unique case-insensitively; owners
are never deleted; no quota or transfer, and sharing is a
short-lived capability link or a published custom alias
(§12.3–§12.5).

**The owner is the isolation boundary; a token is not.** A new token
under an existing owner reaches that owner's files, per its scopes,
and omitting the owner at creation means the caller's own owner
(§12.1) — so an app handed a fresh token under the operator's owner
can read the operator's files. Separate apps and people get
separate owners; `GET /api/me` verifies which owner a token got.
`owner_default` ("Default") is seeded by migration 0006 on every
install: pre-ownership files, sessions, and tokens were assigned
to it (system rows excepted), and bootstrap inserts default
to it, so it normally holds the operator's personal files. There
is no transfer API: moving a file between owners is a re-upload
under the target owner — new file ID, references updated by the
caller, old signed links live until the old copy is deleted or they
expire, and published aliases point at the old copy until revoked
or it is deleted (cached copies up to a day longer). Preflight is same-owner, so bytes retransmit; global
server-side dedup (§8.7) means identical chunks are not stored
again. The app pattern (public/private owners, read, writer,
invitation, ops tokens) lives in `GET /docs#ownership-pattern`.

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
  (§12.3): minting is checked, using is not.
- **Still instance-wide:** dedup (§8.7, with its chunk-existence
  leak), `stats:read` aggregate counts (Telegram errors are
  root-only, §17), and the bot
  pool — `channels:*`/`credentials:write` are not per-owner.
  Idempotency keys are per-owner (§8.1).

### 12.1 API tokens

Random `tcs_…` bearer tokens, SHA-256 hash plus the last four
characters stored (`token_suffix`, so the admin list can tell tokens
apart; rows predating it backfill on next use), plaintext shown
once, optional expiry, `last_used_at` updated at most every five
minutes (a read must not become a D1 write). Revoked or
expired tokens fail 401. Token management requires all 12 scopes —
there is no `tokens:write`, so a limited token cannot escalate.
Presets (wire names): `admin` (all 12), `files` (uploads + files
read/download/delete), `upload_download` (uploads + files
read/download), `read_only` (`files:read`, `files:download`) — or
explicit `scopes`. Generated tokens are 256-bit random. A chosen `value` stays
allowed, floored: 12 characters (16 for a full-scope token), at
most 256 printable ASCII, no spaces or quotes, not a common
password or one repeated character. Existing tokens are untouched.
Guidance: [SECURITY.md](./SECURITY.md#token-guidance). A value must
never have been used: **a revoked token's value cannot be reused**
(409 `token_exists`, the hash row remains). You cannot revoke your
own token (409 `current_token`) or the last live admin (409
`last_admin`).

Creating a token takes `owner_id` (existing owner) or `owner_name`
(creates one, reusing a case-insensitive match); neither means the
caller's own owner, and both together must agree. `GET /api/tokens`
also returns the owner list. The bootstrap insert in
[docs/SETUP.md](docs/SETUP.md#3-first-api-token) needs no
`owner_id` — the column defaults to `owner_default`.

`files:read` alone sees metadata, never bytes: content and signed
links both need `files:download` (§11.1). Every preset that
downloads carries it. Scopes are not split finer: `files:download`
also mints signed URLs and share aliases, publishing included
(§12.5), and
`uploads:create` + `uploads:complete` — the pair that mints guest
invitations (§12.4) — also creates and completes direct uploads.
There is no read-without-minting or invitation-only scope.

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
file), scope, methods, expiry, and for uploads max part size. The
scope is domain separation, not just a claim: the MAC covers
`tcs/capability/v1/<scope>` before the payload, so one capability
type can never verify as another. Part and download links minted
before that (MAC over the payload alone) still verify, for those two
scopes only. No
key ID, no rotation tooling, no revocation: a capability is valid
until it expires or `SIGNING_SECRET` changes (which invalidates all
of them, generated/guest names included — those rows carry their
minting generation for exactly this; published custom aliases have
no capability underneath and survive, §12.5). Download links are
not re-checked against scopes, only that the file is still active.
Revocation in full: short TTLs, delete the file / cancel the
session, or rotate the secret
([DESIGN.md](./DESIGN.md#10-capability-based-authorization-signed-urls-no-revocation-list) §10; playbook in
[docs/SETUP.md](docs/SETUP.md#if-something-leaks)). A session's
part-write capability is minted only for a caller with
`uploads:create` (or system work): a read-only status check returns
`upload_url: null`, because the capability *is* a write credential.

The pages keep the pasted token in `localStorage` — decided against
cookie sessions ([DESIGN.md](./DESIGN.md#13-alternatives-and-trade-offs) §13); the §9 sandbox CSP stops
stored content reaching it. Optional extra gate: Cloudflare Access
in front of `/dashboard`
([docs/SETUP.md](docs/SETUP.md#optional-cloudflare-access)).

### 12.4 Capability-based sharing: guest upload invitations, atomic redemption

Sharing a file is §12.3 unchanged — the pages put the signed download
URL in one dialog with copy, a locally generated QR code (uqr in the
page; no QR service sees a bearer link), and native share where the
browser has it. Requesting a file adds an authorization path, not a
storage path: the guest ends up in the same multipart engine, with
the same budgets, striping, dedup, and cleanup.

**Invitation.** `POST /api/upload-invitations` requires
`uploads:create` *and* `uploads:complete` and mints an
`upload:invite` capability: random ID, the caller's owner (there is
no owner parameter, so root mints for its own owner like everyone),
one file up to 1 GiB clamped to `MAX_FILE_SIZE`, 15 minutes to
redeem. The link is `/request#<capability>` — a fragment, never sent
to the server, so it stays out of request logs until the guest page
POSTs it in a body. Placement is the server's normal striping at
redemption; neither side pins a bot through a link.

**Atomic redemption, as a reservation protocol.** The claim and the
session cannot be one transaction — the session insert is conditional
on the owner's live-session cap and its routing snapshot is computed
between the two — so the invariants are held in order. (1) Claim:
one `upload_invitations` row keyed by invitation ID, storing a
predetermined session ID, SHA-256 of a 32-byte secret the guest's
browser generated, and the file fingerprint (sanitized filename,
MIME type, size). Concurrent redemptions insert one row and read the
winner's back. (2) Create that exact session through the normal
atomic batch (§8.1). A crash after the claim, a lost response, or a
429 from the owner's session cap all leave the same reservation; the
same guest retrying the same file finds the session or finishes
creating it. A consumed invitation with no recoverable session
cannot occur. (3) Replay is bound to the guest secret plus the
fingerprint: the invitation ID alone recovers nothing, a second
browser holding the link gets 409 without learning the session ID,
and a different file under one link is 409, never a silent swap.
Size is refused before the claim (413 consumes nothing) and part
sizes stay the session's own.

**Guest session credential.** Redemption returns an `upload:guest`
capability in a header thereafter (`X-Guest-Capability`): status,
complete, cancel, that one session, expiring with the session.
Parts use the ordinary signed part URL. There is no guest list, read,
download, delete, or admin route, and the guest view carries no bot
names, owner, or file ID. Invitation expiry stops new redemptions
only — a redeemed guest recovers under the reservation's retention
(session expiry plus a day; cron drops at most 500 expired rows a
run, oldest first, never one whose session is live), and the session follows the normal TTL.

**Guarantees and limits.** At most one session per invitation, into
the issuing owner, under every existing budget; no capability or
guest secret in a log line (routes are templates, bodies and
headers are never recorded, §17) or third-party resources. A link is a bearer
secret: whoever redeems it first, in whatever browser, is the guest —
forwarding risk is the sender's, bounded by 15 minutes and one file.
Stateless links are not individually revocable (§12.3): let it
expire, cancel the session once redeemed, or rotate the secret.
Concurrency is D1's: primary keys and conditional inserts decide
races; there is no global rate limit on redemption attempts beyond
the signature check and the owner's session cap. The guest page is
framework-free (~13 KB), strict CSP, `no-store`, `no-referrer`; it
strips the fragment from the address bar, keeps the invitation in
`sessionStorage` and the guest secret in `localStorage` (pruned
after the recovery window; blocked storage is refused before the
link is consumed, since an unrecoverable secret would spend it).

**Recovery after the link is gone.** Invitation expiry and a short
link's 404 (§12.5) must not strand a live session, and a closed tab
takes `sessionStorage` with it. So on redemption — only then — the
page keeps the invitation in `localStorage` beside the guest secret,
until the session expires, cleared on completion. At that point the
capability alone admits nobody (replay is bound to the secret and
the fingerprint), so storing it grants no new power, and an
unredeemed invitation is never stored durably. Reopening bare
`/request` in that browser offers its unfinished uploads and resumes
the same session, verified against the accepted parts first (§8.5):
no new redemption, no expiry extended, another browser still gets
409, and revoking the name still does not cancel a redeemed session.
Cleared site data or a different browser is a new link from the
sender; nothing server-side can tell that guest apart from a
stranger, by design.

### 12.5 Memorable URLs: capability aliasing, and publication

One name space, two modes. `/s/sleepy-blue-panda-k7m9-x2p8`
downloads, `/u/quiet-green-otter-m2p8-k7m9` requests a file; the
dialogs offer a name on explicit request only (opening a dialog
mints nothing), reusing copy, QR, and native share. The signed
link stays the default and the sensitive-transfer choice.

| | Generated download / guest | Custom (chosen) download |
|---|---|---|
| Serves | `302` into the signed path, or `/request#<capability>` | The bytes directly at `/s/{alias}` |
| Expiry | The capability's — `DOWNLOAD_TTL_SECONDS`, or 15 minutes | None until revoked or deleted; minting returns `expires_at: null` |
| Cache | Redirect `no-store` | `public, max-age=86400`; edge-cached ≤10 MiB (§9.2) |
| `SIGNING_SECRET` rotation | Dies with every capability | Survives |
| Limits, per owner | 50 live, 200 creations/day, combined | 10,000 live, 1,000 creations/day, separate pool |

**Generated and guest names alias a capability.** Not a second
transfer engine and not a capability at rest: a download row holds
the file, its owner at mint, and a fixed expiry — the same
`DOWNLOAD_TTL_SECONDS` the signed link would have had; a guest row
holds the invitation claims from the one minting rule (ID, owner,
allowance, 15 minutes). Resolution validates the row and re-signs
exactly those claims: deterministic HMAC means every resolution is
the identical signed URL or invitation, expiry never renewed,
guest identity and the §12.4 redemption protocol untouched. Both
redirects are `302`, `no-store`, `no-referrer`; resolution reads
one primary-key row (plus the file row for a download) and writes
no alias state or any other row (§17).

**Bound to a key generation — generated/guest only.** Claims at
rest have one failure a signed link does not: rotate
`SIGNING_SECRET` and a naive resolver re-signs old claims under
the new key, so rotation would revoke every signed link and no
generated name. Each such row therefore stores its minting
generation — a domain-separated HMAC of a fixed label under the
secret, never the secret, signing nothing — and resolution
requires it to match the live secret's. Old names get the generic
404, pre-`0009` NULL rows likewise, and the value is cleared with
the target on revocation and expiry. A database reader can test
guesses at a weak hand-chosen secret against it offline; generated
secrets are out of reach of that (SECURITY.md).

**Custom names publish.** `{alias, public:true}` only, with the
dialog's plain opt-in; the server refuses a chosen name without
it and refuses guest chosen names at every layer — a guessable
upload link is an open door. A published name has no capability
underneath and no expiry: `GET|HEAD /s/{alias}` serves the file
through §9 directly — same disposition, `ETag`/`If-None-Match`
304, scriptable types still `Content-Security-Policy: sandbox`
with `nosniff` — with `Cache-Control: public, max-age=86400` and
the Workers Cache API holding the response at the edge up to
10 MiB. Over the cap it is `public, max-age=0, must-revalidate`
(revalidation, not staleness); a Range answer is `206`,
`no-store`, never cached. On an edge miss the Telegram
`file_path` is cached 30 minutes in-isolate, and a stale path is
re-resolved and retried once. This is the cover-image pattern:
mint one custom alias per cover, point a stable `<img src>` at
`/s/{alias}`, and edge hits serve without a Telegram fetch or
another server minting a signed link per view. Publication
survives `SIGNING_SECRET` rotation by design — there is nothing
signed to break — so revoking by name is the off switch, and
there is no list endpoint to find a forgotten name with.

**Names are opaque.** The resolver applies a shape gate (3–64
lowercase letters, digits, single hyphens; reserved names refused
at mint) and looks the string up. It never parses words, groups,
or suffixes, and no row records which generator made it, so
replacing the naming scheme needs no migration and strands no
minted name — tested by minting under one scheme, switching
generators wholesale, and resolving both. A future scheme must
still fit the URL shape; that gate is the one naming constraint
resolution knows. Names are globally unique across both modes and
types, decided by one atomic conditional insert: generated
collisions retry a fresh draw (5 attempts), custom conflicts are
409 saying only "taken". Names resolve case-insensitively; no
entropy was ever in the case.

**Generated entropy, actual.** Adjective-color-animal from
unique-names-generator 4.7.1 (pinned, server-side, tree-shaken;
only its lists, never its seedable generator), filtered to lowercase
ASCII single tokens and deduplicated: 1,202 × 52 × 355 = 24.40 bits.
The suffix is 8 characters from 31 (no `0/o`, `1/i/l`), grouped
4-4: 39.63 bits. **Total 64.04 bits**, WebCrypto rejection sampling,
no modulo bias; the suite pins the sizes and the 64-bit floor. This
is a maintainer-approved lower-entropy convenience mode, chosen over
a 96-bit name nobody types: signed links stay the default and the
sensitive-transfer choice, there is no global rate limiter, and the
risk is across every live generated name at once — for `N` live
names and `G` guesses, about `GN/2^64.04` while that is small.
[SECURITY.md](./SECURITY.md) works the numbers. Words are for the
human, the suffix is the security, and the expiry is the bound.
Custom names carry no entropy claim at all: guessable is the point.

**No recycling, bounded.** Rows are never deleted. Revocation and
expiry clear the target (and, for generated/guest, the key
generation) and leave a tombstone (alias, type, owner, state), so
an old URL can never reach unrelated content; cron clears expired
generated/guest targets 500 a run, oldest first, as hygiene —
resolution checks expiry itself, and a custom name never expires
to be cleared. Permanence is bounded at creation, in the insert,
per owner in two separate pools: generated/guest 50 live and 200
creations per rolling day (~73k small rows a year at the cap),
custom 10,000 live and 1,000 creations per rolling day (~365k a
year); past either, 429. Neither pool spends the other.

**Fail closed, no oracle.** At the origin, missing, malformed,
expired, revoked, wrong type, another key generation
(generated/guest), and deleted or re-owned target are one generic
404. The one exception is a cached published copy, which answers
without asking the origin until its day runs out (below).
Guessing names costs the database nothing: resolution writes no
rows, and a log line records only the route template
(`GET /s/:alias`; mint/revoke carry the name in bodies, invocation
logs are off, §17). The alias does ride in a request path, so other
platform products the operator enables can hold it: that is the
feature's price, stated in SECURITY.md.

**Revocation, and its two tails.** The minter's owner, the file's
owner, or root, with the type's scope (`files:download` /
`uploads:create`); everyone else 404. Revoking a generated or
guest name stops future resolution; a signed URL already issued
and a guest session already redeemed run to their own short
expiry — revoking a name is not a capability revocation list
(§12.3). Revoking a custom name has no signed-URL tail, because
none was ever issued; its tail is cache: revoke or delete purges
only the local colo's edge copy, and other colos, browsers, and
shared caches may serve theirs for up to a day. No link
dashboard, no list endpoint, no MCP tool: the dialog that minted
a generated name revokes it, and a published name is revoked by
name — keep your own record of the names you publish.

## 13. Credential encryption and key management

AES-256-GCM, 32-byte `MASTER_ENCRYPTION_KEY`, fresh 12-byte nonce
per encryption, AAD `credential_id|bot_identity_id|version`.

### 13.1 What does not exist

Key version is hardcoded `"1"`: no master-key rotation or
re-encryption tool, and no signing-secret rotation beyond "change
it and break outstanding links" — signed and generated/guest
alike; published custom aliases survive and stop only when revoked
by name or their file is deleted (§12.5) (why manual: [DESIGN.md](./DESIGN.md#13-alternatives-and-trade-offs)
§13). Losing the master key loses every stored bot token;
recovery is re-entering bot tokens by hand. Back
the key up offline; D1 backup/restore is documented in
[docs/SETUP.md](docs/SETUP.md#backups), not rehearsed (§18.4).

File chunks are **not encrypted**, and optional chunk encryption
was evaluated and not built ([DESIGN.md](./DESIGN.md#13-alternatives-and-trade-offs) §13). Protection
today: a private channel (public ones refused on create and chat
change, §4.2), opaque random document names revealing neither
filename nor part grouping — unless the operator opts single-part
user files into their real names and types (§8.9) — and bots as the
only channel admins.
Anyone who can read the channel, or holds a bot token, can read
chunk bytes. Every bot can read every owner's chunks
(forward-retrieval depends on it) and dedup is global, so owners
are isolated by this API, not by Telegram
([SECURITY.md](./SECURITY.md#trust-boundaries)).

## 14. Telegram client and retry policy

One client per bot token, 30-second request timeout; own-bot
clients are cached per download response and cleanup clients per
cron run, other operations build their own.
Error kinds by code: 429/`retry_after` → `rate_limited`, 401
authentication, 403 permission, 400/404 invalid resource, 5xx and
network failures transient, rest permanent. Bot API calls retry
transient and rate-limited failures up to 3 times (fixed, not
config) with exponential backoff + jitter. `retry_after` is never
retried inside: a wait of 60 seconds or less is slept in full, but
only if a client retry remains; a longer one surfaces at once as
`rate_limited`, and a 429 with no `retry_after` just takes the
exponential backoff. Cleanup reschedules no sooner than Telegram
asked. A `Retry-After` header (and `retry_after_seconds` in the
error body) appears wherever Telegram named one: the unmapped 429
and a part PUT's 502 remap (§5.2) alike. The file-byte fetch is
not retried in the client, and every non-OK byte fetch is
`transient`, whatever the
status; services retry transient failures up to `MAX_PART_RETRIES`
(§5.2, §9.4). Hard failures are never retried by the client.

`MAX_CONCURRENT_TELEGRAM_OPERATIONS` sizes a semaphore inside one
client instance; even cached, a client lives one response or run,
so it is not per-bot or global concurrency control ([DESIGN.md](./DESIGN.md#5-bounded-concurrency-and-buffering--client-scheduled-no-global-backpressure) §5).
`deleteMessage` treats exactly one answer as already absent: a 400
whose description is exactly "message to delete not found" after
trim, lowercase, and stripping a `Bad Request:` prefix. Every other
400/404 — "message can't be deleted", "chat not found", rights —
throws, cleanup reports `unavailable`, and the failure earns a §17
row, because a message may still exist. Telegram publishes no
description catalogue, so the string is observed behaviour: if it
is reworded, cleanup fails safe rather than retiring live chunks.

## 15. MCP contract

Stateless Streamable HTTP, JSON responses, no session, fresh
server per request. `POST /mcp` only: every other method is 405,
except the CORS `OPTIONS` preflight (204). Every POST, `initialize`
included, needs a valid bearer token (401 JSON-RPC error otherwise).
Bodies over 64 KiB are 413. `tools/list` is filtered to the token's
scopes; handlers enforce scope again. Tool failures return MCP
`isError` results with a stable `{code, message}`, not HTTP errors.
Transport headers are the SDK's, enforced as documented in the
OpenAPI operation: `Content-Type: application/json` (415 otherwise)
and an `Accept` listing both `application/json` and
`text/event-stream` (406 otherwise, `*/*` included), although a
request always answers JSON. `MCP-Protocol-Version` is optional, an
unsupported value 400; notifications answer 202, empty.

MCP is a subset of REST, not parity: **no token management,
Telegram errors, admin files/metadata, channel health, `/api/me`, or
authenticated content download.** Bytes never move through MCP.

### 15.1 Tool inventory

17 tools, scopes mirroring REST:

- Files/transfers: `create_upload`, `get_upload_status`, `preflight_upload`,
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
Verification limits: §18.4.

## 16. Configuration contract

Bindings/secrets: `DB` (D1), `MASTER_ENCRYPTION_KEY` (base64,
exactly 32 bytes), `SIGNING_SECRET` (at least 32 characters; setup
generates 48 random bytes — a shorter one was typed by hand, and
upgrading with one means rotating it first, which breaks
outstanding signed links and generated/guest names, not published
custom aliases).
Missing or invalid → 500 on every route. Local dev reads them from
`.dev.vars` (see `.env.example`); production from
`wrangler secret put`.

| Var | Default | Cap | Meaning |
|---|---|---|---|
| `CHUNK_SIZE` | 16777216 | 20971520 (20 MiB) | Bytes per chunk, new uploads only; must be ≤ `MAX_FILE_SIZE` |
| `MAX_FILE_SIZE` | 10737418240 | — | 10 GiB; larger uploads 413 |
| `UPLOAD_TTL_SECONDS` | 3600 | 86400 | Fixed session lifetime |
| `DOWNLOAD_TTL_SECONDS` | 900 | 86400 | Signed-link and generated download-alias lifetime; published custom aliases have no expiry |
| `MAX_CONCURRENT_TELEGRAM_OPERATIONS` | 2 | 32 | Per-client-instance semaphore (§14) |
| `MAX_PART_RETRIES` | 3 | 10 | Service-layer transient retries per part/chunk |
| `CLEANUP_BATCH_SIZE` | 25 | 100 | Due cleanup jobs **listed** per cron run; the counted budget stops well before 25, so raising it does not speed the drain (§10.2) |
| `ENABLE_API_DOCS` | on | — | `false`/`0` hides `/docs`, `/docs.md`, `/openapi.json`, `/llms.txt`, `/swagger` (§11.4) |
| `TELEGRAM_PRESERVE_FILENAMES` | off | — | `true`/`1` sends new single-part user documents under their logical name and MIME type (§8.9) |

The numeric vars must be positive integers and both boolean vars
one of `true`/`false`/`1`/`0`; anything else is a config error
(500 everywhere) — a typo must not silently publish or hide docs,
or expose filenames. Cron `*/5 * * * *` runs cleanup, then expired-
upload reclaim, redemption and alias retention, then the Telegram
error prune (§17), in that order — a failure stops the later steps
that run, except the Telegram-error flush, which runs in `finally`
either way; the prune itself never throws.

## 17. Observability and operations

The platform is the request log; D1 keeps only what the platform
cannot see ([DESIGN.md](./DESIGN.md#11-observability-the-platform-logs-requests-d1-keeps-telegram-failures) §11).
Cloudflare already records requests, status, CPU, exceptions, D1
rows read/written, and cron runs. On top of that, each request and
cron run emits one structured `console.log` JSON line to Workers
Logs (7-day retention on the free tier, zero D1 cost), and a
Telegram call the client gave up on writes one `telegram_errors`
row (§17.2). Nothing else is stored, and there is no phone-home: Workers
Logs are the operator's own Cloudflare account.

Why not a table: D1's free tier allows 100,000 rows written/day,
counting indexes, and a per-request telemetry table competed with
file metadata for that budget to answer questions Cloudflare
already answers. It was deleted in migration `0012`, encrypted
archives and dashboard tab included. Telegram is the blind spot —
it holds the bytes and Cloudflare sees an outbound fetch — so its
failures stay durable and queryable.

### 17.1 The log line

One line per request that gets a context, one per cron run, plus
at most one persistence warning either way (§17.2). A request's is
emitted when the response
stream completes, disconnects, or errors, so a download's bytes and
Telegram calls are in its line: `request_id`, route template (e.g.
`GET /api/files/:id`, `POST /mcp tools/call create_upload`, or
`<method> unmatched`), status, outcome, duration, error code, auth
type, scope, owner and token IDs, response bytes, Telegram call and failure
counts. Cron logs one line per run: nonzero work counts only, and
`d1_queries` as counted before the error flush, so it may
undercount by 1. Config failure before a context exists logs no
line: HTTP returns a fixed 500 with no exception, cron throws a
generic one.

No tokens, filenames, query strings, bodies, headers, aliases,
signed URLs, chat IDs, Telegram file IDs/paths, or raw upstream
text — templates and internal IDs only. An MCP method is shape-gated
only (`[A-Za-z0-9_./-]`, ≤64 — a caller-invented string of that
shape can appear), a tool name kept only if real. Invocation logs are
disabled in the Worker config for the same reason: they carry
request URLs, and URLs here can hold a share alias (§12.5) or a
filename (§8.8). Other platform products the operator enables
(analytics, a proxy) are outside this boundary. Platform exception
records are the one surface the app does not author: every error
this code lets escape is generic by construction — unhandled request
errors become a fixed 500 envelope, a failed response stream and a
failed cron (bad config included) throws a fixed message, and stable codes
ride the log line — so no URL, alias, filename, SQL, or upstream
text is in an exception message. What Cloudflare attaches around an
exception (and anything a dependency logs on its own) is the
platform's, not verified here; keep Workers Logs access to trusted
operators, since owner and token IDs are correlatable.

What this gives up, plainly: request history past Workers Logs
retention, an in-app audit view, and per-query DB detail. Audit
questions within retention are a Workers Logs filter on scope,
owner, and route.

### 17.2 Telegram errors

`telegram_errors`: one row per Telegram call the client gave up
on — non-retryable, client retries exhausted, `retry_after` over
60 seconds, or a failed byte fetch (§14). Service retries and
failover come after, so a transfer that succeeds can still leave
rows. Fields: method, stable error kind, Telegram error code,
client attempts, `retry_after`, `channel_id` (the destination,
nullable — provisioning has none yet), final-attempt duration, and
the `request_id` joining it to the log line. Successes,
client-recovered retries, cancellations, and deleting an
already-gone message write nothing. At most 10 rows per request or
cron run, so an outage failing every chunk is one incident, not a
flood; the log
line carries the full failure count. Integer primary key, no
secondary index: the list orders by ID and the prune scans a table
that grows only on failure. Cron deletes rows past 30 days, at most
100 a run — one query, but every deleted row counts against the
daily D1 write cap.

Writes and reads are best-effort: a missing table (migration not
yet applied) or a capped D1 never fails a storage operation, a cron
run, or the dashboard — `GET /api/telegram-errors` answers
`{available: false, errors: []}` — for a missing table or any
other read failure, indistinguishably. Lost rows are not silent:
a failed flush emits one bounded structured warning
(`telegram_errors_persistence_failed`, reason `missing_table` or
`write_failed`, rows dropped) with no exception text or SQL, so a
pending migration and a D1 outage are distinguishable in Workers
Logs. Applying migrations is still a deploy step, not something the
Worker does for itself. The endpoint is root-only (`limit` 1–200, default 50, newest first);
`GET /api/stats` stays `stats:read` bare aggregates. The dashboard
shows the latest 20 under Settings → Bots.

Archive files a pre-`0012` install already stored in Telegram stay
where they are: ordinary NULL-owner files, visible in the admin
listing under `system`, deletable by root. Nothing reads them.

### 17.3 Still missing

No alerting, metrics export, health polling, or tested
backup/restore (§18.4); the runbook is docs/SETUP.md. `/healthz`
proves Worker and config load; it does not touch D1 or Telegram.

## 18. Testing and release gates

`npm run check` = Biome lint, typecheck, web-freshness (rebuilds
`web/`, so `npm --prefix web ci` first), Vitest. Node 24 in CI;
the fake D1 is `node:sqlite` running the real migrations, Telegram
is a deterministic mock.

### 18.1–18.3 What the suite covers

By file in `test/`: chunk math, range/ETag/`If-Range`, striping
and re-placement, signing and AES-GCM, tokens/presets, CORS,
router/pages, upload races (complete/cancel/expire, concurrent
parts), single-request upload (limits, streamed bound, content-bound
idempotency races and recovery, the published curl executed; §8.8),
filename preservation (flag off/on on both paths, guest, system,
multi-part, first-upload-wins, the real client's form; §8.9),
dedup reuse/retirement races, download failover and abort,
cleanup leases, ownership (isolation, root, system rows, 0006
backfill), admin files/metadata, guest links (concurrent/competing
redemption, recovery after refused creation, isolation, retention,
log leakage, QR decode, recovery from local state after
invitation expiry), memorable URLs (pinned entropy, rejection
sampling, fail-closed matrix, tombstones, separate limit pools,
log leakage, signing-secret rotation killing generated/guest and
sparing published custom names, pre-`0009` rows, naming-scheme
independence, published bytes/cache headers and 10 MiB edge cap,
Range `no-store`, HEAD/304, revoke-by-name cache tail),
observability (no per-request rows, failure-only
Telegram errors, missing-table degradation, log redaction; §17),
budgets (`d1-write-budget`: exact counted rows per operation, so a
new index or transition fails as a decision; `invocation-budget`:
a cron backlog plus tail under the published free 50 D1 queries /
50 external subrequests, download bot caching, `retry_after` never
retried inside; §9.3, §10.2), API docs (OpenAPI validator, route
parity, behavioural scope probes, representative schemas, MCP
transport headers, fresh-agent flow, the published curl quickstart
executed verbatim; §11.4), MCP
tools/scopes with the official client, a mock-Telegram end-to-end
flow. Security (`security-*.test.ts`): file-header matrix (sandbox
only for scriptable types; 200/206/HEAD, all file routes), negative
scope matrix over every REST route and MCP tool, 11-of-12-is-not-root,
capability misuse, credential floors, session/chunk/cron budgets,
stranded-job requeue, retained shared chunks, public-channel
refusal, write bounds. Setup (`setup-*.test.mjs`): wizard
against mocked Wrangler/Telegram/Cloudflare — credentials, marker
discovery, config merge/preservation, resume, smoke transfer; not a
fresh Cloudflare account.

The row model was validated statement by statement against local
workerd D1 `meta.rows_written`, not a live account; budget tests
are counted regression against published limits, not load tests.
Numbers are canonical in
[DESIGN.md](./DESIGN.md#12-capacity-arithmetic-assumptions-labelled-no-benchmarks) §12 (55 rows for a unique one-chunk file at four bots =
36 + 4 per bot). Not covered: real Telegram or Cloudflare behavior.
Live verification is the operator's own deployment, by hand —
striped upload, verified download, Range, cleanup. No automated
live suite, no load test; mock permissions, rate limits, and
`file_id` rules are assumed, not proven.

### 18.4 Production release gates

Not production-ready until, at minimum:

- Load-tested on the target Cloudflare plan (request size, memory,
  CPU, subrequests, concurrency; realistic sizes and bot counts).
- Telegram limits/permissions verified live, including rate
  limiting and cleanup without delete permission.
- MCP verified with a second real client and mid-call disconnects.
- D1 + master-key backup/restore actually rehearsed.
- Monitoring, alerting, and runbooks exist.
- Wizard run end to end on a fresh Cloudflare account (today
  mock-tested only); free-tier compatibility checked on a real free
  plan.
- Ownership (§12) exercised live with more than one real owner, or
  the instance stays explicitly single-operator.

Accepted as-is, not gates: ambiguous-send orphans (§10.3),
client-scheduled per-bot concurrency, no Durable Object (§5.1,
§9.3), manual key rotation and unencrypted chunks (§13.1),
`localStorage` bearer tokens (§12.3), global dedup and a shared bot
trust boundary (§13.1) — revisit if the instance stops being
single-operator.

## 19. References

- [Telegram Bot API](https://core.telegram.org/bots/api)
- [Cloudflare Workers](https://developers.cloudflare.com/workers/)
  and [D1](https://developers.cloudflare.com/d1/)
- [Model Context Protocol](https://modelcontextprotocol.io/specification)
