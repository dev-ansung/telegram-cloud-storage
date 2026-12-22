// GET /llms.txt: the agent guide. Scopes and MCP tools are read from
// the code that enforces them, the curl flow is the shared quickstart,
// and every number is a config default or a code constant — response
// fields stay authoritative for the instance you are talking to.

import { SCOPES } from "../../auth/api-tokens";
import { MCP_TOOL_META, MCP_TOOL_NAMES } from "../../mcp/shared";
import { CURL_QUICKSTART, SINGLE_UPLOAD_CURL } from "./quickstart";

const tools = MCP_TOOL_NAMES.map(
  (name) =>
    `- ${name} (${MCP_TOOL_META[name].scope}${MCP_TOOL_META[name].readOnly ? ", read-only" : ""})`,
).join("\n");

export const LLMS_TXT = `# Telegram Cloud Storage

Self-hosted file storage with Telegram as the only backend. Files split
into chunks striped across a pool of Telegram bots in one private
channel; a Cloudflare Worker coordinates auth, placement, dedup, and
streaming; D1 holds metadata only. Chunks are not encrypted — encrypt
before uploading if you need more than a private channel.

Machine contract: GET /openapi.json (OpenAPI 3.1, paths generated from
the router). Human reference: GET /docs, same thing as GET /docs.md.
This file is the flow and the gotchas; the spec is the field list.

**Isolation rule: tokens do not create isolation; owners do.** A new
token under an existing owner reaches that owner's files, per its
scopes. A separate app or person needs a separate owner.

Pages (not API): / simple files page, /dashboard admin (/admin
redirects there), /request guest upload page. All unauthenticated
HTML; they call this API with a token the person pastes in.

## Auth: scopes say what, owner says whose

Management routes: Authorization: Bearer <token>. The 12 scopes:
${SCOPES.join(", ")}.
Missing/invalid token 401, missing scope 403. All 12 together are root
— there is no admin scope, and root is a superuser for the whole
instance whichever owner the token belongs to. Token management,
Telegram errors, and admin files are root-only.

Every token belongs to one owner. Listing is own-owner only, root
included (GET /api/admin/files is the all-owners view). Direct access
by ID is the owner plus root; anyone else gets the same 404 as a row
that does not exist, never a 403 confirming the ID. So a 404 can mean
"not yours" — do not retry it as a permissions problem.

GET /api/me (any token) tells you your scopes and owner. Start there
when unsure. Presets when minting: admin, files, upload_download,
read_only, or explicit scopes.

## Capability URLs are bearer secrets

Signed part URLs, download links, invitations, guest capabilities, and
generated short-link names authorize whoever holds them, until they
expire. Never log them, never paste them into public messages or
commits. Minting is ownership-checked; using is not. There is no
revocation list for signed links: short TTLs, deleting the file or
cancelling the session, or rotating the signing secret are the
controls. Generated short links (/s/..., /u/...) are revocable, but a
signed URL already issued from one runs to its own expiry. A chosen
public name is not a secret at all: it publishes the file (below).

## Small files: one request

POST /api/files?filename=<URL-encoded name> with the file's raw bytes
as the body, uploads:create + uploads:complete, Content-Type as the
file's MIME type (omitted: application/octet-stream). 1 byte through
the instance's chunk size inclusive (16 MiB default); over is 413 and
means multipart below. 201 is the published file (chunk_count 1), no
signed URL. Same placement, dedup, and limits as multipart — it is
that lifecycle run internally — but no pinning, no preflight, no
guest credentials. Prefer multipart for larger files, resume, a
pinned bot, skipping bytes your own storage already holds, or a
filename too sensitive for a URL (the app log keeps only the route
template; external access logs may capture the name).

Send an Idempotency-Key (at most 256 characters): per owner, this
operation only — the same string on POST /api/uploads is a different
key — and bound to the bytes' SHA-256 plus name, type, and size. An
exact retry returns the original file, still 201; different bytes or
metadata under it are 409 idempotency_conflict, even after
completion. Concurrent retries converge on one file or answer a
retryable 409 (part_in_progress / session_conflict): retry with the
same key. Keys never expire; a deleted file is 409 file_deleted,
never revived, a cancelled/expired session 409 session_state / session_expired — new
upload, new key. Without a key, repeats can create distinct files.
Bytes still never move through MCP; this is REST only.

\`\`\`bash
${SINGLE_UPLOAD_CURL}
\`\`\`

## Upload: create, PUT parts, complete

1. POST /api/uploads {filename, size, mime_type?} (uploads:create).
   Exact size up front; zero-byte files are rejected. Optional channel
   pins every chunk to one bot (no dedup, failover only with
   allow_failover); omitted stripes across enabled bots. Send an
   Idempotency-Key: per owner, same key + same request returns the
   original session (still 201, maybe completed with upload_url null
   and file_id set), same key + different request is 409.
2. The response fixes chunk_size (16 MiB default; capped at 20 MiB
   because Telegram's Bot API download limit, not just uploads, bounds
   a chunk), total_chunks, part_assignments, expires_at, upload_url.
   Use the response values, never assumed defaults.
3. PUT raw bytes to upload_url with /{part} inserted before the query
   string (PUT /transfer/uploads/{uploadId}/{part}?token=...). No bearer token — the signed capability is the credential.
   Parts are zero-based, any order, exactly chunk_size except the last
   (the remainder). One part in flight per channel_id; parallelize
   only across bots. Scheduling is client-side.
4. POST /api/uploads/{id}/complete (uploads:complete). Idempotent.
   File ID = upload ID.

Gotchas, in the order they bite:

- The session lifetime is fixed (1 hour default), not extended by
  activity. Status mints a fresh upload_url, but expires_at still
  gates part writes: past it, parts are 409 session_expired and cron
  reclaims the session. Finish or start over; there is no extension.
- upload_url is null when the session accepts no parts, and on a
  status check without uploads:create — the capability is a write
  credential, so uploads:read alone never receives one.
- Identical bytes for a landed part are idempotent, even after
  completion. Different bytes are 409. A concurrent PUT of the same
  part can be 409 part_in_progress; retry.
- Telegram failure on a part is 502, rate limiting included — rate
  limits never trigger failover. While a client retry remains, a
  retry_after of 60 seconds or less is slept in full inside the
  request, so a PUT can block for minutes across retries; over 60
  seconds, or once retries are exhausted, it surfaces as 502. That 502
  preserves the wait as a Retry-After header plus retry_after_seconds
  in the error body, when Telegram named one. Retry the part after
  that wait; the session stays resumable. A hard bot failure re-places unlanded chunks inside the
  request and returns new part_assignments: re-schedule from them.
- Resume is GET /api/uploads/{id}: missing_chunks is the send list,
  accepted_parts carries server-computed SHA-256 digests. Verify those
  against your local chunks before resuming, or a different file with
  the same name and size mixes into one upload. The server will 409 a
  contradicting re-send, but only for parts you actually re-send.
- Budgets: 32 live sessions per owner (429), 4096 chunks per file and
  MAX_FILE_SIZE 10 GiB by default (413), 422 when no bot is enabled.
  Free-plan D1 also caps 100,000 rows written/day: a small upload
  counts 52 rows at 4 bots, 72 at 9; downloads and idle cron write 0
  (a cold token +1). So ~1,900 small uploads/day at 4 bots is an
  arithmetic ceiling, before deletes and retries — not a promise.
- Filenames are sanitized metadata; the stored name may differ.

Deduplication: POST /api/uploads/{id}/preflight with your chunk
SHA-256 digests adopts parts your own owner already stores — own
owner only, root included, no global hash lookup, pinned uploads
adopt nothing. Separately, bytes you do send may answer
deduplicated: true when an identical chunk exists somewhere on the
instance.

## Curl: upload, resume, complete, download

\`\`\`bash
${CURL_QUICKSTART}
\`\`\`

## Download

GET /api/files/{id}/content with files:download, or POST
/api/files/{id}/download-url for a signed link
(GET /transfer/downloads/{fileId}?token=..., 15 minutes default,
instance-wide, not per link). files:read sees metadata, never bytes.
Single Range only (bytes=A-B, A-, -N); malformed, multiple, or
unsatisfiable is 416. If-Range needs an exact strong ETag match or
Range is ignored and the full 200 served. ETag is the file ID;
If-None-Match revalidates to 304. Signed downloads send
Cache-Control: private, max-age=<seconds left on the link> — browser
caching only, never a shared cache; bearer content is uncacheable.
HEAD works on both paths. Published names (below) are the exception:
public, max-age=86400, edge-cached up to 10 MiB, Range uncached.
Chunks are SHA-256 verified before emission; &download=1 on a signed
link forces an attachment.

Free-plan ceiling: 2 Telegram fetches per chunk against 50
subrequests per request, so a full GET tops out around 25 chunks
(~400 MiB at 16 MiB defaults); retries or failover lower that. Larger
files need Range requests of at most 25 chunks each, or a paid plan —
the server does not split a GET. A Telegram failure after streaming
starts cannot change the status: the 200/206 truncates mid-stream
(502 is only an incomplete chunk map, found before streaming). Verify
the received length against Content-Length and resume with a Range
from where it stopped.

Deleting hides a file immediately (202); Telegram removal is an
asynchronous cleanup job you can poll. Cron runs every 5 minutes and
drains roughly 10 items a run across all jobs under its
per-invocation budget, unfinished jobs backing off before their next
claim — a many-chunk file can take hours to clear physically. Item
deleted with still_referenced means the chunk was kept for another
reference; unavailable means the message may still be in the channel.

## Sharing and guest uploads

- POST /api/upload-invitations (uploads:create + uploads:complete):
  one file up to 1 GiB into the caller's own files, 15 minutes to
  redeem, one browser. The guest POSTs /api/guest/redeem with the
  invitation, a client-generated guest_secret (32-128 URL-safe chars),
  filename, and size; the same secret + same file recovers the one
  session even after the invitation expires. Then normal part PUTs,
  plus X-Guest-Capability for status/complete/cancel. Guests never
  preflight, never pin a bot, and completion returns no file ID.
- Short links: POST /api/files/{id}/share-alias (/s/name) and POST
  /api/upload-invitations/alias (/u/name, generated names only).
  Generated names carry the signed link's expiry, 302 no-store into
  it, about 64 bits inside a short window — convenience, not a signed
  link's unguessability. Revocable via POST /api/aliases/revoke
  {alias}, never recycled, one generic 404 for everything not live.
  Limits: 50 live / 200 per day per owner.
- Published names: share-alias with {alias, public: true} publishes
  the file at a stable /s/name — bytes directly, expires_at null, no
  expiry until revoke or delete, Cache-Control: public,
  max-age=86400, edge-cached up to 10 MiB (over: revalidate by ETag),
  Range 206 no-store, HEAD works. Anyone who knows the name can
  download; signing-secret rotation does not take it down, revoke by
  name does (cached copies may serve up to a day). Limits: 10,000
  live / 1,000 per day per owner. This is the cover-image pattern:
  mint once per public file, use /s/name as the img src, no minting
  hop per page load.

## MCP: POST /mcp

Stateless Streamable HTTP, JSON-RPC, bearer token on every request
(initialize included), POST only (405 otherwise, OPTIONS preflight
204), bodies over 64 KiB are 413. tools/list is filtered to your
scopes; handlers enforce them again. Bytes never move through MCP:
create_upload returns a signed part-URL template, get_download_url a
signed download URL — then use HTTP as above. A subset of REST: no
token management, Telegram errors, admin files, channel health, /api/me, or
authenticated content download.

Headers, exactly: Content-Type: application/json (415 otherwise) and
Accept listing both application/json and text/event-stream (406
otherwise — application/json alone and curl's default */* fail), even
though a request always answers JSON, never an event stream.
MCP-Protocol-Version is optional: send the version initialize
negotiated; an unsupported value is 400. Requests (with id) answer
200 JSON-RPC; notifications (no id, e.g. notifications/initialized)
answer 202 with an empty body, so do not parse one.

Tools (scope):
${tools}

## Conventions and pitfalls

- Errors: {error: {code, message, request_id}}, plus
  retry_after_seconds (and a Retry-After header) when Telegram named
  a wait. Branch on code, not
  message. A known path with the wrong method is 404, not 405.
- JSON bodies must be objects, at most 65,536 characters (preflight
  1 MiB); empty means {}. Unknown fields are ignored. CORS is open;
  the token is the only gate.
- stats:read aggregates and the bot pool are instance-wide, not
  per-owner. A 401/403 on channel create can be Telegram rejecting
  the bot token or its channel access, not your bearer token.
- Public Telegram channels are refused as destinations. Disabling a
  channel stops new placement only; downloads keep working.
- Defaults are not promises: chunk size, file cap, and TTLs are
  instance config. Trust chunk_size, total_chunks, expires_at.
- Do not put tokens or capability URLs in logs or chat.
  If you need a link to hand a person, mint a fresh short-lived one.
`;
