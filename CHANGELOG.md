# Changelog

## Unreleased

- **Faster preview: no mint hop, edge byte cache** — dashboard and
  root-page Open/Download up to 50 MiB fetch
  `/api/files/{id}/content` with the bearer token and open a Blob
  URL instead of minting a signed URL first (one round trip saved);
  larger files, scriptable Open (a Blob URL has no sandbox CSP),
  and fetch failures fall back to the signed link. Behind it,
  small (≤10 MiB) signed/bearer GETs are held in the per-colo
  Workers Cache API keyed by file ID + ETag and served only after
  the auth + plan check — a repeat preview skips Telegram's
  `getFile` + download, a deleted or invisible file still 404s,
  and Range/HEAD bypass. TECHNICAL.md §9.2.

- **Custom aliases publish** — a chosen name (`{alias, public:true}`)
  no longer expires with a signed link: the bytes serve directly
  at `/s/{alias}`, no expiry until revoked or the file is deleted
  (minting returns `expires_at: null`), `Cache-Control: public,
  max-age=86400`, held in the Workers Cache API at the edge up to
  10 MiB — over the cap, `public, max-age=0, must-revalidate`.
  Range answers `206 no-store`, uncached; HEAD and
  ETag/`If-None-Match` 304 work; scriptable types keep the sandbox
  CSP and `nosniff`. Published names survive `SIGNING_SECRET`
  rotation — revoking by name is the off switch, there is no list
  endpoint — and revoke/delete purges only the local colo, so
  other colos, browsers, and shared caches may serve their copy
  for up to a day. Limits are a separate pool: 10,000 live and
  1,000 creations/day per owner; generated and guest names keep
  50/200, their `302 no-store` redirects, and death by rotation.
  On an edge miss the Telegram `file_path` is cached 30 minutes
  in-isolate, retried once when stale. The pattern this is for:
  one custom alias per cover image, a stable `<img src="/s/…">`,
  edge hits with no per-view link-minting hop. TECHNICAL.md §12.5,
  [SECURITY.md](./SECURITY.md).

- **Signed downloads cache privately; If-None-Match 304** — a signed
  download carries `Cache-Control: private, max-age=N`, N being the
  capability's remaining life, so a browser reuses the bytes until
  the link expires and no shared cache stores a bearer-secret URL.
  `If-None-Match` revalidates to a bodyless 304 (weak comparison,
  before `Range`, after the access check) on signed and bearer
  downloads alike. Generated-alias and guest redirects stay
  `no-store`; a published custom alias serves bytes under public
  caching instead (above).
  TECHNICAL.md §9.2.

- **Audit fixes: cleanup drain, Retry-After, 416 request_id** — a
  cleanup job stopped only by the invocation budget no longer takes
  failure backoff or an attempt increment; it stays due for the next
  cron run, so a backlog drains every run instead of every other
  one (real failures keep their backoff, floored by the item's
  `retry_after`). A rate-limited part PUT's 502 now preserves
  Telegram's wait as a `Retry-After` header plus
  `retry_after_seconds` in the error body (the 429 mapping carries
  the body field too). A 416 response's `request_id` is the log
  line's, joinable like every other error. TECHNICAL.md §5.2,
  §10.2, §11.2, §14.

- **Per-invocation budgets** — cron now counts its own D1 queries and
  Telegram attempts and stays inside the free plan's smaller
  published limits (50 and 50), reserving finalization and the cron
  tail before each item; the old 50-item cap could spend ~300
  queries in one invocation. Downloads cache bot rows per response
  (D1 O(bots), was 2 queries per chunk), concurrent-dedup polling is
  8 polls instead of 30, the Telegram-error prune is 100 rows a run,
  and `retry_after` is never retried before the wait Telegram named
  — a wait of 60 seconds or less is waited out in-request, a longer
  one surfaces at once, and cleanup reschedules no sooner than
  Telegram asked. DESIGN §12 now states the ceilings plainly: a
  free-plan full GET fails mid-stream past 25 chunks (~400 MiB at
  defaults), Range or paid for more — published aliases ≤10 MiB on
  an edge-cache hit excepted; cleanup drains ~10 items a run.

- **General telemetry deleted; Telegram errors kept** — Cloudflare
  already records requests, status, CPU, exceptions, D1 rows, and
  cron runs, so per-request history is now one structured
  `console.log` line in Workers Logs (route template, status,
  duration, scope, owner/token IDs, Telegram counts; no tokens,
  filenames, query strings, or aliases; invocation logs off in the
  shipped configs) at zero D1 cost. Migration
  `0012_telegram_errors.sql` drops `telemetry_events` and
  `telemetry_archives` and adds the one durable table: a row per
  Telegram call the client gave up on, failover-recovered failures
  included, at most 10 per request or cron run, pruned past 30 days,
  root-only at `GET /api/telegram-errors` and in Settings. The telemetry
  tab, API, and encrypted archive exporter are gone; old archive files stay as ordinary
  system files root can delete. Code runs before the migration is
  applied — error logging degrades to console lines. `0011` is
  superseded by `0012` but stays in the migration chain. Given up:
  request history past Workers Logs retention and the in-app audit
  view. TECHNICAL.md §17.

- **Single-request upload** — `POST /api/files?filename=...` with raw
  bytes publishes a file of one chunk or less (16 MiB by default) in
  one authenticated request, running the multipart lifecycle
  internally: same placement, dedup, limits, and atomic publication,
  no migration. The optional `Idempotency-Key` is owner-scoped, in its
  own namespace, and bound to the bytes' SHA-256, so a lost response
  replays as the original file and different bytes under the key are
  a 409. The bundled pages keep multipart, whose preflight skips
  bytes already stored. TECHNICAL.md §8.8.
- **Optional Telegram filename preservation** —
  `TELEGRAM_PRESERVE_FILENAMES`, off by default. On, a newly sent
  single-part user document (single-request or multipart) goes up
  under its sanitized logical filename and validated MIME type,
  still `sendDocument`, never transcoded. Guest submissions,
  internal files, and multi-part files stay opaque; dedup sends
  nothing, so the first physical upload wins and D1 keeps every
  logical name. Future uploads only, no migration. Channel readers
  may then see those names and types. TECHNICAL.md §8.9.

- **The Worker documents itself** — `/docs` and `/docs.md` for people,
  `/openapi.json` (OpenAPI 3.1) and `/llms.txt` for agents, `/swagger`
  redirecting to `/docs`. Paths and methods are generated from the
  dispatch tables and the builder refuses an undocumented route;
  scopes are probed behaviourally in tests, and a fresh-agent test
  runs upload → resume → complete → download from the docs alone.
  Public by default, no console and no token field, no database rows;
  `ENABLE_API_DOCS=false` hides all of it. [TECHNICAL.md](./TECHNICAL.md)
  §11.4.

- **Memorable sharing URLs** — either share dialog can make a short,
  typeable link on request (`/s/sleepy-blue-panda-k7m9-x2p8` to
  download, `/u/…` to request a file): a generated name keeps the
  expiry and guarantees of the signed link underneath, with a less
  dense QR, revocable, and never recycled. Generated names are
  64.04 bits inside the link's short window; guest links get
  generated names only. Each generated/guest name is bound to the
  signing-secret generation that minted it, so rotating
  `SIGNING_SECRET` revokes it with every signed link; names are
  opaque to the resolver, so a future naming scheme strands
  nothing. A redeemed guest resumes from the upload page in the same
  browser after the invitation and its short link have expired.
  Chosen names are downloads only, behind an explicit public
  opt-in — and publish outright, per the entry above.
  Migrations `0008_share_aliases` and `0009_alias_key_generation`;
  apply them before deploying — generated/guest names minted
  before `0009` fail closed rather than being backfilled.
  [TECHNICAL.md](./TECHNICAL.md) §12.5, [SECURITY.md](./SECURITY.md).

- **Source-side deduplication** — signed-in uploads hash chunks in
  the browser first and send only what your own storage does not
  already hold; re-uploading a file you have is digests, not bytes.
  `POST /api/uploads/{id}/preflight` and MCP `preflight_upload`,
  own-owner only, no global hash lookup. TECHNICAL.md §8.7.
- **Resume integrity** — an interrupted upload, guest or signed-in,
  is verified against its accepted parts before resuming, so a
  different file with the same name and size cannot produce a mixed
  file. TECHNICAL.md §8.5.

- **Token last four** — the admin token list shows each token's last
  four characters, so tokens can be told apart without the plaintext.
  Migration `0010_token_suffix`; rows that predate it backfill the
  next time the token is presented, so nothing needs reissuing.
- **Sharing links, both directions** — **Share** on a file puts its
  signed link in one dialog: locally generated QR code, copy, native
  share. **Request a file** mints a one-file guest upload link
  (15 minutes, up to 1 GiB, your own files) that anyone can use from
  a minimal no-login page, through the same resumable multipart
  engine. Redemption is atomic and recoverable by the same browser
  only; capabilities are domain-separated per type, with legacy
  part/download links still valid. Migration `0007_guest_uploads`;
  apply it before deploying. [TECHNICAL.md](./TECHNICAL.md) §12.4.

## v0.1.0-beta — 2026-12-19

*This entry describes that release as shipped; its telemetry,
sharing, and limitation lines are superseded where Unreleased above
says so.*

First public release. Self-hosted file storage on one Cloudflare
Worker and one D1 database, with a pool of Telegram bots storing
file bytes in a private channel. No VPS, no MTProto, no Telegram
user sessions. It runs in a real deployment and is scoped for
personal operation — beta because of what is listed under Known
limitations, not because the basics are missing.

Install with the setup wizard or by hand: see the
[README Quick Start](./README.md#quick-start) and the
[Setup guide](docs/SETUP.md). Trust boundaries first if the files
matter: [SECURITY.md](./SECURITY.md).

### What's in it

- **Storage** — files up to 10 GiB by default, split into 16 MiB
  chunks striped across your bots, one part in flight per bot.
  Resumable uploads within the session TTL, idempotent session
  creation, server-side chunk deduplication, SHA-256 verification
  before any chunk is served.
- **Failover** — a bot that dies mid-upload has its unlanded parts
  re-placed across the pool; downloads retrieve a dead bot's chunks
  through a healthy sibling in the same channel. Rate limiting is
  retried and surfaced, never treated as failure.
- **Streaming** — HTTP `Range` for play and seek, fetching only the
  chunks a range touches, plus short-lived signed download links.
- **Owners and tokens** — scoped API tokens belonging to an owner;
  the normal file list shows only that owner's files, another
  owner's file ID is a plain 404, and a full 12-scope token is the
  instance admin with the all-owners dashboard view. Presets or
  explicit scopes, optional expiry, immediate revocation.
- **Pages** — a phone-friendly files page at `/` for any valid
  token, and an admin dashboard with paginated files, per-file chunk
  maps and metadata, bots, tokens, owners, and local telemetry. No
  external telemetry.
- **REST and MCP** — the full API over REST, and 16 MCP tools over
  stateless Streamable HTTP for files, transfers, stats, and pool
  administration. File bytes never move through MCP; tools hand back
  signed URLs.
- **Setup wizard (beta)** — `npm run setup`: one bot, a private
  channel found from a marker post, database, deploy to
  `workers.dev`, and a verified test upload and download. Resumable,
  keeps your edits to the generated config, and `npm run deploy`
  finds that config on its own. Public channels are refused, here
  and everywhere a bot can be added.
- **Housekeeping** — a five-minute cron for physical cleanup of
  deleted chunks, expired-upload reclaim, and telemetry archival.
  Deleting a file hides it right away; removing Telegram messages
  is asynchronous and best-effort.
- **Hardening** — safe file serving (`nosniff`, `no-referrer`,
  sandboxed scriptable types, normal media playback), read scopes
  that cannot mint write credentials, admin-only bounded telemetry,
  token and signing-secret floors, per-owner session and per-file
  chunk budgets, opaque chunk names in Telegram. See
  [SECURITY.md](./SECURITY.md).
- **Docs** — [DESIGN.md](./DESIGN.md) is the system-design case
  study (capacity model, striping, failover, deduplication,
  alternatives), with diagrams; [TECHNICAL.md](./TECHNICAL.md)
  holds the contracts.

### Known limitations

- **Load testing has not been done**, and Cloudflare free-tier
  compatibility is unverified — hashing and streaming 16 MiB chunks
  may hit free-plan CPU or subrequest limits.
- **The setup wizard is mock-tested**, not yet verified end to end on
  a fresh Cloudflare account. The manual setup is the fallback.
- **Backup/restore is documented, not rehearsed.** Try a restore on
  a throwaway database before you need one.
- **MCP is verified with the official client in tests**; a second
  real client and mid-call disconnects are unverified.
- **Single-copy storage.** Each chunk is one Telegram message, no
  replication, and D1 holds the only chunk maps. If every bot dies,
  the channel is deleted, or D1 is lost, the data is gone.
- **Deduplication is global**, so a deduplicated response reveals
  that identical chunk content exists somewhere on the instance.
  Clients still upload every byte; there is no hash preflight.
- **No key rotation tool**, no sharing or quotas between owners, no
  ownership transfer, no alerting. File chunks are not encrypted —
  [SECURITY.md](./SECURITY.md) says exactly what that means.
- Telegram's limits apply, ambiguous sends can leave an unreferenced
  message in the channel, and per-bot concurrency is client
  scheduling rather than server enforcement.

- **`npm ci` will report dev-dependency advisories.** The runtime
  packages are clean; the pinned dev toolchain (Wrangler 3.99,
  Vitest 3, Biome 1) is old, and its known issues are in paths this
  project does not use (Vitest UI, `wrangler pages deploy`, local
  Miniflare). The major upgrades are post-beta work, because the
  setup wizard is tested against Wrangler 3.99's output.

The full list, with reasoning and the gates to a non-beta release,
is [TECHNICAL.md](./TECHNICAL.md) §18.4.

### Upgrading

There is nothing to upgrade from yet. For later releases: apply new
D1 migrations, then deploy promptly, and read that release's entry
here first — schema and config changes will be called out in it.
