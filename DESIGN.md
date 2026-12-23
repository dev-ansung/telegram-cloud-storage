# System design — Telegram Cloud Storage

**In one line:** a Cloudflare Worker turns a pool of Telegram bots and one private channel into a file-storage API, with D1 holding the map and Telegram holding the bytes. Personal, single-copy storage: no dedicated server, no MTProto, no user sessions.

The headings are the design — each pattern named with the place it stops being the textbook. This is the *why*; contracts are [TECHNICAL.md](./TECHNICAL.md), trust boundaries [SECURITY.md](./SECURITY.md), installation [docs/SETUP.md](docs/SETUP.md). Numbers are arithmetic from the code's defaults unless labelled counted or measured; there are no load benchmarks.

## 1. Requirements: single operator, single copy, no server

Store files too large for one Bot API call, behind one stable API, without running a server or renting object storage — and survive any single bot dying. Browser, REST, and MCP access; resumable multipart uploads (10 GiB default), Range streaming, deduplication, bot failover, short-lived signed links, published custom aliases, scoped tokens scoped again to an owner. Bytes never move through MCP, only signed URLs.

One operator and a few trusted owners — not hostile multi-tenancy. Out of scope: replication, sync clients, S3 compatibility, quotas, persistent access grants (ACLs), ownership transfer, sign-up. Sharing is short-lived capability links — a signed download, a one-file guest invitation, or a generated memorable name for either (§10) — plus one deliberate exception: a chosen-name alias publishes a file at a stable public URL until revoked. Never a standing grant to a person or owner. Durability means one Telegram message per chunk, integrity means verified chunks (§6), consistency means conditional SQL settling races (§8), cost means no server and no per-GB bill — not "free" or "unlimited" (§12).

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

Every request is bounded before it is trusted: bodies, part size, sessions per owner, chunks per file, cron work ([§9.3](TECHNICAL.md#93-memory-and-concurrency)). Buffering is per request — one chunk uploading, up to two downloading (current + prefetch), plus client copies; never the file. That is not a global memory guarantee.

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

Two credential kinds, on purpose: scoped bearer tokens for the API, short-lived HMAC capabilities for everything a capability link does — a published custom alias, below, is no credential at all — so an MCP agent can hand a part URL to anything without handing over a token, and a person can hand a phone a QR code. Four capability types (part write, download, upload invitation, guest session), domain-separated in the MAC, each binding subject, methods, and expiry; read scopes never mint write credentials. The interesting one is the invitation: a stateless link that must become exactly one session, so redemption is a reservation protocol — claim a row naming a predetermined session and a hash of the guest browser's secret, then create that session through the normal engine — because the capped session insert and the claim cannot be one transaction, and a consumed link with no recoverable session is the failure worth designing out. Guest upload is an authorization path into the existing multipart engine, never a second one; QR codes are generated in the page, since a QR service would be a third party holding bearer secrets. Memorable URLs split in two. **Generated names are capability aliasing** — an indirection row holding one capability's claims (never the capability), re-signed deterministically at resolution and answered with a `302`, so expiry, invitation identity, and Range stay the signed path's own; an approved lower-entropy convenience mode at 64.04 bits inside the existing short expiry, signed links still the default, tombstones instead of recycling, names opaque to the resolver so a new naming scheme strands nothing, and revoking a name is still not revoking a capability. Claims at rest need one extra binding: each generated/guest row carries its signing-secret generation, so rotation cannot leave the resolver re-signing old claims under a new key. **Chosen names are publication, not aliasing:** the bytes serve directly at `/s/name`, no expiry and no capability underneath, `Cache-Control: public, max-age=86400` with the Workers Cache API holding files up to 10 MiB at the edge (over that, `max-age=0, must-revalidate`; Range answers `206 no-store`, uncached) — a stable `<img src>` for cover images, edge hits fetching nothing from Telegram and no other server minting a link per view. Publication survives `SIGNING_SECRET` rotation by design; revoking by name (there is no list endpoint) or deleting the file is the off switch, purging only the local colo — other colos, browsers, and shared caches may serve their copy for up to a day. A redeemed guest whose link has expired recovers from that browser's local state, never from a longer-lived link. No revocation list: short TTLs, deleting the file or cancelling the session (checked at use), or rotating the signing secret, which nukes every outstanding capability and generated/guest name at once — and no published alias. [§12.3–§12.5](TECHNICAL.md#123-signed-transfer-capabilities), [SECURITY.md](./SECURITY.md).

## 11. Observability: the platform logs requests, D1 keeps Telegram failures

Cloudflare already records requests, status, CPU, exceptions, D1 rows, and cron runs, so this app does not rebuild that in its own database. Each request and cron run emits one structured `console.log` line — route template, status, duration, scope, owner, Telegram counts, never a token, filename, query string, or alias — to Workers Logs, 7 days on the free tier at zero D1 cost; invocation logs stay off because they carry URLs, and URLs here can hold a share alias. The one durable table is `telegram_errors`: Telegram holds the bytes and is Cloudflare's blind spot, so a Telegram call the client gave up on earns a row — service retries and failover come after, so a transfer that succeeds can still leave one (capped at 10 per request or cron run, pruned past 30 days, root-only to read, best-effort — a missing table or capped D1 never fails storage). This replaced a per-request telemetry table with encrypted cold archives: on D1 the log is billed like the data, and it competed with file metadata for the free tier's daily write budget to answer questions the platform already answers. Given up plainly: request history past Workers Logs retention and an in-app audit view. [§17](TECHNICAL.md#17-observability-and-operations).

## 12. Capacity arithmetic, assumptions labelled, no benchmarks

No load test, throughput or latency number, or bot count at which Telegram rate-limits this workload. What is counted exactly is D1 rows and per-invocation queries, by regression tests against the real router and migrations (the row model checked against local workerd D1, not a live account). Defaults, all-unique content, happy path:

| File | Chunks | Upload requests | Telegram calls, full download |
|---|---:|---:|---:|
| 16 MiB | 1 | 1 request (single-request), or 1 PUT + create/complete | 2 |
| 100 MiB | 7 | 7 PUTs + create/complete | 14 |
| 1 GiB | 64 | 64 PUTs + create/complete | 128 |
| 10 GiB (default max) | 640 | 640 PUTs + create/complete | 1,280 |

A chunk download is `getFile` plus the byte fetch, all inside **one** Worker request for a full download, and per-invocation limits decide the rest. Cloudflare's pages disagree about D1 — the D1 limits page says 50 queries per invocation free, 1,000 paid (one `batch()` is one query); the Workers page says 50 external subrequests and 1,000 internal free, 10,000 paid — so background work budgets to the smaller number and this table shows both ceilings:

| Path, happy case | D1 queries | Telegram fetches | Where free breaks |
|---|---:|---:|---|
| Download, k chunks | O(bots) happy path — bot rows cached per response; failover re-reads the pool per failing chunk | 2k | **k > 25: a full GET past ~400 MiB at default chunks cannot finish, and fails mid-stream rather than refusing** (retries/failover lower the line). Range requests of ≤25 chunks each are the workaround; the server does not split a GET, and the bundled pages send a plain GET. Exception: a ≤10 MiB file served from the edge cache (published alias, or signed/bearer byte cache after the plan check) fetches nothing from Telegram, so the ceiling does not apply to hits — misses, larger files, and Range follow this row |
| Upload create / complete / delete / cancel | O(1) calls, set-based batches | 0 | Create's one batch holds 1+bots+chunks statements (4,107 at the chunk cap) — batch duration untested |
| One part PUT | ~14 | 1 | Failures multiply: client retries × part retries can spend 16 external on one transient bot, 44 at `MAX_PART_RETRIES=10`; several dead bots in one PUT can cross 50 |
| Cron run | ≤50 queries, counted (rows are not the budget: retention alone can write ~1,100) | ≤50, reserved | Budgeted, not broken: ~10 cleanup items a run and a budget-stopped job stays due for the next run (no failure backoff), so 640 unique chunks still take hours |

On paid, 1,280 fetches fit 10,000 easily and download D1 is O(bots) on the happy path; CPU and Telegram rate limits are then the unmeasured part. Free CPU (10 ms/invocation) may bind before any of this — SHA-256 per 16 MiB chunk is unmeasured. Counted D1 rows at four bots (indexes and transitions included, exact regression test): 52 for a unique first chunk (45 deduplicated), 21 per further unique chunk, 14 deduplicated — a unique 10 GiB file is 13,471 rows, a fully deduplicated copy 8,991 and no messages. Large files meet the subrequest ceiling long before the write budget; small files are the reverse. The TTL is a throughput floor: sessions live 3,600 s and never extend, so 10 GiB must average ≈2.8 MiB/s or start over — raise `UPLOAD_TTL_SECONDS` (max 86,400) for slow links. Limits: 4,096 chunks/file, 32 live sessions/owner.

The daily write budget is the other free ceiling: D1's free plan allows 100,000 rows written/day, counting every index a row touches, and writes stop for the day past it — measured the hard way, when a telemetry table ate 87% of it (§11). Observability now costs none on the happy path; a small upload is 52 counted rows at four bots (36 + 4 per bot — the candidate snapshot taxes every file, so 72 at nine), downloads and idle cron zero apart from a cold token's 1-row `last_used_at`. That makes ~1,900 small uploads a day an arithmetic ceiling at four bots (~1,388 at nine), before deletes, retries, and everything else that writes — not a throughput promise. A fresh free-tier account is still unverified end to end; capacity beyond this arithmetic is a hypothesis.

## 13. Alternatives and trade-offs

| Alternative | Decision |
|---|---|
| R2 / S3 | Real object storage — presigned transfer, provider durability, no chunking games — at a storage bill and another account. Right answer for most people; not this project |
| MTProto / user session | Larger limits, but a user session is a full-account credential and a heavy runtime. Bots are revocable, scoped, boring |
| Single bot | Supported to start; one rate-limit bucket and no sibling failover. The pool is the point |
| VPS (+ local Bot API) | Full control, possibly higher limits — patching, uptime, and a monthly bill forever. Serverless is a feature |
| Durable Object per bot | True per-bot pacing; coordination state and complexity for one operator. Deferred, revisit if multi-operator |
| Per-owner channels / encrypted chunks | Real tenant isolation, but kills sibling failover and global dedup, makes Range all-or-nothing per chunk, and the key lives in the same Worker — it stops a channel reader, not this instance. The price of hostile multi-tenancy, which is out of scope |

Smaller calls, same flavour: `localStorage` bearer tokens, not cookie sessions (a login service, CSRF handling, and a second credential type for a bearer-only API); manual key rotation (versioned rotation means a keyring, dual-read, and re-encrypting credentials — for a key that only changes if it leaks, when the bot tokens must be revoked at BotFather anyway); no health polling (failure is discovered per operation, where it can be acted on).

## 14. Limitations and validation gaps

Read this as the spec. Gates that would close the gaps: [§18.4](TECHNICAL.md#184-production-release-gates).

- **Single copy** (§1, §7): every bot dead, channel deleted, or D1 lost = data gone. Back up irreplaceable data independently.
- **Chunks are not encrypted** (§13): a private channel and opaque names are the protection, the names opt-out per §8.9; a channel reader or bot-token holder can read bytes. Encrypt before uploading if that matters. Bot tokens *are* encrypted.
- **Unmeasured** (§12): no load test, throughput number, live free-tier verification, or fresh-account setup run. D1 rows and invocation queries are counted in tests; that is not a benchmark.
- **Download shape** (§5, §6, §12): in-order plus one prefetch; 2 Telegram fetches per chunk in one Worker request, so a free-plan full GET past 25 chunks (~400 MiB default) fails mid-stream — use Range or a paid plan; mid-stream failure errors an already-started stream. Published aliases ≤10 MiB escape this only on edge-cache hits (§10).
- **Slow, best-effort deletion** (§8, §9, §12): cron is budgeted to the free plan's per-invocation limits on every plan, hours for a max-size file, backoff included; `unavailable` items and ambiguous sends may leave messages, the latter permanently. Deleting or revoking a published alias purges only the local colo — cached copies elsewhere may serve for up to a day.
- **No rotation tooling** (§13): one master key, one signing secret, both manual and breaking to change — and rotation never unpublishes a custom alias; revoke it by name (no list endpoint) or delete the file.
- **Beta operations**: backup/restore not rehearsed; no alerting or runbooks; MCP tested with the official client, not a second real client or mid-call disconnects. Telegram's rate limits, permissions, and availability are upstream facts.
