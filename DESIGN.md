# System design — Telegram Cloud Storage

**In one line:** a Cloudflare Worker turns a pool of Telegram bots
and one private channel into a file-storage API, with D1 holding
the map and Telegram holding the bytes.

This is the *why*. Exact contracts, schemas, and state machines are
in [TECHNICAL.md](./TECHNICAL.md); trust boundaries are in
[SECURITY.md](./SECURITY.md); installation is in
[docs/SETUP.md](docs/SETUP.md).

> **Honesty box.** Personal, self-hosted, single-copy storage.
> No replication, no file-content encryption, no measured
> throughput, no verified Cloudflare free tier. Numbers below are
> arithmetic from the code's defaults unless labelled otherwise.

## 1. Problem and scope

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

The scope decision drives everything else. Owners are isolated by
this API, not by Telegram (§6.2), and several "missing" systems —
distributed rate limiting, key rotation, alerting — are documented
decisions for a single-operator instance, not oversights
([TECHNICAL.md](./TECHNICAL.md) §9.3, §13.1, §18.4).

## 2. Requirements

### Functional

- Upload up to 10 GiB by default, in parts, resumable within the
  session TTL; zero-byte files are rejected.
- Download whole files or one HTTP `Range`, so media can seek.
- List, inspect, and delete files; mint short-lived signed links.
- Reuse identical chunks instead of storing them twice.
- Keep working when a bot fails, if a sibling bot survives.
- Serve the same services over REST and MCP; bytes never move
  through MCP, only signed URLs do.
- Scope every token, and every token's files to its owner.

### Non-functional

| Quality | What it means here | What it does **not** mean |
|---|---|---|
| Durability | One Telegram message per chunk; D1 holds the only chunk maps | Replication or a durability SLA |
| Integrity | SHA-256 + size verified per chunk before a download emits it | A whole-file hash (the server never sees the file in order) |
| Availability | Bot failover on upload and download | Surviving Telegram, Cloudflare, or channel loss |
| Consistency | Races settled by conditional SQL, not check-then-write | A transaction spanning Telegram and D1 — impossible here |
| Cost | No server, no per-GB storage bill from this design | "Free" or "unlimited" — plan limits are unverified (§3) |
| Operability | Local telemetry, cron cleanup, inspectable chunk maps | Alerting, health polling, rehearsed restore |

## 3. Capacity model

Assumptions and arithmetic only. **Nothing here is a benchmark:**
no load test has been run, so there is no measured throughput,
latency, or bot count at which Telegram rate-limits this workload.

### The one number everything follows from

The hosted Bot API accepts roughly 50 MB uploads but only about
20 MB downloads. A chunk you cannot download is worthless, so the
download limit sizes the chunk: **16 MiB by default**
(16,777,216 bytes), `CHUNK_SIZE` capped at 20 MiB in code. Chunk
size is recorded per file, so changing it affects new uploads only.

### Arithmetic (defaults, all-unique content)

| File | Chunks | Upload requests | Telegram calls, full download |
|---|---:|---:|---:|
| 16 MiB | 1 | 1 PUT + create/complete | 2 |
| 100 MiB | 7 | 7 PUTs + create/complete | 14 |
| 1 GiB | 64 | 64 PUTs + create/complete | 128 |
| 10 GiB (default max) | 640 | 640 PUTs + create/complete | 1,280 |

- A happy-path chunk download is `getFile` plus the byte fetch —
  2 Telegram calls, all inside **one** Worker request for a full
  download. Whether a 640-chunk download fits a given Cloudflare
  plan's subrequest, CPU, and duration limits is untested.
- A non-deduplicated part is one `sendDocument`. Dedup skips that
  send, but not the upload: there is no hash preflight, so the
  client still sends every byte to the Worker.
- **D1 rows per published file:** 1 file + N logical chunks + up to
  N physical chunks + the completed session row (staging rows are
  deleted at publish). A unique 10 GiB file ≈ 1,282 rows; a fully
  deduplicated copy adds 642 and no Telegram messages. Deletion
  adds 1 cleanup job + N items. Telemetry rows are extra.
- **Parallelism is asymmetric.** Upload: one part in flight per
  bot, scheduled by the *client* — B bots, up to B concurrent
  parts, nothing server-side enforces it. Download: chunks stream
  in order with one prefetch, however many bots exist. Adding bots
  widens uploads and failover, not a single download.
- **The TTL is a throughput floor.** Sessions live 3,600 s by
  default and never extend, so a 10 GiB upload must average
  ≈2.8 MiB/s end to end or start over. Raise
  `UPLOAD_TTL_SECONDS` (max 86,400) for slow links.
- **Cleanup is deliberately slow.** Cron every 5 minutes, at most
  50 items or 25 seconds per run: deleting 640 unique chunks takes
  at least 13 runs, roughly an hour, longer on retries. The file
  is invisible immediately; the messages go when they go.
- **Range read amplification:** any slice fetches whole 16 MiB
  chunks it touches. Fine for media seeking, wasteful for random
  small reads.
- **Memory:** one chunk per upload request, up to two per download,
  plus client copies. The file is never buffered — except telemetry
  archives, which buffer a whole day.

### Ceilings, stated plainly

Budgets in code: 4,096 chunks per file, 32 live upload sessions
per owner, bounded bodies and cron work. Above those sit Telegram
rate limits and Cloudflare plan limits, neither load-tested here.
**Cloudflare free-tier compatibility is unverified** — hashing and
streaming 16 MiB chunks may hit free-plan CPU or subrequest limits.
Treat any capacity beyond the table above as a hypothesis.

## 4. Core entities and API

<img src="docs/diagrams/entities.png" width="520" alt="Entities: owners and tokens, files and logical chunks, physical chunks, upload sessions, bots and channels">

*Logical vs physical chunk is the load-bearing split: many files
can point at one stored message. Schema map:
[TECHNICAL.md](./TECHNICAL.md#7-d1-schema) §7.*

| Entity | One row is… |
|---|---|
| Owner / API token | An identity; a scoped bearer credential belonging to one owner (hash only) |
| File / logical chunk | An immutable published file; part *i* of it, with recorded origin |
| Physical chunk | One confirmed Telegram document: content hash, origin, `live`/`retiring`/`retired` |
| Upload session | A file being assembled: candidates, part→bot assignments, accepted parts |
| Bot identity / credential / destination | A Telegram bot; one versioned encrypted token; that bot paired with a `chat_id` |
| Cleanup job / item | Durable deletion work; one chunk message to remove or spare |

API shape, in five moves (full contract:
[TECHNICAL.md](./TECHNICAL.md) §11, MCP §15):

1. `POST /api/uploads` → session, signed part-URL template,
   part assignments. Idempotency-Key supported.
2. `PUT` each part's raw bytes to the signed capability — no
   bearer token, so an MCP agent can hand the URL to anything.
3. `GET /api/uploads/{id}` → accepted/missing parts. This is resume.
4. `POST /api/uploads/{id}/complete` → atomic publish; file ID =
   upload ID.
5. `GET /api/files/{id}/content`, or mint a signed download link.

Two credential kinds, on purpose: scoped bearer tokens for the API,
short-lived HMAC capabilities bound to one session or file for
byte transfer. Read scopes never mint write credentials.

## 5. Architecture

<img src="docs/diagrams/architecture.png" width="520" alt="Architecture: browser, API and MCP clients call one Cloudflare Worker, which keeps metadata in D1 and stores chunk messages through a pool of Telegram bots in one private channel; cron runs cleanup">

*One Worker, one database, one channel. Every interesting problem
is at the Telegram/D1 seam, where no shared transaction exists.*

- **Worker** — auth, placement, dedup, streaming, both web pages,
  MCP, and the `*/5` cron. REST and MCP call the same services, so
  ownership and scope rules exist once.
- **D1** — all metadata and all coordination. No queue, no lock
  service: conditional SQL statements are the locks (§6.4).
- **Telegram** — dumb, durable-enough byte storage. Chunks are
  documents with opaque random names: no filename, no part grouping.
- **Clients** — schedule upload concurrency (one part per bot).
  The server accepts more; see §7 for why that is accepted.

Upload and download flows, step by step:
[TECHNICAL.md](./TECHNICAL.md#8-uploads) §8–§9.

## 6. Deep dives

### 6.1 Striping — why a bot pool at all?

<img src="docs/diagrams/striping.png" width="520" alt="Striping: a file split into 16 MiB parts assigned round-robin across bots, all posting into the same private channel">

*Striping buys upload parallelism and failover. It is not
replication: striping adds no second copy.*

One bot is one rate-limit bucket and one point of failure. At
session creation, enabled destinations are ordered by a consistent
hash of the upload ID, then parts are assigned by smooth weighted
round-robin (`priority` is both virtual-node count and weight).
Assignments are persisted, so pool changes never move a live
session's parts, and a resuming client is told exactly who takes
what. Known wart: with unequal priorities the top bot takes part 0,
so single-chunk files are not hash-spread
([TECHNICAL.md](./TECHNICAL.md) §5.1).

### 6.2 Failover — the shared channel is the trick

`file_id`s are per-bot, so a dead bot's chunks look unreachable —
unless another bot can see the messages. All bots admin the *same*
private channel, so a sibling forwards the chunk message inside
the channel, downloads via the fresh `file_id`, and best-effort
deletes the copy. Mid-upload, a hard-failed bot's unlanded parts
are re-placed across the session's remaining candidates in the same
request. A rate-limited origin bot never triggers failover — it is
retried, then surfaced, because moving load invites the same limit.
Provenance is never rewritten, so failover repeats per download
while a bot is down. Diagram and eligibility rules:
[TECHNICAL.md](./TECHNICAL.md#94-download-failover-via-forward-retrieval)
§5.2, §9.4.

The price: every bot can read every owner's chunks. That is the
trust boundary, not a bug to patch later ([SECURITY.md](./SECURITY.md)).

### 6.3 Deduplication — no reference counters

Content key is server-computed SHA-256 + size, global across the
instance. A live reference is a *row* — an active file chunk or a
live session's staging part — never a counter that can drift.
Reuse is one conditional insert selecting a `live` physical chunk
that still has a live reference; retirement claims
`live → retiring` only with no live reference. Exactly one side
wins, so cleanup can never delete a chunk a concurrent upload just
adopted. Lifecycle diagram:
[TECHNICAL.md](./TECHNICAL.md#87-chunk-deduplication) §8.7, §10.2.

Honest edges: fixed-offset chunks, so inserting a byte at the front
of a file shifts every chunk and dedups nothing (no content-defined
chunking); no preflight, so bandwidth is never saved, only Telegram
sends and storage; pinned uploads skip dedup; a slow concurrent
race can leave two physical copies; and a `deduplicated: true`
response reveals that identical content exists somewhere on the
instance.

### 6.4 Consistency — CAS where transactions cannot go

Telegram side effects and D1 writes are never one transaction.
The design narrows the damage instead of pretending otherwise:

- **Publish is atomic.** Completion claims the session by
  status+version compare-and-swap, validates every part, then
  writes file + chunk map in one D1 batch. Readers see no file or
  the whole file. Repeating completion returns the same file; a
  session stranded in `finalizing` is re-claimable by completion
  alone, so cancel/expire can never steal it.
- **Every race has one winner.** Complete/cancel/expire, delete,
  chunk reuse/retirement, and cleanup claims are conditional
  updates or atomic batches — never check-then-write.
- **Known messages get cleanup work.** If Telegram accepted a
  chunk but recording it failed, that message is queued for
  deletion and the client retries.
- **Ambiguous sends are accepted orphans.** If `sendDocument`
  succeeded but the response was lost, nothing reconciles it — the
  Bot API cannot list channel history anyway. Decided won't-fix
  ([TECHNICAL.md](./TECHNICAL.md) §10.3).

Deletion mirrors publish: `active → deleting` plus the cleanup
job in one step, file invisible immediately, messages removed
asynchronously with leases, bounded retries, and requeue so one
exhausted item cannot strand the rest.

### 6.5 Resource limits — bounded on purpose

Every request is bounded before it is trusted: JSON bodies, part
size via the signed capability, sessions per owner, chunks per
file, telemetry fields, cron items and seconds. Constants, not
config — every env var is a setup question, and these sit far above
personal use. What does not exist: distributed concurrency control.
The Telegram semaphore is per client instance and bounds almost
nothing; per-bot pacing is client scheduling plus Telegram's own
rate limiting (§7).

## 7. Alternatives and trade-offs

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

## 8. Limitations and validation gaps

Read this section as the spec, not the fine print.

- **Single copy.** Every bot dead, channel deleted, or D1 lost =
  data gone. Keep independent backups of irreplaceable data.
- **Chunks are not encrypted.** A private channel and opaque names
  are the protection; anyone who can read the channel, or holds a
  bot token, can read bytes. Encrypt before uploading if that
  matters. Bot tokens and telemetry archives *are* encrypted.
- **Unmeasured.** No load test, no throughput number, no verified
  free tier, no fresh-account setup run. §3 is arithmetic.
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
