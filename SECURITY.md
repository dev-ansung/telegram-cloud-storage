# Security policy

Telegram Cloud Storage is self-hosted: your Worker, your database,
your bots, your channel. There is no service behind it, no account
to recover, and nobody else holding your keys. That is the point —
and it means the boundaries below are yours to keep.

## Reporting a vulnerability

Report privately through GitHub:
[open a private vulnerability report](https://github.com/dev-ansung/telegram-cloud-storage/security/advisories/new)
(Security → Advisories → Report a vulnerability).

Please do not open a public issue, and do not include real tokens,
signed links, bot tokens, chat IDs, or file contents in a report —
a description and a minimal reproduction against your own test
instance are enough. This is a small personal project: expect a
best-effort response, not a service-level agreement.

## Supported versions

| Version | Supported |
|---|---|
| `v0.1.0-beta` (latest) | Yes |
| Anything older | No — upgrade first |

Fixes land on the latest release. There are no backported patches.
These docs describe `main`; `v0.1.0-beta` predates much of what
follows (sharing and short links, API docs, token last-four, the
telemetry removal). The CHANGELOG's Unreleased entry is the diff.

## Security model

- **API tokens are the gate.** Every API and MCP request carries a
  bearer token with explicit scopes; there are no cookies, sessions,
  or passwords. A SHA-256 hash and the token's last four
  characters are stored — chosen values included, so an admin
  list shows a memorable token's last four — the plaintext is
  shown once, and revocation takes effect immediately.
- **Owners separate files; tokens do not.** Each token belongs to
  one owner, and a new token under an existing owner reaches that
  owner's files, per its scopes — minting a token for an app or a
  person isolates nothing unless they get their own owner. The
  normal file list shows only that owner's files — the admin's too —
  and another owner's file ID answers 404, the same as a file that
  does not exist. System and legacy rows are admin-only. `Default` (`owner_default`) is seeded on every
  install: pre-ownership files and tokens were assigned to it, and
  the bootstrap token lands there, so on most instances it holds
  the operator's personal files. Treat it as personal, not shared.
  The public/private owner-and-token pattern for an app is in
  `GET /docs#ownership-pattern` on the instance.
- **A full 12-scope token is root.** Whichever owner it belongs to,
  it can reach every file by ID, see all owners in the dashboard,
  manage tokens and bots, and read Telegram errors. Treat it as a
  superuser credential, not a daily driver.
- **Signed links are bearer secrets.** A download, upload, or
  file-request link is HMAC-signed, scoped to one file, session, or
  single guest upload, and short-lived — and anyone holding it can
  use it until it expires. Minting one is ownership-checked; using
  one is not, which is what makes a link shareable. There is no
  per-link revocation; a generated or guest name can be revoked
  (§12.5), the capability underneath cannot. A chosen name is
  different: it publishes the file (below). A signed download is privately
  cacheable by the receiving browser until the link expires
  (`Cache-Control: private`, §9.2) — never by a shared cache — and
  deletion or revocation cannot purge that copy early. Small
  (≤10 MiB) signed/bearer downloads are also held in the Worker's
  per-colo Cache API keyed by file ID + ETag, but only ever served
  after the capability/bearer and ownership plan check, so deleting
  the file or losing access 404s despite a warm entry; the entry
  itself holds no filename or token.
- **A file-request link admits one guest, once.** It is bound to the
  issuing token's owner, one file up to 1 GiB, and 15 minutes to
  redeem; the first browser to redeem it is the guest, a second is
  refused, and the guest credential reaches only that session's
  status, completion, and cancel — no listing, reading, or deleting.
  The capability rides in a URL fragment and request bodies, never a
  query string, and QR codes are generated in the page. Forwarding
  the link forwards the invitation; that is what a bearer link is.
  Once redeemed, that browser keeps the invitation beside its guest
  secret until the session ends, so the upload page can resume it
  after the link expires — the capability alone admits nobody else,
  but that browser's site data is now worth what the session is.
- **Short links are an approved lower-entropy convenience mode.**
  The maintainer chose 64 bits a person can type over 96 nobody will;
  signed links stay the default in every dialog and the choice for
  sensitive transfers. A generated name
  (`sleepy-blue-panda-k7m9-x2p8`) is **64.04 bits** — 24.40 from the
  words (1,202 adjectives × 52 colors × 355 animals, filtered and
  deduplicated), 39.63 from an 8-character suffix over 31
  unambiguous characters — where a signed link is effectively
  unguessable. There is **no global rate limiter**; the control is
  the window, and the risk is across all live names at once: for `N`
  live generated aliases and `G` guesses, the chance of hitting any
  of them is about `GN/2^64.04` while that is small. A link lives 15
  minutes by default: at a sustained million guesses a second, far
  beyond what one Worker will serve, that is about 5×10⁻¹¹ against
  one live name and 2×10⁻⁹ against fifty (one owner's
  generated/guest cap; more owners scale it linearly; published
  chosen names are outside this arithmetic — guessable on purpose). Guesses write no database rows and
  learn nothing — missing, expired, revoked, wrong-type, and
  rotated-away names are one generic 404. Raising
  `DOWNLOAD_TTL_SECONDS` to its 24-hour cap widens the window
  proportionally, and `G` with it. The name
  rides in a URL path, so **platform products you enable can
  contain it**, unlike a guest fragment; the app's log line records
  only the route template, and invocation logs are off in the
  shipped configs (§17) — an edited or pre-existing config may
  differ, so check yours ([docs/SETUP.md](docs/SETUP.md#upgrading)).
  That matters beyond aliases: URLs here also carry `?token=`
  signed capabilities and `?filename=`. Names are never recycled —
  expired and revoked names stay taken — and revoking a generated
  or guest name stops future resolution, not a signed URL already
  issued or a session already redeemed
  ([TECHNICAL.md](./TECHNICAL.md) §12.5).
- **A chosen name publishes the file.** Guessable by construction,
  downloads only, behind an explicit public opt-in, never for guest
  uploads — and then it is public in full: bytes directly at
  `/s/name`, no expiry until revoked or the file is deleted,
  `Cache-Control: public, max-age=86400`, edge-cached up to
  10 MiB (larger: `max-age=0, must-revalidate`; Range `206` is
  `no-store` and uncached), scriptable types still sandboxed with
  `nosniff`. It survives `SIGNING_SECRET` rotation — revoking by
  name is the off switch, and there is no list endpoint, so a name
  you forget is a name you cannot revoke except by deleting the
  file. Revoke or delete purges only the local colo; other colos,
  browsers, and shared caches may serve their copy for up to a
  day. Publish only what may stay public for that long, plus a
  day. Limits are a separate pool: 10,000 live and 1,000 created
  per day per owner, against 50/200 for generated and guest names
  together (§12.5).
- **Bot tokens are encrypted at rest** (AES-256-GCM under your
  master key) and never returned by the API, written to a log, or
  put in errors. Log lines record route templates and internal IDs,
  not bodies, filenames, headers, chat IDs, or secrets (§17).
- **The channel must be private.** The setup wizard, dashboard,
  REST, and MCP all refuse a public channel when a bot is added or
  moved.

Details and reasoning: [TECHNICAL.md](./TECHNICAL.md) §12–§13.

## Authorization matrix

The four presets in code (`admin`, `files`, `upload_download`,
`read_only`), plus the rule no single scope expresses. The API also
accepts explicit scopes; holding all 12, however they were granted,
is admin. Scopes say *what*; the token's owner says *whose files*.

| Scope | Allows | Admin | Files | Upload & download | Read only |
|---|---|:---:|:---:|:---:|:---:|
| `uploads:create` | Create sessions; receive the part-write link | ✓ | ✓ | ✓ | — |
| `uploads:read` | Upload status and missing parts | ✓ | ✓ | ✓ | — |
| `uploads:complete` | Publish an upload | ✓ | ✓ | ✓ | — |
| `uploads:cancel` | Cancel an upload | ✓ | ✓ | ✓ | — |
| `files:read` | List and inspect own files, cleanup status — never bytes | ✓ | ✓ | ✓ | ✓ |
| `files:download` | File content, signed download links, and share aliases | ✓ | ✓ | ✓ | ✓ |
| `files:delete` | Delete own files | ✓ | ✓ | — | — |
| `channels:read` | List bots (including `chat_id`) and health | ✓ | — | — | — |
| `channels:write` | Add or edit bots | ✓ | — | — | — |
| `channels:delete` | Disable a bot | ✓ | — | — | — |
| `credentials:write` | Rotate or retire bot credentials | ✓ | — | — | — |
| `stats:read` | Instance-wide aggregate counts | ✓ | — | — | — |
| **All 12 together** | Tokens, Telegram errors, admin files/metadata, dashboard, root access to every file by ID | ✓ | — | — | — |

Not in the table: scopes do not split finer than this —
`files:download` cannot be had without minting signed URLs and
share aliases, and the `uploads:create` + `uploads:complete` pair
that mints guest invitations also uploads directly; there is no
invitation-only scope. Bot-pool and stats scopes are instance-wide (a
custom `channels:write` token manages everyone's bots); 11 of 12 is
not admin; a signed link is outside the matrix — minting checked,
using not, until expiry — and a published chosen name is outside
it until revoked. Contracts: [TECHNICAL.md](./TECHNICAL.md)
§11–§12.

## Trust boundaries

**Diagram — trust boundaries: scoped tokens and capabilities, shared channel, unencrypted chunks**

<img src="docs/diagrams/trust-boundaries.png" width="520" alt="Trust boundaries: clients with scoped tokens and signed links reach the Worker, which holds metadata and encrypted bot credentials in D1 and stores unencrypted file chunks through bots that can all read the shared private channel">

*Bot credentials are encrypted at rest; file chunks are not. Owners
are isolated by the API, not by Telegram.*

Read these before storing anything that matters.

- **A bot token is the channel.** Anyone holding one of your bot
  tokens can read the chunks in that channel — every owner's,
  because failover depends on bots reading each other's chunks.
  Owners are isolated by this API, not by Telegram.
- **Anyone who can read the channel can read the chunks.** Keep it
  private, keep the admin list to your bots, and remember nothing
  re-checks a channel you make public later.
- **Root is root.** A leaked admin token is a leaked instance.
- **Telegram and Cloudflare are trusted infrastructure.** This
  project does not protect your files from the platforms storing
  and serving them.
- **Your browser holds the token you paste**, in that origin's
  localStorage. Use a scoped token on machines you do not control —
  or better, don't.
- **The API docs are public by default** (`/docs`, `/openapi.json`,
  `/llms.txt`): the contract, not your instance — no data, no tokens,
  no console, and the source is public anyway. `ENABLE_API_DOCS=false`
  hides them if you would rather not advertise the surface.

## What is hardened

Contracts in [TECHNICAL.md](./TECHNICAL.md); the short list:

- `nosniff`/`no-referrer` on file responses, published aliases
  included; scriptable types (HTML/XML/SVG/XHTML) sandboxed in an
  opaque origin, media and PDF left playable
  ([§9](./TECHNICAL.md#9-downloads-and-range)).
- Read scopes never mint write credentials or return bytes ([§12.3](./TECHNICAL.md#123-signed-transfer-capabilities)).
- No per-request history rows in D1; only Telegram calls the client
  gave up on (failover-recovered ones included), at most 10 per
  request or cron run, root-only, pruned past 30 days
  ([§17](./TECHNICAL.md#17-observability-and-operations)).
- Floors on chosen token values and the signing secret (§12.1, §16);
  budgets on sessions, chunks, bodies, and parts
  ([§9.3](./TECHNICAL.md#93-memory-and-concurrency)), a counted cron
  budget, and cleanup that requeues a failed job whose items are
  still pending rather than stranding it (§10.2).
- Opaque random chunk names by default; SHA-256 verified before
  emitting (§6.3, §8.9, §13.1).
- Token management needs all 12 scopes; the last admin and your
  current token cannot be revoked ([§12.1](./TECHNICAL.md#121-api-tokens)).

## Limitations, plainly

- **File chunks are not encrypted.** Bot tokens are; file content
  is not. A private channel and opaque
  chunk names are the protection. If a file needs more than that,
  encrypt it before uploading.
- **`TELEGRAM_PRESERVE_FILENAMES` trades name privacy for a readable
  channel.** Off by default. On, newly sent single-part user
  documents carry their logical filename and MIME type, so channel
  members, a bot-token holder, and Telegram may see names and types
  that are themselves sensitive. Guest submissions, internal
  files, and multi-part files stay opaque; authorization is
  unchanged, nothing is encrypted by it, and the first physical
  upload of identical bytes keeps its identity (TECHNICAL.md §8.9).
- **Server-side deduplication is global**, so a deduplicated upload
  response reveals that identical chunk content already exists
  somewhere on the instance — not whose file holds it, but that it
  exists. Learning that costs transmitting the bytes. Preflight by
  digest is own-owner only, root included, with no global hash
  lookup: a digest alone reveals and adopts nothing of anyone
  else's, and guests have no preflight. Timing is not equalized;
  owners are trusted parties, not hostile tenants.
- **No key rotation tool.** One master key, one signing secret.
  Changing the signing secret breaks every outstanding signed link
  and generated/guest name: those alias rows carry a
  domain-separated HMAC of the secret that minted them — never the
  secret — and stop resolving under a new one. Published chosen
  names survive rotation by design; revoke them by name. That HMAC
  also lets a database reader test guesses at a weak, hand-chosen
  secret offline, which is one more reason to use a generated one.
  Losing the master key loses the stored bot tokens. Back both
  secrets up offline.
- **Single-copy storage.** Each chunk is one Telegram message, with
  no replication, and the database holds the only chunk maps.
- **No quotas or ownership transfer** between owners — sharing is
  short-lived capability links plus published chosen names, not
  access grants. Moving a file to another owner means re-uploading
  it under that owner: a new file ID, old signed links and
  published aliases still pointing at the old copy until it is
  deleted or they are revoked (global dedup means Telegram usually
  stores no new chunks). Some scopes stay instance-wide: aggregate stats and bot-pool
  management are not per-owner.
- **Beta.** Load testing has not been done, backup/restore is
  documented rather than rehearsed, a second real MCP client and
  Cloudflare's free tier are unverified, and the setup wizard is
  mock-tested rather than fresh-account tested
  ([TECHNICAL.md](./TECHNICAL.md) §18.4).

This is built for personal self-hosted operation, not hostile
multi-tenancy. If your owners do not trust each other, give them
separate instances.

## Token guidance

- **Use generated tokens, especially for administrators.** Leave the
  value blank, store the result in a password manager. A chosen
  value is for a token you genuinely must type.
- One token per client, device, or agent, with only the scopes it
  needs. A separate app or person gets a separate owner — a token
  alone is not isolation. Confirm with `GET /api/me` after minting.
- Never put tokens, bot tokens, signed links, or Telegram file URLs
  in logs, screenshots, issues, or public messages.
- Revoke first, investigate second. The incident playbook — leaked
  link, token, admin token, bot token, master key — is in
  [docs/SETUP.md](docs/SETUP.md#if-something-leaks).
