# System design — Telegram Cloud Storage

**In one line:** a Cloudflare Worker turns a pool of Telegram bots
and one private channel into a file-storage API, with D1 holding
the map and Telegram holding the bytes.

The headings are the design: metadata/data plane separation,
multipart striping, content-addressed deduplication, client-bounded
concurrency, sibling failover, conditional SQL plus compensating
actions, derived reference counting, capability authorization, and
hot/cold telemetry — each named with the place it stops being the
textbook pattern. This is the *why*. Contracts, schemas, and state
machines: [TECHNICAL.md](./TECHNICAL.md). Trust boundaries:
[SECURITY.md](./SECURITY.md). Installation: [docs/SETUP.md](docs/SETUP.md).

> **Honesty box.** Personal, self-hosted, single-copy storage.
> No replication, no file-content encryption, no measured
> throughput, no verified Cloudflare free tier. Numbers below are
> arithmetic from the code's defaults unless labelled otherwise.

## 1. Requirements: single operator, single copy, no server

Store files too large for one Bot API call, behind one stable API,
without running a server or renting object storage — and survive
any single bot dying.

| In scope | Out of scope |
|---|---|
| Personal storage, one operator, a few trusted owners | Hostile multi-tenancy, sign-up, billing |
| Browser pages, REST, MCP for AI agents | Sync clients, FUSE, S3 compatibility |
| Hosted Bot API, bots only | MTProto, Telegram user sessions |
| Cloudflare Worker + D1, cron cleanup | A VPS, a queue service, R2/S3 |
| Dedup, Range streaming, resumable uploads | Replication, sharing, quotas, transfer |

That scope drives everything: owners are isolated by this API, not
by Telegram (§7), and distributed rate limiting, key rotation, and
alerting are documented decisions for one operator, not oversights
([TECHNICAL.md](./TECHNICAL.md) §9.3, §13.1, §18.4).

Functional core: uploads up to 10 GiB by default, in parts,
resumable within the session TTL (zero-byte files rejected); whole
files or one HTTP `Range`; list, inspect, delete; short-lived
signed links; identical chunks reused; a dead bot survivable if a
sibling lives; the same services over REST and MCP (bytes never
move through MCP, only signed URLs); every token scoped, every
token's files scoped to its owner.

| Quality | Means here | Does **not** mean |
|---|---|---|
| Durability | One Telegram message per chunk; D1 holds the only chunk maps | Replication or a durability SLA |
| Integrity | SHA-256 + size verified per chunk before a download emits it | A whole-file hash, or repair (§6) |
| Availability | Bot failover on upload and download | Surviving Telegram, Cloudflare, or channel loss |
| Consistency | Races settled by conditional SQL, not check-then-write | A transaction spanning Telegram and D1 |
| Cost | No server, no per-GB storage bill from this design | "Free" or "unlimited" — plan limits unverified (§12) |
| Operability | Local telemetry, cron cleanup, inspectable chunk maps | Alerting, health polling, rehearsed restore |

## 2. Metadata/data plane separation: D1 is the map, Telegram is the bytes

**Diagram — metadata/data plane: one Worker, D1 coordination, single-copy Telegram channel**

<img src="docs/diagrams/architecture.png" width="520" alt="Architecture: browser, API and MCP clients call one Cloudflare Worker, which keeps metadata in D1 and stores chunk messages through a pool of Telegram bots in one private channel; cron runs cleanup">

*One Worker, one database, one channel. Every interesting problem
is at the Telegram/D1 seam, where no shared transaction exists.*

- **Worker** — auth, placement, dedup, streaming, both web pages,
  MCP, the `*/5` cron. REST and MCP call the same services, so
  ownership and scope rules exist once.
- **D1 (metadata plane)** — all metadata and all coordination. No
  queue, no lock service: conditional SQL statements are the locks (§8).
- **Telegram (data plane)** — dumb, durable-enough byte storage.
  Chunks are documents with opaque random names: no filename, no
  part grouping. Telegram knows nothing about files.
- **Clients** — schedule upload concurrency (one part per bot).
  The server accepts more; §5 says why that is accepted.

Lose D1 and the channel is anonymous documents; lose the channel
and D1 is a map to nothing. Neither plane can rebuild the other.

### 2.1 Logical vs physical chunks: the load-bearing entity split

**Diagram — entities: owners/tokens, logical files, shared physical chunks, bot pool**

<img src="docs/diagrams/entities.png" width="520" alt="Entities: owners and tokens, files and logical chunks, physical chunks, upload sessions, bots and channels">

*Many files can point at one stored message. Schema map:
[TECHNICAL.md](./TECHNICAL.md#7-d1-schema) §7.*

| Entity | One row is… |
|---|---|
| Owner / API token | An identity; a scoped bearer credential belonging to one owner (hash only) |
| File / logical chunk | An immutable published file; part *i* of it, with recorded origin |
| Physical chunk | One confirmed Telegram document: content hash, origin, `live`/`retiring`/`retired` |
| Upload session | A file being assembled: candidates, part→bot assignments, accepted parts |
| Bot identity / credential / destination | A Telegram bot; one versioned encrypted token; that bot paired with a `chat_id` |
| Cleanup job / item | Durable deletion work; one chunk message to remove or spare |

API in five moves (contract: [TECHNICAL.md](./TECHNICAL.md) §11,
MCP §15): `POST /api/uploads` → session, signed part-URL template,
assignments (Idempotency-Key supported); `PUT` each part's raw
bytes to the signed capability, no bearer token; `GET
/api/uploads/{id}` → accepted/missing parts — this is resume;
`POST …/complete` → atomic publish, file ID = upload ID; `GET
/api/files/{id}/content`, or mint a signed download link.

## 3. Multipart upload, striping across bot identities, checkpoint resume

**Pattern:** S3-style multipart upload (an analogy, not S3
compatibility) striped over a pool. The download limit sizes the
part: the hosted Bot API accepts roughly 50 MB uploads but only
about 20 MB downloads, so chunks are **16 MiB by default**,
`CHUNK_SIZE` capped at 20 MiB, recorded per file.

**Diagram — data striping: parts across bot identities, one channel, no replication**

<img src="docs/diagrams/striping.png" width="520" alt="Striping: a file split into 16 MiB parts assigned round-robin across bots, all posting into the same private channel">

*Striping buys upload parallelism and failover. It is not
replication: striping adds no second copy.*

One bot is one rate-limit bucket and one point of failure. At
session creation, enabled destinations are ordered by a consistent
hash of the upload ID, then parts are assigned by smooth weighted
round-robin (`priority` is both virtual-node count and weight).
Assignments are persisted, so pool changes never move a live
session's parts. Known wart: with unequal priorities the top bot
takes part 0, so single-chunk files are not hash-spread
([TECHNICAL.md](./TECHNICAL.md) §5.1).

**Checkpoint resume:** accepted parts are rows, so resume is
"ask what is missing, send only that" — within the session TTL,
which never extends (§12). **Idempotency is logical, not physical:**
an Idempotency-Key dedups session creation and repeating completion
returns the same file, but no retry makes Telegram writes
exactly-once (§8). Striping is across bot *identities* into one
channel — not disks, not failure domains.

## 4. Content-addressed deduplication, internal only, fixed offsets

**Pattern:** content-addressed storage by server-computed SHA-256 +
size, global across the instance. **Implementation:** a part whose
content key matches a `live` physical chunk with a live reference
adopts that message instead of sending a new one (§9 for the race).
**Guarantee:** a deduplicated part costs no Telegram send or storage.

Where it stops being the textbook:

- Content addressing is internal. The public API addresses files
  by ID, never by hash, and client-supplied digests are never accepted.
- Fixed-offset chunks, no content-defined chunking: inserting a
  byte at the front shifts every chunk and dedups nothing.
- No hash preflight, so bandwidth is never saved — the client
  still sends every byte to the Worker.
- Pinned uploads skip dedup; a slow concurrent race can leave two
  physical copies; `deduplicated: true` reveals that identical
  content exists somewhere on the instance.

Lifecycle diagram: [TECHNICAL.md](./TECHNICAL.md#87-chunk-deduplication) §8.7.

## 5. Bounded concurrency and buffering — client-scheduled, no global backpressure

Every request is bounded before it is trusted: JSON bodies, part
size via the signed capability, sessions per owner, chunks per
file, telemetry fields, cron items and seconds. Constants, not
config — every env var is a setup question, and these sit far above
personal use.

**Bounded buffering is per-request:** one chunk per upload request,
up to two per download (current + prefetch), plus client copies.
The file is never buffered — except telemetry archives, which
buffer a whole day (§11). Per-request bounds are not a global
memory guarantee.

**There is no global backpressure.** One part in flight per bot is
*client* scheduling; the server accepts more, and the Telegram
semaphore is per client instance, so it bounds almost nothing
across requests. Per-bot pacing is client scheduling plus
Telegram's own rate limiting. A Durable Object per bot could
enforce it server-side — deferred by decision (§13).

Parallelism is asymmetric: B bots allow up to B concurrent upload
parts, but a download streams in order with one prefetch however
many bots exist. Adding bots widens uploads and failover, not a
single download.

## 6. Random-access Range and chunk checksumming: detection, not repair

One HTTP `Range` fetches, verifies, and slices only the chunks it
intersects — media can seek without the whole file. Amplification
is the price: any slice fetches whole 16 MiB chunks it touches.
Fine for seeking, wasteful for random small reads.

Checksumming is per chunk (SHA-256 + size, verified before
emitting; no whole-file hash, because the server never sees the
file in order). A mismatch is final: with one copy there is nothing
to repair *from*, so integrity here means never serving corrupt
bytes silently, not recovering them.
[TECHNICAL.md](./TECHNICAL.md) §6.3, §9.2.

## 7. Alternate access paths: sibling failover, not replication

`file_id`s are per-bot, so a dead bot's chunks look unreachable —
unless another bot can see the messages. All bots admin the *same*
private channel, so a sibling forwards the chunk message inside
the channel, downloads via the fresh `file_id`, and best-effort
deletes the copy. Mid-upload, a hard-failed bot's unlanded parts
are re-placed across the session's remaining candidates in the same
request. A rate-limited origin bot never triggers failover — it is
retried, then surfaced, because moving load invites the same limit.
Provenance is never rewritten, so failover repeats per download
while a bot is down. Diagram and eligibility:
[TECHNICAL.md](./TECHNICAL.md#94-download-failover-via-forward-retrieval)
§5.2, §9.4.

The price: every bot can read every owner's chunks. That is the
trust boundary, not a bug to patch later ([SECURITY.md](./SECURITY.md)).

## 8. Conditional SQL and compensating actions: saga-like, no cross-system transaction

Telegram side effects and D1 writes are never one transaction, and
there is no saga engine. The design narrows the damage instead:

- **Publish is atomic.** Completion claims the session by a
  status+version conditional update — compare-and-swap *semantics*
  in SQL, not a literal CAS instruction — validates every part,
  then writes file + chunk map in one D1 batch. Readers see no file
  or the whole file. A session stranded in `finalizing` is
  re-claimable by completion alone, so cancel/expire cannot steal it.
- **Every race has one winner.** Complete/cancel/expire, delete,
  chunk reuse/retirement, cleanup claims: conditional updates or
  atomic batches, never check-then-write. SQLite runs each
  statement atomically; that, not isolation theatre, is the mechanism.
- **Compensating action for known messages.** If Telegram accepted
  a chunk but recording it failed, that message is queued for
  deletion and the client retries. Eventual consistency, with the
  cleanup queue as the compensation log.
- **Ambiguous sends are accepted orphans.** If `sendDocument`
  succeeded but the response was lost, nothing reconciles it — the
  Bot API cannot list channel history anyway. Decided won't-fix
  ([TECHNICAL.md](./TECHNICAL.md) §10.3).

### 8.1 Idempotent provisioning, not a controller

The setup wizard (beta) is reconciliation you run, not a loop that
runs itself: rerunning resumes an interrupted install and merges
into its generated config instead of rewriting it. Nothing watches
for drift afterwards ([docs/SETUP.md](docs/SETUP.md)).

## 9. Derived reference counting and asynchronous garbage collection

**Pattern:** reference-counting semantics with no counters. A live
reference is a *row* — a `file_chunks` row of an active file, or a
staging part of a live session — so there is no count to drift.

**Implementation:** reuse is one conditional insert selecting a
`live` physical chunk that still has a live reference; retirement
is one conditional `UPDATE` claiming `live → retiring` only with
no live reference. Exactly one side wins
([TECHNICAL.md](./TECHNICAL.md) §8.7, §10.2).

**Guarantee:** cleanup can never delete a chunk a concurrent upload
just adopted, and a shared chunk is never eligible while a live
reference remains. **Limitation:** GC covers known unreferenced
objects only, and physical deletion is asynchronous, slow, and
best effort — leases, bounded retries, requeue so one exhausted
item cannot strand the rest. Deletion mirrors publish: `active →
deleting` plus the cleanup job in one step, file invisible
immediately, messages removed when they are removed. Orphaned
ambiguous sends (§8) are outside the collector's knowledge forever.

## 10. Capability-based authorization: signed URLs, no revocation list

Two credential kinds, on purpose: scoped bearer tokens for the API,
short-lived HMAC capabilities for byte transfer — so an MCP agent
can hand a part URL to anything without handing over a token. A
capability binds subject (one session or file), scope, methods,
expiry, and for uploads max part size; read scopes never mint write
credentials.

The textbook caveat applies in full: bearer capabilities with no
revocation list. The revocation story is short TTLs, deleting the
file or cancelling the session (both checked at use), or rotating
the signing secret — which nukes every outstanding capability at
once. [TECHNICAL.md](./TECHNICAL.md) §12.3, [SECURITY.md](./SECURITY.md).

## 11. Hot/cold telemetry tiering: D1 days, encrypted Telegram archives

Local only, no phone-home. Hot tier: today and yesterday (UTC) as
D1 rows, queryable. Cold tier: older complete days as gzip JSONL,
AES-256-GCM encrypted, stored through the normal upload path as
system-owned files — the storage system archiving its own logs into
itself, with the obvious corollary that losing the master key, the
archive, or every usable bot loses that day. Root-only throughout,
because events name every owner's activity; capture is best-effort
and events can be lost. Reading a cold day buffers and decrypts the
whole day — the one whole-file buffer in the codebase (§5).
[TECHNICAL.md](./TECHNICAL.md) §17.

## 12. Capacity arithmetic, assumptions labelled, no benchmarks

**Nothing here is measured:** no load test has been run, so there
is no throughput, latency, or bot count at which Telegram
rate-limits this workload. Defaults, all-unique content:

| File | Chunks | Upload requests | Telegram calls, full download |
|---|---:|---:|---:|
| 16 MiB | 1 | 1 PUT + create/complete | 2 |
| 100 MiB | 7 | 7 PUTs + create/complete | 14 |
| 1 GiB | 64 | 64 PUTs + create/complete | 128 |
| 10 GiB (default max) | 640 | 640 PUTs + create/complete | 1,280 |

- A happy-path chunk download is `getFile` plus the byte fetch —
  2 calls, all inside **one** Worker request for a full download.
  Whether 640 chunks fit a given Cloudflare plan's subrequest, CPU,
  and duration limits is untested.
- **D1 rows per published file:** 1 file + N logical chunks + up to
  N physical chunks + the completed session row (staging rows are
  deleted at publish). A unique 10 GiB file ≈ 1,282 rows; a fully
  deduplicated copy adds 642 and no Telegram messages. Deletion
  adds 1 cleanup job + N items. Telemetry rows are extra.
- **The TTL is a throughput floor.** Sessions live 3,600 s by
  default and never extend, so a 10 GiB upload must average
  ≈2.8 MiB/s end to end or start over. Raise
  `UPLOAD_TTL_SECONDS` (max 86,400) for slow links.
- **Cleanup is deliberately slow.** Cron every 5 minutes, at most
  50 items or 25 seconds per run: deleting 640 unique chunks takes
  at least 13 runs, roughly an hour, longer on retries.

Ceilings, plainly: budgets in code (4,096 chunks per file, 32 live
sessions per owner, bounded bodies and cron work), then Telegram
rate limits and Cloudflare plan limits, neither load-tested here.
**Cloudflare free-tier compatibility is unverified** — hashing and
streaming 16 MiB chunks may hit free-plan CPU or subrequest limits.
Treat any capacity beyond the table as a hypothesis.

## 13. Alternatives and trade-offs

| Alternative | Wins | Loses | Verdict |
|---|---|---|---|
| R2 / S3 | Real object storage: presigned direct transfer, provider durability, no chunking games | A storage bill and another account — the thing this project exists to avoid | Right answer for most people; not this project |
| MTProto / user session | Larger Telegram limits, one account | A user session is a full-account credential; heavy runtime, poor fit for Workers | Rejected: bots are revocable, scoped, boring |
| Single bot | Far simpler: no placement, no failover | One rate-limit bucket, one token between you and your files | Supported to start; the pool is the point |
| VPS (+ local Bot API server) | Full control, possibly higher Bot API limits, no Worker ceilings | Patching, uptime, and a monthly bill, forever | Rejected: serverless is a feature here |
| Durable Object per bot | True server-side per-bot concurrency and pacing | Coordination state, cost, and complexity for one operator | Deferred by decision; revisit if multi-operator |
| Per-owner channels / encrypted chunks | Real tenant isolation | Kills sibling failover and global dedup; key lives in the same Worker | The price of hostile multi-tenancy, which is out of scope |

Smaller calls, same flavour: `localStorage` bearer tokens instead
of cookie sessions (a login service for a bearer-only API), manual
key rotation (a leaked master key means revoking bot tokens at
BotFather anyway), and no health polling (failure is discovered
per operation, where it can be acted on).

## 14. Limitations and validation gaps

Read this section as the spec, not the fine print.

- **Single copy.** Every bot dead, channel deleted, or D1 lost =
  data gone. Keep independent backups of irreplaceable data.
- **Chunks are not encrypted.** A private channel and opaque names
  are the protection; anyone who can read the channel, or holds a
  bot token, can read bytes. Encrypt before uploading if that
  matters. Bot tokens and telemetry archives *are* encrypted.
- **Unmeasured.** No load test, no throughput number, no verified
  free tier, no fresh-account setup run. §12 is arithmetic.
- **Download shape.** In-order plus one prefetch; a full 10 GiB
  download is ~1,280 Telegram calls in one Worker request, and a
  mid-stream chunk failure errors a stream whose headers already
  went out.
- **Slow, best-effort deletion.** Roughly an hour for a max-size
  file at best; `unavailable` items may leave messages in the
  channel; ambiguous sends orphan messages permanently.
- **No rotation tooling.** One master key, one signing secret,
  both manual and breaking to change.
- **Beta operations.** Backup/restore documented, not rehearsed;
  no alerting or runbooks; MCP verified with the official client
  in tests, a second real client and mid-call disconnects are not.
- **Telegram's rules apply.** Rate limits, permissions, and
  availability are upstream facts, and mock tests assume Bot API
  behaviour that live use has only partly proven.

Release gates that would close these gaps:
[TECHNICAL.md](./TECHNICAL.md) §18.4.
