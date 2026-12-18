# Technical Architecture --- Telegram Cloud Storage

> **Status:** Normative implementation contract. Phase 1 is
> implemented and has been verified end to end against a real
> Telegram channel and Cloudflare deployment (striped uploads,
> hash-verified downloads, Range reads, delete/cleanup). It is not
> production-ready until the §18.4 release gates are met. The MCP
> endpoint (§15) is implemented: stateless Streamable HTTP at
> `POST /mcp` with scoped bearer auth.

## How to read this document

This document is the source of truth for developers and coding
agents implementing or maintaining Telegram Cloud Storage. When the
README and this document differ, this document governs
implementation details. The README is the operator-facing front
door (setup, dashboard, API summary); this document is the
reference.

- **Normative:** the invariants (§2), pool and routing rules
  (§4–§5), schema (§7), upload/download protocols (§8–§9), REST
  contract (§11), auth and encryption (§12–§13), and configuration
  contract (§16). Code, tests, and comments reference these section
  numbers — do not renumber sections.
- **The contract lives in §11** (routes), §8–§9 (transfer
  behaviour), and §12 (scopes). Start there for API work.
- **Descriptive:** §3 (components and source layout), §17
  (observability), §18 (testing strategy). §18.4 lists what must be
  true before anyone calls the service production-ready.
- New to the system? Read §1, §2, §4.1 (terms), then §5 and §8–§9.
  Setting up an instance? Use the README quick start instead.

## Contents

- [1. Product scope](#1-product-scope)
- [2. Architectural invariants](#2-architectural-invariants)
- [3. System components and boundaries](#3-system-components-and-boundaries)
- [4. Telegram pool model](#4-telegram-pool-model)
- [5. Routing and failover](#5-routing-and-failover)
- [6. Chunk and file model](#6-chunk-and-file-model)
- [7. D1 schema](#7-d1-schema)
- [8. Upload protocol and state machine](#8-upload-protocol-and-state-machine)
- [9. Download and HTTP Range behavior](#9-download-and-http-range-behavior)
- [10. File deletion and background cleanup](#10-file-deletion-and-background-cleanup)
- [11. REST API contract](#11-rest-api-contract)
- [12. Authentication and authorization](#12-authentication-and-authorization)
- [13. Credential encryption and key management](#13-credential-encryption-and-key-management)
- [14. Telegram client and retry policy](#14-telegram-client-and-retry-policy)
- [15. MCP contract](#15-mcp-contract)
- [16. Configuration contract](#16-configuration-contract)
- [17. Observability and operations](#17-observability-and-operations)
- [18. Testing strategy and release gates](#18-testing-strategy-and-release-gates)
- [19. References](#19-references)

## 1. Product scope

### 1.1 Goals

-   Use the Telegram Bot API as the only file-content storage backend.
-   Run the API and MCP transport on Cloudflare Workers.
-   Use Cloudflare D1 for metadata, sessions, immutable chunk
    provenance, credentials, API-token hashes, and durable background
    jobs.
-   Support multiple Telegram bot identities and private channels in a
    configurable storage pool.
-   Stripe new uploads' chunks across the pool by weighted
    round-robin, support explicit destination selection, and persist
    the per-part assignment and failover decisions.
-   Track the exact destination and credential version for every stored
    chunk.
-   Support chunked, resumable, idempotent uploads.
-   Stream downloads and support a single HTTP byte range across chunk
    boundaries.
-   Expose file, transfer, and administrative operations through REST
    and MCP.
-   Support runtime add, rotate, disable, and retire operations for bot
    credentials without redeploying Worker secrets.
-   Make logical deletion immediate and physical Telegram cleanup
    asynchronous and retryable.

### 1.2 Non-goals

-   MTProto, Telegram user accounts, user sessions, or unofficial
    Telegram clients.
-   R2, S3, local disk, Discord, or another content-storage backend.
-   Media conversion, image galleries, previews, or indexing.
    (A web administration UI was originally a non-goal here; the
    operator overrode that on 2026-12-11 and the Worker now serves the
    simple page at GET / and the admin dashboard at GET /dashboard
    (GET /admin redirects there), built on the management APIs with a
    token entered in the page — see README.md.)
-   Anonymous public file access.
-   Sending file bytes through MCP tool arguments or results.
-   Claiming Telegram provides durability, availability, access
    controls, or semantics equivalent to dedicated object storage.

## 2. Architectural invariants

These rules are mandatory:

1.  **D1 is the metadata source of truth.** Telegram stores chunk bytes;
    D1 stores their references and lifecycle state.
2.  **REST and MCP share services.** Transport handlers perform
    validation/authentication and call application services. They do not
    duplicate business logic.
3.  **A chunk's origin is immutable.** Once accepted and recorded, a
    chunk retains its bot identity, channel, and credential version.
4.  **An upload's route is persisted.** Pool changes affect new
    sessions, not the routing snapshot of existing sessions.
5.  **Retries are idempotent.** A repeated chunk with identical content
    must not create a second logical part. A different payload for the
    same part conflicts.
6.  **External side effects are not transactional with D1.** Every
    Telegram write must have a recoverable operation state and
    reconciliation path.
7.  **No whole-file buffering.** Memory use is bounded by configured
    chunk size and concurrency.
8.  **Logical deletion precedes physical cleanup.** Deleted files are
    unavailable immediately, even if Telegram cleanup is pending or
    impossible.
9.  **Credentials are versioned.** Rotation must not silently replace
    the identity required to access historical messages.
10. **No secret crosses the trust boundary.** Bot tokens, Telegram file
    URLs, raw API tokens, and signed capabilities are never exposed in
    ordinary API/MCP output or logs.

## 3. System components and boundaries

``` text
HTTP clients / MCP clients
          |
          v
Worker entry point
  |             |
  |             +-- MCP Streamable HTTP adapter
  +-- REST router
          |
          v
Application services
  |       |        |         |
Upload  Download  File    Pool/Credential
  |       |        |         |
  +-------+--------+---------+
                  |
                  v
             D1 repositories
                  |
                  v
           Telegram adapter
                  |
           Telegram Bot API

Cron Trigger --> durable cleanup/reconciliation service
```

### 3.1 Suggested source layout

  -----------------------------------------------------------------------
  Path                                Responsibility
  ----------------------------------- -----------------------------------
  `src/index.ts`                      Worker entry point and request
                                      dispatch

  `src/config.ts`                     Runtime configuration parsing and
                                      validation

  `src/http/router.ts`                REST route table and dispatch

  `src/http/route-helpers.ts`         Shared route auth/body helpers
  `src/http/transfer-routes.ts`       Signed transfer routes
  `src/http/file-routes.ts`           Upload/file/cleanup/stats routes
  `src/http/channel-routes.ts`        Channel/credential routes
  `src/http/token-routes.ts`          Token management + /api/me

  `src/http/errors.ts`                Stable error mapping and response
                                      envelope

  `src/auth/middleware.ts`            Bearer authentication and scope
                                      enforcement

  `src/auth/api-tokens.ts`            API-token generation, hashing,
                                      verification, revocation

  `src/auth/signing.ts`               Signed transfer capability creation
                                      and verification

  `src/crypto/envelope.ts`            AES-GCM encryption/decryption and
                                      key-version handling

  `src/pool/router.ts`                Consistent-hash candidate ordering
  `src/pool/striping.ts`              Weighted round-robin chunk placement
  `src/storage/part-placement.ts`     Assignment snapshot + bot failover

  `src/pool/service.ts`               Destination CRUD, health,
                                      enable/disable

  `src/pool/credentials.ts`           Immutable credential versions and
                                      rotation lifecycle

  `src/telegram/client.ts`            Typed Bot API client, retries,
                                      error classification

  `src/telegram/upload.ts`            Document upload to a specific
                                      bot/channel

  `src/telegram/download.ts`          `getFile` and server-side file
                                      retrieval

  `src/telegram/delete.ts`            Message deletion

  `src/storage/upload-service.ts`     Session creation, chunk acceptance

  `src/storage/upload-finalize.ts`    Completion, cancellation, expiry
                                      (one claim-the-session machine)

  `src/db/upload-transitions.ts`      Guarded atomic session transitions
  `src/db/physical-chunks.ts`         Dedup reuse and retirement claims
  `src/storage/dedup.ts`              Concurrent content claims

  `src/storage/download-service.ts`   File reconstruction and range reads

  `src/storage/download-failover.ts`  Sibling-bot forward-retrieval
                                      when a chunk's bot is down

  `src/storage/file-service.ts`       Listing, metadata, logical deletion

  `src/storage/cleanup-service.ts`    Durable cleanup and reconciliation
                                      jobs

  `src/storage/range.ts`              HTTP range parsing and chunk
                                      intersection

  `src/db/*`                          Parameterized D1 queries and
                                      transaction helpers

  `src/mcp/server.ts`                 MCP server factory and transport
                                      adapter

  `src/mcp/tools.ts`                  Tool registry
  `src/mcp/schemas.ts`                Strict Zod input/output schemas
  `src/mcp/file-tools.ts`             File/transfer tool bindings
  `src/mcp/channel-tools.ts`          Pool/credential tool bindings
  `src/mcp/shared.ts`                 Scope map, safe results/errors

  `migrations/`                       Ordered D1 SQL migrations

  `test/`                             Unit, integration, contract, and
                                      end-to-end tests
  -----------------------------------------------------------------------

MCP dependencies are exact-pinned: `@modelcontextprotocol/server`
2.5.0 and `zod` 4.6.7 at runtime, `@modelcontextprotocol/client`
2.5.0 in tests. Do not mix incompatible MCP SDK generations or copy
obsolete examples without compiling and testing them. The Worker
bundle must be built with the `workerd` export condition so the SDK
uses its Workers shims, not Node shims.

## 4. Telegram pool model

### 4.1 Terms

-   **Bot identity:** A Telegram bot account, identified by the stable
    numeric bot ID returned by `getMe`.
-   **Credential version:** One encrypted token value used to
    authenticate as a bot identity. Rotating a token creates a new
    version; it does not mutate an old version in place.
-   **Destination/channel:** A private Telegram channel (`chat_id`) to
    which a particular bot identity has posting access.
-   **Pool entry:** The routable combination of bot identity and
    destination channel.
-   **Chunk origin:** The exact pool entry and credential version that
    accepted a Telegram message.

A bot may be associated with multiple channels in the data model, even
if the first release's management workflow creates one channel per bot.
A pool entry is not synonymous with a credential.

### 4.2 Provisioning and validation

When a destination is created or updated:

1.  Validate the request shape and operator scope.
2.  Call `getMe` using the supplied token.
3.  Record the numeric bot identity returned by Telegram.
4.  Validate the configured `chat_id` with a Bot API operation that
    proves the bot can access the target channel; do not rely on `getMe`
    alone.
5.  Encrypt the token and store it as a new credential version.
6.  Verify required channel permissions before enabling the pool entry.
7.  Return safe metadata only.

Never log the submitted token, request body, Telegram request URL, or
Telegram error payload if it may contain credentials.

### 4.3 Credential rotation and retirement

Credential versions are immutable records. Rotation creates a new
version and marks it current for new operations only after validation.

-   Existing chunk rows continue to reference the credential version
    used at upload time.
-   Reads and deletion use the referenced credential version, not
    whichever version is currently active.
-   Retiring a credential version is rejected while it is referenced by
    retained chunks or active cleanup/reconciliation jobs.
-   If Telegram token rotation preserves the same bot identity and
    access, the operator may choose a safe migration strategy, but the
    system must not assume this.
-   If a token resolves to a different bot ID, treat it as a different
    bot identity. Do not attach it to old chunk origins.
-   If historical credentials are lost or revoked, mark affected content
    as unavailable; never silently fetch through a different bot.

### 4.4 Destination lifecycle

A destination has `enabled`, `disabled`, or `retired` state. Disabling
it prevents new placement and failover selection but does not invalidate
historical chunk references. Retiring/deleting a destination is allowed
only after its references and outstanding jobs are resolved or an
explicit administrative force operation records the resulting data-loss
risk.

## 5. Routing and failover

### 5.1 Striped placement

Chunks of one upload are striped across the enabled bots. `priority`
has exactly one meaning: the placement weight. At session creation the
service assigns every part to a bot by smooth weighted round-robin
over the candidate order (consistent-hash order of the enabled pool,
so part 0 lands where single-destination placement would have put the
file), and persists the part→bot map in `upload_part_assignments`
together with the ordered candidate snapshot in
`upload_session_candidates`. Equal priorities spread a file as evenly
as possible (10 parts over 4 bots land 3/3/2/2); a bot with twice the
priority receives twice the chunks over a long file. A one-chunk file
naturally lands on one bot, and a one-bot pool behaves exactly like
single-destination placement.

For each new upload:

1.  Generate a cryptographically random `upload_id`.
2.  Snapshot the eligible pool entries and routing configuration
    version (`stripe-v1`).
3.  Compute the per-part assignment by weighted round-robin.
4.  Persist the candidates and the assignment map in the session.
5.  Return the assignment as `part_assignments` in the create and
    status responses (additive fields; existing fields keep their
    meaning, and `channel` remains the part-0 destination).

Clients schedule **one part in flight per bot** from the assignment
map; parallelism comes only from multiple bots, never from concurrent
parts to one bot. Resume reuses the persisted map. Changing the pool
later must not silently reroute an existing session. Sessions created
before striping have no assignment rows and fall back to their active
channel for every part.

If the caller explicitly selects a destination (`channel`), every
chunk is assigned to it. Re-placement onto other bots then happens
only when the caller opted in with `allow_failover: true`; without
the opt-in a pinned destination's failure is a clear error.

### 5.2 Mid-upload re-placement

When a part PUT hits a hard failure from its assigned bot
(authentication, permission, invalid-resource, or permanent Telegram
errors), the service marks that candidate failed for the session,
re-places the bot's unlanded chunks across the remaining healthy
candidates by weighted round-robin, updates the persisted assignment
map, and retries the part inside the same PUT request. The client
sees one slow part, not an error; the PUT response carries the
updated `part_assignments` so the client can re-schedule remaining
parts. Already accepted parts are never moved or rewritten, and each
accepted part records its actual origin.

-   Transient failures (Telegram 5xx, network) retry the same bot
    with bounded backoff first; only after those retries are
    exhausted does re-placement trigger.
-   Rate limiting (`retry_after`) never triggers re-placement; the
    PUT fails and the client retries the part later.
-   Re-placement is bounded by the persisted candidate snapshot; no
    unbounded retry loop is permitted. When no healthy candidate
    remains, the PUT fails with a clear error, assignments are left
    untouched, and the session can be resumed later.
-   A failed part PUT releases its part reservation, and an expired
    reservation never blocks a resume retry.

Concurrent part uploads are coordinated by the per-part reservation
and the persisted assignment map; two requests must not record
different origins for the same part.

Downloads fetch each chunk from its own bot using the recorded
credential version, prefetching the next chunk while the current one
streams; if that bot hard-fails, a sibling bot in the same channel
retrieves the chunk by forward-retrieval (§9.4). Cleanup deletes
each chunk's message through its own bot. There is no replication,
but download availability needs only one surviving sibling bot per
channel, not every bot holding a chunk.

### 5.3 Pool health

Maintain operational health data separately from the durable destination
definition. Health checks must be bounded and rate-limited. Do not
perform `getMe` for every chunk. A transient error should not
automatically disable a destination globally; use a circuit-breaker or
rolling failure policy with recovery probes.

## 6. Chunk and file model

### 6.1 Chunk sizing

Default:

``` text
CHUNK_SIZE = 16,777,216 bytes (16 MiB)
```

The configured size must be validated against:

-   Telegram `sendDocument` limit for the deployed Bot API.
-   Telegram `getFile` / file download limit for the deployed Bot API.
-   Cloudflare Worker request-body and runtime constraints.
-   Maximum acceptable memory use at configured concurrency.
-   Any configured application maximum.

Use bytes consistently in APIs and database fields. Do not label MiB
values as MB.

The hosted Bot API and a self-hosted Local Bot API Server may have
different capabilities. The implementation must document which endpoint
is supported and test the configured limit against it. Do not assume a
Local Bot API Server is available.

### 6.2 Chunk math

For file size `S > 0` and chunk size `C > 0`:

``` text
total_chunks = ceil(S / C)

expected_size(part) =
  C                                  when part < total_chunks - 1
  S - C * (total_chunks - 1)         when part = total_chunks - 1
```

Reject zero-byte files in the initial protocol unless zero-byte
semantics are deliberately implemented and tested. Reject negative,
non-integer, unsafe-integer, or over-limit sizes.

Each chunk stores: - `part_number` - `size_bytes` - `sha256` (hex or
base64url; choose one canonical encoding) - Telegram `file_id` -
Telegram `message_id` - `pool_entry_id` - `credential_version_id` -
`created_at`

### 6.3 Integrity

Calculate SHA-256 for each uploaded chunk. Persist the digest only after
the Telegram upload is confirmed and the D1 origin record is safely
committed. On download, verify the retrieved chunk against its stored
digest before emitting it to the client where practical. Because
streaming bytes before digest verification would expose unverified
content, the implementation must either buffer one bounded chunk before
emission or explicitly document a weaker streaming-integrity mode. The
default should verify each bounded chunk before writing it downstream.

A full-file digest may be calculated incrementally during upload
completion only if the protocol provides the necessary ordered data;
otherwise it is optional and must not be fabricated.

## 7. D1 schema

The following schema is a logical baseline. Implement it through
versioned migrations, add indexes based on actual query plans, and test
all foreign-key behavior. Enable and verify foreign-key enforcement for
every relevant D1 connection/runtime path.

### 7.1 Core schema

``` sql
PRAGMA foreign_keys = ON;

CREATE TABLE bot_identities (
  id TEXT PRIMARY KEY,
  telegram_bot_id TEXT NOT NULL UNIQUE,
  username TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE bot_credentials (
  id TEXT PRIMARY KEY,
  bot_identity_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  token_ciphertext TEXT NOT NULL,
  token_nonce TEXT NOT NULL,
  key_version TEXT NOT NULL,
  token_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'retired', 'revoked')),
  created_at TEXT NOT NULL,
  retired_at TEXT,
  UNIQUE (bot_identity_id, version),
  FOREIGN KEY (bot_identity_id) REFERENCES bot_identities(id)
);

CREATE TABLE storage_channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  chat_id TEXT NOT NULL,
  bot_identity_id TEXT NOT NULL,
  current_credential_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  priority INTEGER NOT NULL DEFAULT 100,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (bot_identity_id) REFERENCES bot_identities(id),
  FOREIGN KEY (current_credential_id) REFERENCES bot_credentials(id)
);

CREATE TABLE files (
  id TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  chunk_size INTEGER NOT NULL CHECK (chunk_size > 0),
  chunk_count INTEGER NOT NULL CHECK (chunk_count > 0),
  status TEXT NOT NULL CHECK (status IN ('active', 'deleting', 'deleted')),
  created_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE TABLE file_chunks (
  file_id TEXT NOT NULL,
  part_number INTEGER NOT NULL CHECK (part_number >= 0),
  storage_channel_id TEXT NOT NULL,
  credential_version_id TEXT NOT NULL,
  telegram_file_id TEXT NOT NULL,
  telegram_message_id INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (file_id, part_number),
  FOREIGN KEY (file_id) REFERENCES files(id),
  FOREIGN KEY (storage_channel_id) REFERENCES storage_channels(id),
  FOREIGN KEY (credential_version_id) REFERENCES bot_credentials(id)
);

CREATE TABLE upload_sessions (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT,
  request_fingerprint TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  expected_size INTEGER NOT NULL CHECK (expected_size > 0),
  chunk_size INTEGER NOT NULL CHECK (chunk_size > 0),
  total_chunks INTEGER NOT NULL CHECK (total_chunks > 0),
  preferred_channel_id TEXT,
  active_channel_id TEXT NOT NULL,
  routing_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('created', 'uploading', 'finalizing', 'completed',
               'cancelling', 'cancelled', 'expired', 'failed')
  ),
  version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY (preferred_channel_id) REFERENCES storage_channels(id),
  FOREIGN KEY (active_channel_id) REFERENCES storage_channels(id)
);

CREATE TABLE upload_session_candidates (
  upload_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  storage_channel_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'failed', 'exhausted')),
  failure_code TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (upload_id, ordinal),
  UNIQUE (upload_id, storage_channel_id),
  FOREIGN KEY (upload_id) REFERENCES upload_sessions(id),
  FOREIGN KEY (storage_channel_id) REFERENCES storage_channels(id)
);

CREATE TABLE upload_part_assignments (
  upload_id TEXT NOT NULL,
  part_number INTEGER NOT NULL CHECK (part_number >= 0),
  storage_channel_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (upload_id, part_number),
  FOREIGN KEY (upload_id) REFERENCES upload_sessions(id),
  FOREIGN KEY (storage_channel_id) REFERENCES storage_channels(id)
);

CREATE TABLE upload_parts (
  upload_id TEXT NOT NULL,
  part_number INTEGER NOT NULL CHECK (part_number >= 0),
  storage_channel_id TEXT NOT NULL,
  credential_version_id TEXT NOT NULL,
  telegram_file_id TEXT NOT NULL,
  telegram_message_id INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('accepted', 'cleanup_pending')),
  uploaded_at TEXT NOT NULL,
  PRIMARY KEY (upload_id, part_number),
  FOREIGN KEY (upload_id) REFERENCES upload_sessions(id),
  FOREIGN KEY (storage_channel_id) REFERENCES storage_channels(id),
  FOREIGN KEY (credential_version_id) REFERENCES bot_credentials(id)
);

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT,
  revoked_at TEXT
);

CREATE TABLE idempotency_keys (
  key TEXT PRIMARY KEY,
  operation TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE cleanup_jobs (
  id TEXT PRIMARY KEY,
  file_id TEXT,
  upload_id TEXT,
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'running', 'retry_wait', 'completed', 'partial', 'failed')
  ),
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TEXT NOT NULL,
  lease_until TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (file_id) REFERENCES files(id),
  FOREIGN KEY (upload_id) REFERENCES upload_sessions(id)
);

CREATE TABLE cleanup_job_items (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  storage_channel_id TEXT NOT NULL,
  credential_version_id TEXT NOT NULL,
  telegram_message_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'deleted', 'unavailable', 'retry_wait', 'failed')
  ),
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TEXT NOT NULL,
  last_error_code TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (job_id) REFERENCES cleanup_jobs(id),
  FOREIGN KEY (storage_channel_id) REFERENCES storage_channels(id),
  FOREIGN KEY (credential_version_id) REFERENCES bot_credentials(id)
);
```

### 7.2 Indexes

At minimum, add indexes for:

``` sql
CREATE INDEX idx_channels_enabled_priority
  ON storage_channels(enabled, priority);

CREATE INDEX idx_files_created
  ON files(created_at DESC, id DESC);

CREATE INDEX idx_files_status
  ON files(status);

CREATE INDEX idx_upload_expiry
  ON upload_sessions(status, expires_at);

CREATE INDEX idx_upload_parts_session
  ON upload_parts(upload_id, part_number);

CREATE INDEX idx_part_assignments_channel
  ON upload_part_assignments(storage_channel_id);

CREATE INDEX idx_cleanup_due
  ON cleanup_jobs(status, available_at);

CREATE INDEX idx_cleanup_items_due
  ON cleanup_job_items(status, available_at);

CREATE INDEX idx_credentials_identity_status
  ON bot_credentials(bot_identity_id, status);
```

### 7.3 Schema rules and lifecycle

-   Do not cascade-delete bot identities, credential versions, or
    storage channels while chunk or cleanup references exist.
-   Disable a channel instead of deleting its historical identity.
-   Keep a credential version until no retained chunk, upload part, or
    cleanup item references it.
-   Use D1 batch/transaction semantics for state transitions that must
    commit together.
-   Do not hold a D1 transaction open while calling Telegram.
-   Use bound SQL parameters exclusively.
-   Store timestamps in UTC ISO-8601 format or integer epoch
    milliseconds consistently; choose one format for the whole
    implementation.
-   Treat JSON columns as untrusted input and validate them when read.
-   Add migration tests from an empty database and from every previously
    released schema version.

The schema above is a baseline, not a substitute for reviewing D1's
exact transaction, foreign-key, and batch behavior in the deployed
runtime.

## 8. Upload protocol and state machine

### 8.1 Session creation

`POST /api/uploads` requires: - `filename`: non-empty string with a
documented maximum length. - `mime_type`: valid media type or
application default. - `size`: positive safe integer within
`MAX_FILE_SIZE`. - optional `channel`: destination name or ID. -
optional `Idempotency-Key` header.

Creation algorithm:

1.  Authenticate and authorize `uploads:create`.
2.  Validate body and configuration.
3.  Calculate `total_chunks`.
4.  Create a cryptographically random upload ID.
5.  Compute a canonical request fingerprint from normalized metadata and
    requested destination.
6.  Enforce idempotency: same key + same fingerprint returns the
    original session; same key + different fingerprint returns `409`.
7.  Snapshot ordered routing candidates.
8.  Insert session, candidate rows, and idempotency record.
9.  Mint a signed upload capability scoped to this upload and operation.
10. Return upload ID, transfer URL, chunk size, part count, selected
    destination name (the part-0 destination), the `part_assignments`
    map (§5.1), and expiry.

Do not perform a Telegram upload during initialization unless a real
capability check is required. Avoid creating side effects just to prove
that a destination exists.

### 8.2 Signed upload capability

The signed capability must bind at least:

``` json
{
  "v": 1,
  "sub": "upload_id",
  "scope": "upload:part",
  "exp": 0,
  "max_part_size": 16777216,
  "methods": ["PUT"]
}
```

Use a canonical serialization and HMAC-SHA-256. Verify the MAC using a
constant-time comparison. Validate version, expiry, scope, method,
upload ID, part bounds, and session state against D1. The capability
must not grant listing, channel administration, file deletion, or access
to another upload.

Prefer an authorization header for signed capabilities when clients
support it. If query-string tokens are used for compatibility, redact
query strings at every proxy, Worker log, trace, and analytics layer.

### 8.3 Chunk acceptance

For `PUT /transfer/uploads/{upload_id}/{part_number}`:

1.  Verify signed capability and upload session.
2.  Require an allowed session state and unexpired session.
3.  Validate integer part number in `[0, total_chunks)`.
4.  Validate exact `Content-Length` when present and enforce streaming
    byte-count limits even when absent.
5.  Read at most one configured chunk into bounded memory or stream it
    through a bounded upload pipeline; never buffer the entire file.
6.  Compute SHA-256 and verify exact expected length.
7.  Check for an existing `(upload_id, part_number)`:
    -   same digest and size: return the existing accepted result;
    -   different digest or size: return `409 Conflict`.
8.  Reserve the part using a unique row/lease or a dedicated operation
    record to prevent concurrent duplicate Telegram sends.
9.  Upload the chunk as a Telegram document using the part's assigned
    bot (§5.1) — its current credential version and channel — with
    mid-upload re-placement on hard failure (§5.2).
10. Persist Telegram message metadata and actual origin.
11. If the D1 write fails after Telegram accepted the message,
    record/reconcile the uncertain side effect; do not blindly upload
    the same bytes again.
12. Return the accepted part number, size, digest, and current session
    state.

Telegram does not provide a transaction with D1. A robust implementation
needs an operation state such as
`reserved -> telegram_accepted -> committed`, or an equivalent
reconciliation record. If the Worker terminates between Telegram
acceptance and metadata commit, the next retry or scheduled reconciler
must identify the uncertain operation and either recover its message
reference or clean up the orphan. Do not claim exactly-once delivery;
implement idempotent application semantics around an at-least-once
external side effect.

### 8.4 Failover policy

-   Re-place only onto candidates in the persisted session snapshot
    that are still enabled and not marked failed for the session.
-   Record candidate failure code and timestamp.
-   Preserve every previously accepted part's origin.
-   Retry transient errors with bounded exponential backoff and jitter
    on the same bot before re-placing.
-   Respect Telegram `retry_after`; do not hammer a rate-limited bot,
    and never re-place because of rate limiting.
-   Do not re-place on invalid payload, expired session, or
    authorization failure of the API caller.
-   On explicit pinned-channel uploads, default to no failover. If a
    caller opts into failover, return and persist that policy.
-   When no healthy candidate remains, fail the PUT with a clear
    error and leave the session resumable; do not mark it failed.

### 8.5 Status and completion

`GET /api/uploads/{upload_id}` returns: - `status` - `total_chunks` -
sorted `uploaded_chunks` - sorted `missing_chunks` - `part_assignments`
(the current per-part bot map) - expiry - optional safe failure
information

Completion algorithm:

1.  Authenticate and authorize `uploads:complete`.
2.  Claim the session (`created`/`uploading`/`finalizing -> finalizing`)
    with a conditional update on both status and version. Only the
    claim winner proceeds.
3.  Verify all part numbers exist exactly once and are contiguous.
4.  Verify each part's expected size and total size equals the declared
    file size.
5.  Publish in ONE atomic D1 batch, every statement guarded by the
    claimed status+version: upsert the `files` row, replace
    `file_chunks` with the complete map copied from `upload_parts`,
    remove staging rows, and mark the session `completed`. Readers see
    a complete file or no file; a lost claim writes nothing.
6.  Make completion idempotent: repeated completion returns the same
    file record (file id equals upload id).

If validation fails, the claim is handed back (`uploading`) or the
session is marked `failed`. `finalizing` is re-claimable by completion
alone — cancellation and expiry cannot steal it (§8.6) — so a session
stranded there by a crash, including one with a partial file written
by older non-atomic code, is reconciled by simply completing it again.
No lease or separate reconciler is needed.

### 8.6 Cancellation and expiration

Cancellation and expiration make the session unavailable for further
part writes and create cleanup work for all accepted and uncertain
Telegram messages. Do not synchronously delete an unbounded number of
Telegram messages inside the request handler.

Both claim only a session that still accepts writes
(`created`/`uploading`; cancellation also finishes a legacy
`cancelling` session), by status+version compare-and-swap, and the
cleanup job commits in the same atomic batch as the transition. If
completion claimed the session first, cancellation returns `409
session_state`, expiry skips it, and neither queues cleanup — cleanup
can never delete a published file's messages. Transition and cleanup
committing together also means there is no interrupted state and a
repeat cannot duplicate the job. A part whose Telegram send finishes
after the session closed is not recorded; that one message is queued
for cleanup and the PUT conflicts, so the session is never revived.
Cancelling an already cancelled or completed session is a no-op;
`expired`/`failed` conflict.

### 8.7 Chunk deduplication (Phase 1)

One `physical_chunks` record per confirmed Telegram document (origin
channel, credential version, message and file IDs, server-computed
SHA-256, byte count); logical `file_chunks` and `upload_parts` rows
point at it and keep the denormalized origin, so download, Range, and
sibling failover are unchanged. After the server hashes the received
bytes — a client-supplied digest is never trusted — an unpinned part
first tries to reuse a `live` physical chunk with the same digest and
length that an active file or a live session still references. A
pinned destination always sends fresh. Reuse is reported as
`deduplicated: true` on the part response. Stats remain logical.
Digests never enter telemetry.

There is no reference counter to drift: a live reference is the row
itself. Reuse and retirement serialize on the physical row's status,
each in one conditional statement. Reuse inserts the staging row by
selecting an eligible `live` chunk while the session accepts writes;
cleanup claims `live -> retiring` only when no live reference exists,
before touching Telegram. Exactly one side wins — if reuse lands
first, retirement sees the new reference and the cleanup item
completes without deleting; if deletion or retirement lands first,
reuse finds nothing eligible and sends fresh bytes. File deletion
commits job, items, and `active -> deleting` in one guarded batch, so
a cleanup job is never visible while the file is still a reference.
A transient Telegram failure leaves the chunk `retiring`: the job can
retry it and reuse can never select it again. The last reference to
go queues its own cleanup job, and that job deletes the message.

Concurrent uploads of new content claim the content key
(`idempotency_keys`); others poll briefly for the confirmed chunk. If
the claimant fails or is too slow, a caller sends its own copy — a
duplicate physical document under a slow race is correct, just not
perfectly deduplicated. Ambiguous sends record nothing and are never
reused; orphans stay orphans (§10.3). Migration `0004` backfills
active files and live staging parts only, merging and deleting
nothing historical. Whole-file preflight (issue #7 Phase 2) is not
implemented: clients still transfer every byte, dedup saves the
Telegram send.

## 9. Download and HTTP Range behavior

### 9.1 Full download

-   Resolve active file metadata and ordered chunk map.
-   For each chunk, load the exact storage channel and credential
    version recorded in `file_chunks`.
-   Decrypt the referenced bot credential.
-   Call `getFile` using the chunk's Telegram `file_id`.
-   Fetch the Telegram file URL server-side only.
-   Verify byte count and SHA-256 before emitting the bounded chunk.
-   Stream chunks in order through a `ReadableStream`.
-   Respect downstream cancellation and abort upstream fetches. One
    `AbortController` per stream covers the in-flight and prefetched
    chunks, `getFile`, the file-body read, sibling forward-retrieval,
    and backoff waits, combined with the request timeouts. Caller
    cancellation is terminal and normal: never retried, failed over,
    enqueued after, or classified as a bot failure. Best-effort
    deletion of an already-known forwarded copy still runs.
-   Bound concurrent Telegram operations globally/per bot and per
    request.
-   Never expose Telegram's internal file URL to the caller.
-   Serve playable types (video, audio, image, PDF, text) with
    `Content-Disposition: inline` so a signed link plays in the
    browser; `?download=1` forces `attachment`. Other types are
    always `attachment`.

If a referenced credential or Telegram message is unavailable, fail
over to a sibling bot in the same channel by forward-retrieval
(§9.4); fail the download with a stable error only when no sibling
can retrieve the chunk. Never substitute a bot from a different
channel: it cannot see the chunk message.

### 9.2 Range parsing

Support one range only:

-   `bytes=start-end`
-   `bytes=start-`
-   `bytes=-suffix_length`

Reject malformed, multiple, or unsatisfiable ranges with `416` and:

``` http
Content-Range: bytes */<file_size>
```

For a valid normalized range `[start, end]`:

``` text
first_part = floor(start / chunk_size)
last_part  = floor(end / chunk_size)
```

Fetch only those parts, metadata included: the chunk-map query is
bounded to `part_number BETWEEN first_part AND last_part`, and the
rows are validated as exactly that contiguous interval before
streaming. A full read keeps the whole-map completeness check. For
each fetched part, calculate the
intersection between the requested range and that part's absolute byte
interval, then emit only the intersecting bytes.

Return:

``` http
HTTP/1.1 206 Partial Content
Accept-Ranges: bytes
Content-Range: bytes <start>-<end>/<file_size>
Content-Length: <end - start + 1>
```

A request without a Range header returns `200` and the complete
representation. `HEAD` returns the same representation headers as the
corresponding `GET` without a response body. Define and test behavior
for `If-Range`; the initial implementation may ignore it and return the
full representation, but must do so consistently.

### 9.3 Memory and concurrency

Never use `arrayBuffer()` on the complete file. Buffering one chunk for
integrity verification is acceptable if chunk size and concurrency are
bounded. A conservative initial configuration is one or two in-flight
Telegram downloads per request and a small global/per-bot concurrency
budget. Measure actual Worker memory and subrequest behavior before
increasing limits.

### 9.4 Download failover via forward-retrieval

Telegram `file_id`s are per-bot: a sibling bot cannot `getFile` with
a dead bot's `file_id`. But every pool bot is an admin of the same
channel (destinations share one `chat_id`), and an admin bot can
`forwardMessage` any message in that channel by `message_id`. The
returned Message carries a fresh document `file_id` valid for the
forwarding bot. (`copyMessage` returns only a MessageId and cannot
be used for retrieval.) Chunk rows already record
`telegram_message_id`, so a dead bot's chunks are retrievable by any
surviving sibling. There is no replication and no re-homing: chunk
provenance is never mutated, and failover repeats per download
while the own bot is down.

Trigger conditions, mirroring the upload failover policy (§8.4):

-   Hard failure fetching via the chunk's own bot — authentication,
    permission, invalid-resource, or permanent Telegram errors, or a
    missing/unusable recorded credential — fails over immediately.
-   Transient failures retry the own bot with bounded backoff first;
    failover happens only after those retries are exhausted.
-   Rate limiting (`retry_after`) never fails over; the download
    errors and the client retries later.
-   A missing origin channel row cannot fail over: without it the
    `chat_id`, and therefore the siblings, are unknown.

Failover action: try each enabled sibling destination with the same
`chat_id` (excluding same-bot duplicates) in pool order. With the
sibling's current credential, `forwardMessage` the chunk message
within the channel, download via the returned `file_id`, and verify
byte count and SHA-256 exactly as the normal path. A sibling failure
moves to the next sibling; if none succeeds, the stream errors with
a clear message. This applies to full downloads, Range reads, and
the next-chunk prefetch alike, since all share one chunk-fetch path.

After retrieval, the forwarded copy is deleted best-effort with the
sibling bot. Bots without delete permission leave the copy visible
in the channel; that is accepted, and granting delete permission
removes the residue. At least one sibling bot must survive and
remain an admin of the channel for failover to work.

## 10. File deletion and background cleanup

### 10.1 Logical deletion

`DELETE /api/files/{file_id}`:

1.  Authenticate and authorize `files:delete`.
2.  Conditionally transition `active -> deleting`.
3.  Create a durable cleanup job and one cleanup item per Telegram
    message.
4.  Commit the file state and job records together.
5.  Return `202 Accepted` with `cleanup_job_id` and `status: deleting`.

Normal listing and download endpoints must exclude `deleting` and
`deleted` files.

### 10.2 Cleanup worker

A scheduled Worker claims due jobs using leases and conditional updates.
Each item is processed independently:

-   `deleted`: Telegram confirms deletion.
-   `unavailable`: deletion is no longer possible or the
    message/credential is permanently inaccessible.
-   `retry_wait`: transient error; retry after a bounded delay.
-   `failed`: terminal error requiring operator attention.

Use bounded batches, per-bot rate limiting, retry caps, exponential
backoff with jitter, and lease expiration. A job may end as `completed`,
`partial`, or `failed`. Re-running a job must be safe.

Telegram message deletion rules are not a retention guarantee. The exact
Bot API behavior and channel permissions must be verified against
current Telegram documentation. Logical deletion is the product-level
guarantee; physical deletion is best-effort.

### 10.3 Orphan reconciliation

Reconciliation must handle: - Telegram accepted an upload but D1 did not
commit its chunk reference. - A cleanup worker crashed after deleting a
Telegram message but before updating D1. - A session expired while parts
were in flight. - A file was marked deleting while a download or upload
request was active. - Credential rotation or retirement occurred while
jobs were queued.

Keep enough operation metadata to reconcile uncertain Telegram side
effects. Never delete an unknown Telegram message based only on a
guessed message ID.

### 10.4 Admin file metadata and pagination

The dashboard Download tab is root-only data (full 12 scopes, like token
management) and paginated for real. `GET /api/admin/files` takes
`page`, `page_size` (1–100, dashboard uses 25), `sort`
(`name|size|uploaded`, allowlisted columns only), `dir`, `q`
(filename substring, LIKE wildcards literal), and `include_deleted`
(0/1); it returns the page plus `total` and `total_pages`, with chunk
count, bot summary, and latest cleanup job per row. Filter and sort
apply across every file server-side. The cursor `GET /api/files` that
limited tokens, MCP, and the simple page use is unchanged and carries
none of these fields.

`GET /api/files/{id}/metadata` (root only, deleted files included)
returns file facts plus the chunk map: part, size, SHA-256, bot name
and username, credential version, Telegram message id, physical chunk
and its status, and live reference count. `telegram_file_id`, chat
ids, and bot tokens are never selected. The drawer paginates chunks
client-side (50 per page); copy-as-JSON always contains the full
metadata.

The **manifest hash** is SHA-256 of one `part:sha256:size` line per
chunk, in part order, newline-joined with a trailing newline. It
identifies the exact chunk map. It is not the file's SHA-256: parts
arrive in separate requests, so the server never sees the file in
order and cannot compute that without a full re-read.

Upload sessions record `created_by_token_id` going forward
(migration 0005); older files and system uploads such as telemetry
archives have no creating token and show as unknown.

## 11. REST API contract

### 11.1 Route matrix

  -------------------------------------------------------------------------------------------------------------------
  Method            Path                                                      Auth scope            Purpose
  ----------------- --------------------------------------------------------- --------------------- -----------------
  `GET`             `/healthz`                                                Public, minimal       Liveness only

  `POST`            `/api/uploads`                                            `uploads:create`      Create upload

  `GET`             `/api/uploads/{id}`                                       `uploads:read`        Status/resume

  `POST`            `/api/uploads/{id}/complete`                              `uploads:complete`    Finalize

  `DELETE`          `/api/uploads/{id}`                                       `uploads:cancel`      Cancel

  `PUT`             `/transfer/uploads/{id}/{part}`                           Signed capability     Upload one part

  `GET`             `/api/files`                                              `files:read`          List files

  `GET`             `/api/files/{id}`                                         `files:read`          File metadata

  `GET`, `HEAD`     `/api/files/{id}/content`                                 `files:read`          Content

  `POST`            `/api/files/{id}/download-url`                            `files:download`      Mint signed
                                                                                                    download

  `GET`, `HEAD`     `/transfer/downloads/{id}`                                Signed capability     Download content

  `DELETE`          `/api/files/{id}`                                         `files:delete`        Logical delete

  `GET`             `/api/admin/files`                                        full admin            Paginated admin
                                                                                                    file list (§10.4)

  `GET`             `/api/files/{id}/metadata`                                full admin            Chunk map and
                                                                                                    metadata (§10.4)

  `GET`             `/api/cleanup-jobs/{id}`                                  `files:read`          Cleanup status

  `GET`             `/api/stats`                                              `stats:read`          Usage/health
                                                                                                    metrics

  `GET`             `/api/telemetry/events`                                   `stats:read`          Telemetry events,
                                                                                                    one UTC day (§17)

  `GET`             `/api/telemetry/summary`                                  `stats:read`          Telemetry summary,
                                                                                                    one UTC day (§17)

  `GET`             `/api/telemetry/archives`                                 `stats:read`          Telemetry archive
                                                                                                    index (§17)

  `GET`             `/api/telemetry/archives/{day}/download`                  `stats:read`          Decrypted telemetry
                                                                                                    JSONL (§17)

  `GET`             `/api/channels`                                           `channels:read`       List destinations

  `POST`            `/api/channels`                                           `channels:write`      Create
                                                                                                    destination

  `GET`             `/api/channels/{id}`                                      `channels:read`       One destination

  `GET`             `/api/channels/{id}/health`                               `channels:read`       Bot reachability
                                                                                                    (`getMe`/`getChat`)

  `PATCH`           `/api/channels/{id}`                                      `channels:write`      Update settings

  `POST`            `/api/channels/{id}/credentials`                          `credentials:write`   Rotate/add
                                                                                                    credential

  `POST`            `/api/channels/{id}/credentials/{credential_id}/retire`   `credentials:write`   Retire credential

  `DELETE`          `/api/channels/{id}`                                      `channels:delete`     Disable
                                                                                                    destination

  `GET`             `/api/me`                                          any valid token      Calling token name + scopes

  `GET`             `/api/tokens`                                      full admin           List API tokens

  `POST`            `/api/tokens`                                      full admin           Create token (preset/scopes)

  `DELETE`          `/api/tokens/{id}`                                 full admin           Revoke token

  `GET`             `/`                                                Public HTML          Simple upload/download page
                                                                                            (token entered in page)

  `GET`             `/dashboard`                                       Public HTML          Admin dashboard

  `GET`             `/admin`                                           —                    302 to /dashboard

  `POST`            `/mcp`                                                    scoped bearer     MCP Streamable HTTP
                                                                                                    (§15)
  `GET`, `DELETE`   `/mcp`                                                    —                     `405` (stateless,
                                                                                                    POST-only)
  -------------------------------------------------------------------------------------------------------------------

### 11.2 Response and error conventions

Use JSON for management endpoints and `application/octet-stream` for
chunk transfer. Return a stable error envelope:

``` json
{
  "error": {
    "code": "conflict",
    "message": "This part was already uploaded with different content.",
    "request_id": "req_..."
  }
}
```

Recommended status mapping:

  Status          Meaning
  --------------- ------------------------------------------------
  `400`           Malformed request
  `401`           Missing/invalid authentication
  `403`           Authenticated but insufficient scope
  `404`           Resource not found or not visible
  `409`           Idempotency/content/state conflict
  `413`           Request or file too large
  `416`           Unsatisfiable byte range
  `422`           Semantically invalid request
  `429`           Rate limited
  `500`           Unexpected internal error
  `502` / `503`   Upstream Telegram or temporary service failure

Do not expose raw Telegram API error bodies. Map them to stable internal
codes and retain sanitized diagnostic context.

### 11.3 Channel payloads

Create destination (`name` is optional — when blank, the bot's username
from `getMe` is used as the destination name):

``` json
{
  "name": "archive-primary",
  "chat_id": "-1001234567890",
  "bot_token": "REDACTED",
  "priority": 100,
  "enabled": true
}
```

The service validates the chat ID format first (a numeric Telegram ID
or a @username — an internal `ch_…` ID is rejected with a 400),
validates the token with `getMe`, validates bot access to the channel,
creates or resolves the bot identity, stores a new encrypted credential
version, and returns safe metadata. A Telegram failure is mapped by
kind (not found → 400, bad token → 401, no access → 403, rate-limited
→ 429, Telegram unavailable → 502) instead of a generic 500.

Update destination settings without changing credential identity:

``` json
{
  "name": "archive-primary-2",
  "chat_id": "-1001234567890",
  "priority": 50,
  "enabled": true
}
```

A rename keeps the same bot identity and credential. Changing
`chat_id` is verified with `getChat` using the current credential
before it is saved, so a bad chat ID never replaces a working one.

Credential rotation should use a dedicated endpoint and produce a new
credential version. Do not overload generic PATCH semantics in a way
that silently changes the bot identity.

## 12. Authentication and authorization

### 12.1 API tokens

-   Generate high-entropy random bearer tokens.
-   Show the plaintext token only once at creation.
-   Store only a one-way cryptographic hash (SHA-256 is acceptable for
    high-entropy random tokens; use a keyed hash if the threat model
    requires it).
-   Compare candidate hashes safely.
-   Support expiration, revocation, scopes, and last-used metadata.
-   Never store the raw token in D1 or logs.
-   Use separate tokens for agents, clients, and administrators.

Token management is implemented, with no `tokens:write` scope:
`GET`/`POST /api/tokens` and `DELETE /api/tokens/{id}` require the
full 12-scope set, so existing admin tokens keep working and a
limited token can never escalate. Creation takes a preset — Admin
(all 12), Files (uploads + `files:read`/`download`/`delete`), Upload
& download (the same minus `files:delete`), Read only
(`files:read`/`download`) — or an explicit scope list, an optional
expiry, and an optional user-chosen value for a memorable password
(printable, no spaces or quotes; a duplicate is a clean `409`).
Plaintext is returned exactly once and never appears in listings or
telemetry. Revocation refuses the last remaining live admin token
and the token making the request, so the only way back is never
hand-written SQL. The first token is still inserted directly into
D1 (README); everything after that is Settings → Tokens.
`GET /api/me` returns any valid token's name and scopes, which is how
the simple page at `/` adapts: Delete only exists with
`files:delete`, and it never calls `/api/channels` or `/api/stats`.

### 12.2 Scopes

Minimum scopes:

``` text
uploads:create
uploads:read
uploads:complete
uploads:cancel
files:read
files:download
files:delete
channels:read
channels:write
channels:delete
credentials:write
stats:read
```

MCP tools must enforce the same scopes as their REST equivalents. Tool
visibility is not authorization.

### 12.3 Signed transfer capabilities

Signed upload/download capabilities: - Use HMAC-SHA-256 with a dedicated
secret. - Include version, subject/resource ID, operation scope, expiry,
and method constraints. - Use short configurable TTLs. - Be bound to one
upload or file. - Be rejected after expiry or resource state
transition. - Support key rotation with a key identifier and a
controlled overlap window. - Never be accepted as a management
credential.

Use canonical encoding and constant-time MAC verification. Prevent
replay where required by state and idempotency checks; signed URLs alone
do not make an operation one-time.

## 13. Credential encryption and key management

Use AES-256-GCM through Web Crypto:

-   32-byte master encryption key.
-   Fresh cryptographically random 12-byte nonce for each encryption.
-   Store ciphertext, nonce, and key version.
-   Bind ciphertext to context using additional authenticated data
    (AAD), for example `credential_id | bot_identity_id | version`.
-   Reject authentication-tag failures; never fall back to plaintext.
-   Keep encryption keys in Worker secrets, never in D1 or source
    control.
-   Do not reuse a nonce with the same key.
-   Include a documented key-rotation/re-encryption procedure.
-   Keep an encrypted backup of the key under the operator's control.

A key identifier/version allows future key rotation. During migration,
decrypt with the old key and re-encrypt with the new key in bounded
batches, then verify all rows before retiring the old key. Losing the
master key makes stored Telegram credentials unrecoverable.

Worker secrets are deployment configuration and cannot be dynamically
written by application code. Runtime-managed bot credentials therefore
live encrypted in D1.

## 14. Telegram client and retry policy

Create one typed Telegram client abstraction. It must:

-   Build Bot API requests without exposing token-bearing URLs to logs.
-   Parse Telegram's `ok`, `result`, `description`, `error_code`, and
    `parameters.retry_after` responses.
-   Classify errors into transient, rate-limited, authentication,
    permission, invalid-resource, and permanent categories.
-   Respect `retry_after`.
-   Use bounded exponential backoff with jitter for transient errors.
-   Apply per-bot concurrency/rate limits.
-   Set request timeouts and cancellation signals.
-   Validate Telegram response fields before persistence.
-   Keep Telegram's internal file URL server-side.
-   Avoid retrying an upload blindly after an ambiguous timeout;
    reconcile the uncertain operation first.

Do not hard-code operational assumptions about Telegram limits in
multiple modules. Centralize them in validated configuration and
deployment documentation.

## 15. MCP contract

> **Status: implemented.** Stateless Streamable HTTP at `POST /mcp`
> over the same services as REST, using the official MCP TypeScript
> SDK server package. A fresh server and transport are created per
> request; responses are JSON (`enableJsonResponse`), there is no
> session ID, and `GET`/`DELETE /mcp` return `405` with
> `Allow: POST, OPTIONS`. `OPTIONS` answers CORS preflight for
> browser MCP clients.

Every `POST /mcp` requires a valid scoped bearer token, including
`initialize` and `tools/list`; missing/invalid auth is HTTP `401`
with `WWW-Authenticate: Bearer` and a safe JSON-RPC error. POST
bodies are bounded to 64 KiB before SDK parsing (metadata only; the
largest input is a bot token). `tools/list` only shows tools the
token's scopes allow; visibility is not authorization, and every
handler enforces its scope again. Scope failures and service
failures return MCP `isError` results with a safe stable
`{error: {code, message}}`; protocol failures (unknown tool, parse
errors) remain JSON-RPC errors. Bot tokens and bearer tokens are
never returned, echoed in errors, or logged; JSON-RPC bodies and
arguments are not logged either. Telemetry records only the
method/tool name, required scope, actor token ID, and resource ID.

Client examples (placeholders only):

``` bash
claude mcp add --transport http telegram-storage https://storage.example.com/mcp \
  --header "Authorization: Bearer YOUR_SCOPED_API_TOKEN"

export TELEGRAM_STORAGE_TOKEN=YOUR_SCOPED_API_TOKEN
codex mcp add telegram-storage --url https://storage.example.com/mcp \
  --bearer-token-env-var TELEGRAM_STORAGE_TOKEN
```

### 15.1 Tool inventory

File and transfer: - `create_upload` (`uploads:create`) -
`get_upload_status` (`uploads:read`) - `complete_upload`
(`uploads:complete`) - `cancel_upload` (`uploads:cancel`) -
`list_files` (`files:read`) - `get_file_info` (`files:read`) -
`get_download_url` (`files:download`) - `delete_file`
(`files:delete`) - `get_cleanup_status` (`files:read`) -
`get_storage_stats` (`stats:read`)

Pool and credential administration: - `list_channels`
(`channels:read`) - `create_channel` (`channels:write`) -
`update_channel` (`channels:write`) - `rotate_channel_credential`
(`credentials:write`) - `retire_channel_credential`
(`credentials:write`) - `disable_channel` (`channels:delete`)

### 15.2 Tool rules

-   Every input is strict Zod validation (unknown keys rejected,
    strings/ints bounded); every tool declares an output schema and
    returns `structuredContent` plus a JSON text block.
-   Return structured, bounded metadata only. Never return binary
    content or Telegram file URLs.
-   `create_upload` / `get_upload_status` return an absolute signed
    `upload_url`, an explicit `part_url_template` with
    `{part_number}`, `part_upload_method: "PUT"`, chunk size/total,
    uploaded/missing chunks, `part_assignments`, expiry, and the
    scheduling rule: one part in flight per bot, parallelism only
    across bots. `get_download_url` returns only the absolute signed
    `download_url` and expiry. Signed URLs are returned only for the
    exact requested resource and operation, and are bearer
    credentials until they expire.
-   Enforce scopes inside tool handlers; apply the same
    service-level validation and idempotency rules as REST
    (`create_upload` accepts an `idempotency_key`).
-   Tool descriptions and annotations (`readOnlyHint`,
    `destructiveHint`, `idempotentHint`, `openWorldHint`) state
    destructive effects, Telegram external calls, signed-URL byte
    transfer, and bot-token secrecy explicitly.
-   Require administrative scopes for credential and pool mutation.
    `retire_channel_credential` validates the credential belongs to
    the named channel's bot identity before retiring.
-   Stateless request handling; no session strategy.
-   Tests cover initialize, notifications, ping, scope-filtered
    `tools/list`, unauthenticated `401`, `GET`/`DELETE` `405`, CORS
    preflight, invalid JSON, oversized bodies, unknown tools,
    invalid arguments, scope denial, structured content,
    annotations/schemas, the full signed-URL upload/download/delete
    lifecycle, channel administration with mock Telegram, secret
    redaction in outputs and telemetry, concurrent calls, and the
    official MCP client over Streamable HTTP. A second real client
    and client-disconnect behavior remain release-gate verification
    (§18.4), not claimed here.

## 16. Configuration contract

Required bindings/secrets:

  -------------------------------------------------------------------------
  Name                      Type                    Description
  ------------------------- ----------------------- -----------------------
  `DB`                      D1 binding              Metadata database

  `SIGNING_SECRET`          Worker secret           HMAC signing key or
                                                    root for versioned
                                                    signing keys

  `MASTER_ENCRYPTION_KEY`   Worker secret           32-byte AES-GCM master
                                                    key
  -------------------------------------------------------------------------

Recommended variables:

  -----------------------------------------------------------------------------------------
  Variable                                                    Default Meaning
  -------------------------------------- ---------------------------- ---------------------
  `CHUNK_SIZE`                                             `16777216` Chunk size in bytes

  `MAX_FILE_SIZE`                                       `10737418240` Maximum file size in
                                                                      bytes

  `UPLOAD_TTL_SECONDS`                                         `3600` Upload session
                                                                      lifetime

  `DOWNLOAD_TTL_SECONDS`                                        `900` Signed download
                                                                      lifetime

  `MAX_CONCURRENT_TELEGRAM_OPERATIONS`                            `2` Initial bounded
                                                                      concurrency

  `MAX_PART_RETRIES`                                              `3` Bounded retry budget

  `CLEANUP_BATCH_SIZE`                                           `25` Maximum cleanup items
                                                                      per scheduled run
  -----------------------------------------------------------------------------------------

Parse and validate all configuration at startup. Reject invalid
integers, impossible relationships, unsupported chunk sizes, missing
secrets, malformed key material, and unsafe concurrency settings.
Defaults are starting points; benchmark and tune them for the target
plan and workload.

## 17. Observability and operations

Implemented: local operational + audit telemetry. No product
analytics, no phone-home, no aggregation, sampling, rollups, debug
modes, per-route exclusions, separate audit table, or separate
retention. One uniform event shape, one code path.

### 17.1 Event capture

- One `telemetry_events` table (migration `0003_telemetry.sql`) and
  one in-memory buffer per HTTP request or cron run, flushed once,
  best-effort, via `waitUntil`/batch. A telemetry failure never
  fails a storage operation; events buffered in a Worker that dies
  before flush (or before a response stream ends) are lost.
- Every HTTP request is logged: method + route template (never the
  raw path or query string), status, duration, response bytes,
  request byte count, range presence, auth type/scope, actor token
  ID, and resource ID. The HTTP event finalizes when the response
  stream completes, disconnects, or errors.
- Every Telegram Bot API attempt is logged, including each retry
  and the file-bytes download: method, attempt number, outcome,
  sanitized error kind/code, `retry_after`, byte count, and bot
  (channel) ID.
- Every database call through the app context is logged: operation,
  SQL verb/table, a short SQL fingerprint, parameter count (never
  parameter values), duration, outcome, and row counts. The
  telemetry sink itself uses the raw binding so logging cannot
  recursively log itself.
- Events in one request share a `request_id` and carry a sequence
  number, so the dashboard can show the chronological request
  timeline across API, DB, and Telegram events.
- Audit is a filter, not separate emission: authenticated mutating
  HTTP events (actor token ID + POST/PUT/PATCH/DELETE + route +
  status). Signed transfer requests and unauthenticated requests
  are not audit events.
- Cron runs log a system event for the run outcome.

Redaction is one rule, applied everywhere: never store secrets,
authorization headers, query strings or capability tokens,
request/response bodies, database parameter values, filenames,
chat IDs, signed URLs, Telegram file IDs/paths, raw Telegram
bodies/descriptions, IP addresses, or user agents. Templates,
names, SQL fingerprints, IDs, counts, durations, and outcomes only.

### 17.2 Retention and cold archive

- Hot retention is two UTC days in D1: today and yesterday, kept
  for overlap.
- The five-minute cron archives yesterday after close (and backfills
  the oldest unarchived complete day, one bounded day per run) to
  an encrypted regular file `telemetry-YYYY-MM-DD.jsonl.gz.enc`
  uploaded through the existing storage path. Yesterday stays hot
  one extra day; hot rows are deleted only after the archive
  manifest is confirmed complete. If archiving fails or cron is
  down, rows remain until archived. An empty day archives as a
  complete manifest with no file.
- Archive format: JSONL events, gzip, then AES-256-GCM with a
  domain-separated subkey derived from `MASTER_ENCRYPTION_KEY`
  (HKDF, info `telemetry-archive-v1`), a random nonce per archive,
  and AAD bound to the day and schema version. The
  `telemetry_archives` manifest records day, file ID, status,
  row count, plaintext/ciphertext bytes, plaintext and ciphertext
  SHA-256, schema version, key version, and nonce. Archiving a day
  with a complete manifest is idempotent.
- The archive file is a regular visible, counted file. A normal
  download or signed link exposes ciphertext only. Deleting the
  archive file, losing `MASTER_ENCRYPTION_KEY`, or losing every
  bot that can read the channel makes that day's logs unreadable;
  the manifest remains.
- Older days load on demand: the dashboard Telemetry tab picks a
  UTC day and the Worker serves today/yesterday from D1 and older
  days by decrypting/decompressing the archive. Event times are
  displayed in local time. Archival is
  transparent in the UI (no hot/cold badge or archive controls).
  There is no decrypted cache and no signed URL for decrypted
  logs; the decrypted JSONL download endpoint requires
  `stats:read`, as do the events/summary/archives endpoints. The
  same event shape and filters (category, name, outcome,
  request ID, bot, audit preset) apply to hot and cold days.
- Viewing telemetry creates telemetry; the dashboard does not poll.

### 17.3 Still missing

Alerting and operational runbooks are not implemented. Runbooks
must still cover: lost/revoked bot token, bot removed from a
channel, channel deleted or inaccessible, master encryption key
rotation/loss (including telemetry archive readability), signing
key rotation, D1 migration rollback/forward-fix, cleanup backlog
recovery, orphan message reconciliation, and Telegram Bot API
outage or rate limiting. Alert on sustained upload/download
failures, cleanup backlog growth, repeated credential failures,
and exhausted pool candidates once an alerting channel exists.

## 18. Testing strategy and release gates

### 18.1 Unit tests

-   Chunk-count and expected-length math, including final partial chunk.
-   Range parsing, normalization, suffix ranges, malformed and
    multi-range rejection.
-   Weighted round-robin striping distribution (equal and weighted).
-   Routing snapshot behavior after pool changes.
-   Mid-upload re-placement and candidate failure behavior.
-   SHA-256 verification.
-   HMAC signing, expiry, scope, method, and tamper rejection.
-   AES-256-GCM round trips, wrong key, modified ciphertext, nonce
    generation, and AAD mismatch.
-   Telegram error classification and retry-after handling.
-   Filename/header sanitization.

### 18.2 Integration tests

Use a deterministic mock Telegram Bot API to test: - `getMe` identity
validation and channel permission validation. - Multiple bots and
channels. - Credential rotation without changing historical chunk
origin. - Explicit channel selection. - Striped placement and
mid-upload re-placement. - Concurrent duplicate part uploads. - Telegram accepted / D1
write failed recovery. - Resume after Worker termination. - Completion
transaction and repeated completion. - Per-chunk-origin download and
deletion. - Range reads spanning chunk boundaries. - Logical deletion
and asynchronous cleanup retries. - MCP scope enforcement and REST/MCP
service parity.

### 18.3 End-to-end tests

Against a dedicated Telegram test channel and a non-production
Cloudflare environment:

-   Upload a multi-chunk file.
-   Interrupt and resume the upload.
-   Compare downloaded bytes and SHA-256 with the source.
-   Read a range contained in one chunk and a range spanning multiple
    chunks.
-   Trigger mid-upload bot failure and re-placement.
-   Rotate a credential and verify historical reads still use the
    original credential version.
-   Delete a file and observe cleanup job completion/partial status.
-   Verify no secret appears in responses, logs, traces, or MCP output.

### 18.4 Production release gates

Do not call the service production-ready until all of the following are
true:

-   D1 migrations are reproducible and tested.
-   Unit, integration, and end-to-end suites pass.
-   Telegram limits are verified for the exact Bot API endpoint.
-   Worker request-size, memory, CPU, subrequest, and concurrency
    constraints are load-tested on the target Cloudflare plan.
-   Uploads are recoverable after ambiguous Telegram/D1 failures.
-   Historical credential references survive rotation and channel
    disablement.
-   Signed capabilities are scoped, expiring, and redacted from logs.
-   Cleanup is durable, bounded, and idempotent.
-   Backup/restore and encryption-key recovery procedures are documented
    and tested.
-   Monitoring, alerts, and operational runbooks exist.
-   License and data-retention policy have been selected by the
    repository owner.

## 19. References

-   Telegram Bot API: https://core.telegram.org/bots/api
-   Cloudflare Workers: https://developers.cloudflare.com/workers/
-   Cloudflare D1: https://developers.cloudflare.com/d1/
-   Cloudflare Cron Triggers:
    https://developers.cloudflare.com/workers/configuration/cron-triggers/
-   Cloudflare Queues: https://developers.cloudflare.com/queues/
-   Model Context Protocol specification:
    https://modelcontextprotocol.io/specification
