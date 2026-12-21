# System design — Telegram Cloud Storage

**In one line:** a Cloudflare Worker turns a pool of Telegram bots and one private channel into a file-storage API, with D1 holding the map and Telegram holding the bytes. Personal, single-copy storage: no dedicated server, no MTProto, no user sessions.

The headings are the design — each pattern named with the place it stops being the textbook. This is the *why*; contracts are [TECHNICAL.md](./TECHNICAL.md), trust boundaries [SECURITY.md](./SECURITY.md), installation [docs/SETUP.md](docs/SETUP.md). Numbers are arithmetic from the code's defaults unless labelled otherwise; there are no benchmarks.

## 1. Requirements: single operator, single copy, no server

Store files too large for one Bot API call, behind one stable API, without running a server or renting object storage — and survive any single bot dying. Browser, REST, and MCP access; resumable multipart uploads (10 GiB default), Range streaming, deduplication, bot failover, short-lived signed links, scoped tokens scoped again to an owner. Bytes never move through MCP, only signed URLs.

One operator and a few trusted owners — not hostile multi-tenancy. Out of scope: replication, sync clients, S3 compatibility, quotas, persistent access grants (ACLs), ownership transfer, sign-up. Sharing is short-lived capability links only — a signed download, a one-file guest invitation, or a memorable name for either (§10) — never a standing grant on a file. Durability means one Telegram message per chunk, integrity means verified chunks (§6), consistency means conditional SQL settling races (§8), cost means no server and no per-GB bill — not "free" or "unlimited" (§12).

## 2. Metadata/data plane separation: D1 is the map, Telegram is the bytes

**Diagram — metadata/data plane: one Worker, D1 coordination, single-copy Telegram channel**

<img src="docs/diagrams/architecture.png" width="520" alt="Architecture: browser, API and MCP clients call one Cloudflare Worker, which keeps metadata in D1 and stores chunk messages through a pool of Telegram bots in one private channel; cron runs cleanup">

*One Worker, one database, one channel. Every interesting problem is at the Telegram/D1 seam, where no shared transaction exists.*

D1 is the coordination authority and chunk map — no queue, no lock service; conditional SQL statements are the locks (§8). Telegram holds opaque documents by default: random names, no filename, no part grouping — an operator flag can give new single-part user files their real name and type (§8.9), which changes what the channel shows, not who is authoritative. REST and MCP call the same services, so rules exist once. Lose D1 and the channel is documents without a map; lose the channel and D1 is a map to nothing. Neither plane can rebuild the other.

### 2.1 Logical vs physical chunks: the load-bearing entity split

**Diagram — entities: owners/tokens, logical files, shared physical chunks, bot pool**

<img src="docs/diagrams/entities.png" width="520" alt="Entities: owners and tokens, files and logical chunks, physical chunks, upload sessions, bots and channels">

*Many files can point at one stored message. Schema: [TECHNICAL.md](./TECHNICAL.md#7-d1-schema) §7.*

Logical chunks map immutable published files to physical messages; upload sessions stage parts; cleanup jobs persist deletion work. That split is what makes dedup (§4) and derived reference counting (§9) possible. API in five moves (TECHNICAL.md §11, §15): create a session → `PUT` parts to signed capabilities → ask what is missing → complete (atomic publish, file ID = upload ID) → download or mint a signed link.

## 3. Multipart upload, striping across bot identities, checkpoint resume

S3-style multipart upload (an analogy, not S3 compatibility), sized by the download limit: the hosted Bot API accepts roughly 50 MB uploads but only about 20 MB downloads, so chunks are **16 MiB by default**, `CHUNK_SIZE` capped at 20 MiB, recorded per file.

**Diagram — data striping: parts across bot identities, one channel, no replication**

<img src="docs/diagrams/striping.png" width="520" alt="Striping: a file split into 16 MiB parts assigned round-robin across bots, all posting into the same private channel">

*Striping buys parallelism and failover, not a second copy.*

One bot is one rate-limit bucket and one point of failure, so parts are placed by consistent hash plus smooth weighted round-robin and the assignments persisted — pool changes never move a live session's parts. Wart: with unequal priorities the top bot takes part 0, so single-chunk files are not hash-spread ([§5.1](TECHNICAL.md#51-striped-placement)).

Accepted parts are checkpoints: resume sends only missing parts, within a session TTL that never extends (§12). Before sending them, the bundled browser clients hash the selected file's already-accepted parts against the server's digests and refuse a mismatch — proof about the accepted parts, not whole-file identity, since parts never uploaded have no server digest (§8.5). Idempotency is logical, not physical — keys dedup session creation, repeated completion returns the same file, but no retry makes Telegram writes exactly-once (§8). Striping is across bot *identities* into one channel, not disks or failure domains. [Uploads](TECHNICAL.md#8-uploads) §8.

## 4. Content-addressed deduplication, internal only, fixed offsets

SHA-256 + size identifies a reusable `live` physical chunk, adopted by conditional SQL instead of sending a new message. Two doors, split by what the caller has proven. **Server-side, global:** bytes that arrived are hashed by the server and may reuse any owner's chunk — possession is the proof, and `deduplicated: true` is the existence leak that buys. **Source-side, own-owner only:** the client hashes locally and offers digests for one open session; adoption requires a chunk the same owner already references, checked inside the adopting statement, so there is no hash-lookup oracle, no check-then-adopt race with deletion, and a digest alone never crosses an owner boundary. That is the design in one line: existence answers are authorization-aware, and reference acquisition is race-free because lookup and adoption are the same statement. Re-uploading your own file sends digests, not bytes; guests get no preflight at all. Where it stops being the textbook: internal only (files addressed by ID, never hash), fixed offsets with no content-defined chunking (insert a byte at the front and nothing dedups), pinned uploads skip both doors, and a slow concurrent race can leave two copies. Lifecycle diagram: [§8.7](TECHNICAL.md#87-chunk-deduplication).

## 5. Bounded concurrency and buffering — client-scheduled, no global backpressure

Every request is bounded before it is trusted: bodies, part size, sessions per owner, chunks per file, cron work ([§9.3](TECHNICAL.md#93-memory-and-concurrency)). Buffering is per request — one chunk uploading, up to two downloading (current + prefetch), plus client copies; never the file, except telemetry archives (§11). That is not a global memory guarantee.

There is no global backpressure: one part per bot is *client* scheduling, the server accepts more, and the per-instance Telegram semaphore bounds almost nothing across requests. Pacing is client scheduling plus Telegram's rate limiting; a Durable Object per bot could enforce it and is deferred (§13). Parallelism is asymmetric — B bots allow B concurrent upload parts, but a download streams in order with one prefetch however many bots exist. Adding bots widens uploads and failover, not a single download.

## 6. Random-access Range and chunk checksumming: detection, not repair

One HTTP `Range` fetches, verifies, and slices only the chunks it intersects — media seeks without the whole file. Amplification is the price: any slice fetches whole 16 MiB chunks. SHA-256 and size are checked per chunk before emission (no whole-file hash — the server never sees the file in order); with one copy there is nothing to repair *from*, so integrity means never serving corrupt bytes silently. A mid-stream failure errors a response whose headers already went out. [§9](TECHNICAL.md#9-downloads-and-range).

## 7. Alternate access paths: sibling failover, not replication

`file_id`s are per-bot, so a dead bot's chunks look unreachable — unless another bot can see the messages. All bots admin the *same* private channel, so a sibling forwards the chunk inside the channel, downloads via the fresh `file_id`, and best-effort deletes the copy. Mid-upload, a hard-failed bot's unlanded parts are re-placed among session candidates in the same request. A rate-limited origin bot never triggers failover — moving load invites the same limit (a rate-limited *sibling* just moves to the next). Provenance is never rewritten, so failover repeats per download while a bot is down. Diagram and eligibility: [§9.4](TECHNICAL.md#94-download-failover-via-forward-retrieval).

The price: every bot can read every owner's chunks. That is the trust boundary, chosen, not a bug to patch later ([SECURITY.md](./SECURITY.md)).

## 8. Conditional SQL and compensating actions: saga-like, no cross-system transaction

Telegram side effects and D1 writes are never one transaction, and there is no saga engine. The design narrows the damage: completion claims the session by a status+version conditional update — compare-and-swap *semantics* in SQL — then writes file + chunk map in one D1 batch, so readers see no file or the whole file; a session stranded in `finalizing` is re-claimable by completion alone, so cancel/expire cannot steal it. Every race has one winner by conditional update or atomic batch, never check-then-write. A chunk Telegram accepted but D1 failed to record is queued for deletion — the cleanup queue is the compensation log. Ambiguous sends (response lost after acceptance) are accepted orphans: nothing reconciles them, and the Bot API cannot list channel history anyway (TECHNICAL.md §10.3).

### 8.1 Idempotent provisioning, not a controller

The beta setup wizard is reconciliation you run, not a loop that runs itself: rerunning resumes an interrupted install and merges into its generated config instead of rewriting it. Nothing watches for drift afterwards ([docs/SETUP.md](docs/SETUP.md)).

## 9. Derived reference counting and asynchronous garbage collection

Reference-counting semantics with no counters: a live reference is a *row* — a logical chunk of an active file, or a staging part of a live session — so there is no count to drift. Reuse is one conditional insert selecting a `live` chunk that still has a live reference; retirement is one conditional `UPDATE` claiming `live → retiring` only with none. Exactly one side wins, so cleanup can never delete a chunk a concurrent upload just adopted. Logical deletion hides the file and queues cleanup atomically; physical deletion is bounded, asynchronous, best effort (leases, bounded retries, requeue). Unknown orphans stay outside the collector's knowledge. [§10](TECHNICAL.md#10-deletion-and-cleanup).

## 10. Capability-based authorization: signed URLs, no revocation list

Two credential kinds, on purpose: scoped bearer tokens for the API, short-lived HMAC capabilities for everything a link does — so an MCP agent can hand a part URL to anything without handing over a token, and a person can hand a phone a QR code. Four capability types (part write, download, upload invitation, guest session), domain-separated in the MAC, each binding subject, methods, and expiry; read scopes never mint write credentials. The interesting one is the invitation: a stateless link that must become exactly one session, so redemption is a reservation protocol — claim a row naming a predetermined session and a hash of the guest browser's secret, then create that session through the normal engine — because the capped session insert and the claim cannot be one transaction, and a consumed link with no recoverable session is the failure worth designing out. Guest upload is an authorization path into the existing multipart engine, never a second one; QR codes are generated in the page, since a QR service would be a third party holding bearer secrets. Memorable URLs are capability aliasing — an indirection row holding one capability's claims (never the capability), re-signed deterministically at resolution, so expiry, invitation identity, and Range stay the signed path's own; an approved lower-entropy convenience mode at 64.04 bits of generated name inside the existing short expiry, signed links still the default, chosen names public-download-only, tombstones instead of recycling, names opaque to the resolver so a new naming scheme strands nothing, and revoking a name is still not revoking a capability. Claims at rest need one extra binding: each row carries its signing-secret generation, so rotation cannot leave the resolver re-signing old claims under a new key. A redeemed guest whose link has expired recovers from that browser's local state, never from a longer-lived link. No revocation list: short TTLs, deleting the file or cancelling the session (checked at use), or rotating the signing secret, which nukes every outstanding capability and short link at once. [§12.3–§12.5](TECHNICAL.md#123-signed-transfer-capabilities), [SECURITY.md](./SECURITY.md).

## 11. Hot/cold telemetry tiering: D1 days, encrypted Telegram archives

Local only, no phone-home. Hot: today and yesterday (UTC) as queryable D1 rows. Cold: older complete days as gzip JSONL, AES-256-GCM encrypted, stored through the normal upload path as system files — losing the master key, the archive, or every usable bot loses that day. Root-only, since events name every owner's activity; capture is best effort. One row per request, not per call: DB and Telegram calls fold in memory into that row's counters (counts, durations, slowest query, first error), because on D1 the log is billed like the data — a row per query, times its indexes, made telemetry the dominant writer. The trade is the per-call timeline, given up for a telemetry cost that scales with requests and nothing else; cron follows the same rule and writes only when it did work or failed. Reading a cold day buffers the whole day — the one whole-file buffer (§5). [§17](TECHNICAL.md#17-telemetry-and-operations).

## 12. Capacity arithmetic, assumptions labelled, no benchmarks

Nothing here is measured: no load test, no throughput or latency number, no bot count at which Telegram rate-limits this workload. Defaults, all-unique content, happy path:

| File | Chunks | Upload requests | Telegram calls, full download |
|---|---:|---:|---:|
| 16 MiB | 1 | 1 PUT + create/complete | 2 |
| 100 MiB | 7 | 7 PUTs + create/complete | 14 |
| 1 GiB | 64 | 64 PUTs + create/complete | 128 |
| 10 GiB (default max) | 640 | 640 PUTs + create/complete | 1,280 |

A chunk download is `getFile` plus the byte fetch, all inside **one** Worker request for a full download; whether 640 chunks fit a given Cloudflare plan's subrequest, CPU, and duration limits is untested. D1 rows: a unique 10 GiB file ≈ 1,282 (file + logical + physical + session), a fully deduplicated copy 642 and no messages. The TTL is a throughput floor: sessions live 3,600 s and never extend, so 10 GiB must average ≈2.8 MiB/s or start over — raise `UPLOAD_TTL_SECONDS` (max 86,400) for slow links. Cleanup is deliberately slow: cron every 5 minutes, at most 50 items or 25 seconds per run, so 640 unique chunks take at least 13 runs, roughly an hour, longer on retries. Limits: 4,096 chunks/file, 32 live sessions/owner.

The write budget is the free tier's real ceiling: D1's free plan allows 100,000 rows written/day, counting every index a row touches, and writes stop for the day past it. Telemetry arithmetic against that: at most one row per request, about 3 rows written (table, primary key, the one day index), and pruning it after the hot window about 3 again — so ≈6 per request over its life, whatever the request did internally. 1,000 requests/day is ≈6,000, 6% of the budget; a 10 GiB upload's 642 requests ≈3,900; an idle cron ≈1 row/day (the daily archive manifest run; no-op runs write nothing). Telemetry alone would allow on the order of 16,000 requests/day, so what actually sets the ceiling is the data writes — sessions, parts, chunks, cleanup, each with their own indexes and status updates — and those are unmeasured. A fresh free-tier account is still unverified end to end; capacity beyond this arithmetic is a hypothesis.

## 13. Alternatives and trade-offs

| Alternative | Decision |
|---|---|
| R2 / S3 | Real object storage — presigned transfer, provider durability, no chunking games — at a storage bill and another account. Right answer for most people; not this project |
| MTProto / user session | Larger limits, but a user session is a full-account credential and a heavy runtime. Bots are revocable, scoped, boring |
| Single bot | Supported to start; one rate-limit bucket and no sibling failover. The pool is the point |
| VPS (+ local Bot API) | Full control, possibly higher limits — patching, uptime, and a monthly bill forever. Serverless is a feature |
| Durable Object per bot | True per-bot pacing; coordination state and complexity for one operator. Deferred, revisit if multi-operator |
| Per-owner channels / encrypted chunks | Real tenant isolation, but kills sibling failover and global dedup, makes Range all-or-nothing per chunk, and the key lives in the same Worker — it stops a channel reader, not this instance. The price of hostile multi-tenancy, which is out of scope |

Smaller calls, same flavour: `localStorage` bearer tokens, not cookie sessions (a login service, CSRF handling, and a second credential type for a bearer-only API); manual key rotation (versioned rotation means a keyring, dual-read, and re-encrypting credentials and archives — for a key that only changes if it leaks, when the bot tokens must be revoked at BotFather anyway); no health polling (failure is discovered per operation, where it can be acted on).

## 14. Limitations and validation gaps

Read this as the spec. Gates that would close the gaps: [§18.4](TECHNICAL.md#184-production-release-gates).

- **Single copy** (§1, §7): every bot dead, channel deleted, or D1 lost = data gone. Back up irreplaceable data independently.
- **Chunks are not encrypted** (§13): a private channel and opaque names are the protection, the names opt-out per §8.9; a channel reader or bot-token holder can read bytes. Encrypt before uploading if that matters. Bot tokens and telemetry archives *are* encrypted.
- **Unmeasured** (§12): no load test, throughput number, verified free tier, or fresh-account setup run.
- **Download shape** (§5, §6): in-order plus one prefetch; ~1,280 Telegram calls in one Worker request at 10 GiB; mid-stream failure errors an already-started stream.
- **Slow, best-effort deletion** (§8, §9): roughly an hour at best for a max-size file; `unavailable` items and ambiguous sends may leave messages, the latter permanently.
- **No rotation tooling** (§13): one master key, one signing secret, both manual and breaking to change.
- **Beta operations**: backup/restore not rehearsed; no alerting or runbooks; MCP tested with the official client, not a second real client or mid-call disconnects. Telegram's rate limits, permissions, and availability are upstream facts.
