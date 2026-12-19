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

## Security model

- **API tokens are the gate.** Every API and MCP request carries a
  bearer token with explicit scopes; there are no cookies, sessions,
  or passwords. Only a SHA-256 hash is stored, the plaintext is
  shown once, and revocation takes effect immediately.
- **Owners separate files.** Each token belongs to one owner. The
  normal file list shows only that owner's files — the admin's too —
  and another owner's file ID answers 404, the same as a file that
  does not exist. Telemetry archives are system-owned and
  admin-only.
- **A full 12-scope token is root.** Whichever owner it belongs to,
  it can reach every file by ID, see all owners in the dashboard,
  manage tokens and bots, and read telemetry. Treat it as a
  superuser credential, not a daily driver.
- **Signed links are bearer credentials.** A download or upload link
  is HMAC-signed, scoped to one file or session, and short-lived —
  and anyone holding it can use it until it expires. Minting one is
  ownership-checked; using one is not, which is what makes a link
  shareable. There is no per-link revocation.
- **Bot tokens are encrypted at rest** (AES-256-GCM under your
  master key) and never returned by the API, written to telemetry,
  or put in errors. Telemetry records operations, not bodies,
  filenames, headers, chat IDs, or secrets.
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
| `files:download` | File content and signed download links | ✓ | ✓ | ✓ | ✓ |
| `files:delete` | Delete own files | ✓ | ✓ | — | — |
| `channels:read` | List bots (including `chat_id`) and health | ✓ | — | — | — |
| `channels:write` | Add or edit bots | ✓ | — | — | — |
| `channels:delete` | Disable a bot | ✓ | — | — | — |
| `credentials:write` | Rotate or retire bot credentials | ✓ | — | — | — |
| `stats:read` | Instance-wide aggregate counts | ✓ | — | — | — |
| **All 12 together** | Tokens, telemetry, admin files/metadata, dashboard, root access to every file by ID | ✓ | — | — | — |

Three things the table cannot show. First, bot-pool and stats scopes
are instance-wide, not per-owner — a custom token with
`channels:write` manages everyone's bots. Second, 11 of 12 scopes
is not admin: token management, telemetry, and the all-owners view
need the full set. Third, a signed link is outside the matrix
entirely — minting one is scope- and ownership-checked, using one
is not, until it expires. Contracts:
[TECHNICAL.md](./TECHNICAL.md) §11–§12.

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

## What is hardened

- Stored files are served with `nosniff` and `no-referrer`, and
  scriptable types (HTML, XML, SVG, XHTML) additionally in a
  sandboxed opaque origin, so an uploaded page cannot run on your
  storage origin or reach its token storage. Media and PDF keep
  normal playback and Range streaming.
- Read scopes do not mint write credentials: an upload status check
  without `uploads:create` returns no part-write link, and
  `files:read` alone never returns bytes.
- Telemetry is admin-only and its queries and stored fields are
  bounded; health checks, CORS preflights, and unauthenticated 404s
  write no rows.
- Chosen token values have a length floor (12 characters, 16 for a
  full admin token) and common passwords are refused; the signing
  secret has a floor too.
- Bounded budgets: live upload sessions per owner, chunks per file,
  request bodies, part sizes, and cron cleanup work, with cleanup
  jobs that requeue rather than strand work.
- Chunks get opaque random document names in Telegram — no filename,
  no part grouping.
- Chunk bytes are SHA-256 verified before a download emits them.
- Token management requires the full scope set, so a limited token
  cannot escalate itself; the last admin and your current token
  cannot be revoked out from under you.

## Limitations, plainly

- **File chunks are not encrypted.** Bot tokens and telemetry
  archives are; file content is not. A private channel and opaque
  chunk names are the protection. If a file needs more than that,
  encrypt it before uploading.
- **Deduplication is global**, so a deduplicated upload response
  reveals that identical chunk content already exists somewhere on
  the instance — not whose file holds it, but that it exists.
- **No key rotation tool.** One master key, one signing secret.
  Changing the signing secret breaks every outstanding signed link;
  losing the master key loses the stored bot tokens and telemetry
  archives. Back both up offline.
- **Single-copy storage.** Each chunk is one Telegram message, with
  no replication, and the database holds the only chunk maps.
- **No sharing, quotas, or ownership transfer** between owners, and
  some scopes stay instance-wide: aggregate stats and bot-pool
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
  needs, under its own owner if it should not touch your files.
- Never put tokens, bot tokens, signed links, or Telegram file URLs
  in logs, screenshots, issues, or public messages.
- Revoke first, investigate second. The incident playbook — leaked
  link, token, admin token, bot token, master key — is in
  [docs/SETUP.md](docs/SETUP.md#if-something-leaks).
