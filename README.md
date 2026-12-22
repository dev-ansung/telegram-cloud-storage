# ![Telegram Cloud Storage — self-hosted file storage with Telegram as the only backend, chunks striped across bots in one private channel](docs/banner.png)

Turn Telegram into your own cloud storage. Store large files, stream media, and connect your applications and AI agents — without running a dedicated storage server or paying traditional per-GB storage fees.

Self-hosted on Cloudflare Workers, powered by the Telegram Bot API. No VPS, no MTProto, no Telegram user sessions. Built for personal storage and developer workflows.

[Quick Start](#quick-start) · [Screenshots](#screenshots) · [REST API](#api-in-five-steps) · [MCP](#mcp) · [Design](DESIGN.md)

## Features

<table>
<tr>
<td align="center" width="33%" valign="top"><img src="docs/features/large-files.webp" width="300" alt="A document labeled 10 GiB"><br><strong>Large files</strong><br><sub>Up to 10 GiB; free-plan downloads ~400 MiB per request</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/parallel-transfers.webp" width="300" alt="Three bots each transferring a chunk"><br><strong>Parallel multi-bot transfers</strong><br><sub>Add bots, add parallelism</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/automatic-failover.webp" width="300" alt="A failed bot handing work to two healthy bots"><br><strong>Automatic failover</strong><br><sub>Recover through healthy bots</sub></td>
</tr>
<tr>
<td align="center" width="33%" valign="top"><img src="docs/features/deduplication.webp" width="300" alt="Two files sharing stored chunks"><br><strong>Deduplication</strong><br><sub>Stored chunks aren't re-sent</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/media-streaming.webp" width="300" alt="A video player with a seek bar"><br><strong>Media streaming</strong><br><sub>Play and seek with HTTP Range</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/resumable-uploads.webp" width="300" alt="Completed chunks and an upload resuming"><br><strong>Resumable uploads</strong><br><sub>Continue where you left off</sub></td>
</tr>
<tr>
<td align="center" width="33%" valign="top"><img src="docs/features/rest-mcp.webp" width="300" alt="A terminal with an MCP badge"><br><strong>REST &amp; MCP</strong><br><sub>For apps and AI agents</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/file-ownership.webp" width="300" alt="Two owners, each with their own files"><br><strong>Owner-scoped file access</strong><br><sub>Tokens see their owner's files</sub></td>
<td align="center" width="33%" valign="top"><img src="docs/features/serverless.webp" width="300" alt="A database in a cloud"><br><strong>Serverless</strong><br><sub>Cloudflare Workers + D1</sub></td>
</tr>
</table>

## Screenshots

Drop a file in, then open, download, share it by link or QR code,
or delete it:

![The files page: a drop zone, then every file with open, download, share, or delete](docs/screenshots/files.png)

Every chunk is inspectable — which bot holds it, its hash, message
id, and whether another file shares it:

<img src="docs/screenshots/file-details.png" width="620" alt="Admin file details: an 11-chunk video striped across four bots, each chunk with its bot, message id, and hash, one chunk shared with another file">

## How it works

Files split into 16 MiB chunks, striped across a pool of Telegram bots into one private channel. The Worker coordinates auth, placement, dedup, and streaming; D1 holds only metadata and chunk maps. Downloads reassemble chunks on the fly, SHA-256 verified. Re-uploading your own file hashes chunks in the browser first and skips sending the ones your storage already holds — own-owner only; guests and pinned uploads send their bytes. [System design](DESIGN.md).

## Quick start

You'll need **Node.js 24**, a Telegram account, and a Cloudflare account.

```bash
git clone https://github.com/dev-ansung/telegram-cloud-storage
cd telegram-cloud-storage
npm ci
npm run setup
```

**Beta:** the wizard is mock-tested, and neither it nor a fresh free-tier account is verified end to end — the free ceilings are counted and test-guarded, not load-tested ([DESIGN §12](DESIGN.md#12-capacity-arithmetic-assumptions-labelled-no-benchmarks)). Prefer each step yourself? Use the [manual setup](docs/SETUP.md#manual-setup).

The wizard guides you through creating one bot and a private channel (a public `@username` channel is refused), finds the channel from a marker post, creates D1, deploys to `workers.dev`, and verifies a test upload and download. Back up your credentials when prompted. Interrupted? Rerun `npm run setup` — it resumes and keeps your edits to the generated `.setup/wrangler.json` (custom domain, vars), and `npm run deploy` finds that config on its own. One bot is enough to start; add more in the dashboard (**Settings**) for parallel transfers and failover. [Setup guide](docs/SETUP.md) for custom domains, troubleshooting, and recovery.

## Usage

`/` is the simple files page — any valid token, phone-friendly. `/dashboard` is admin only (full 12-scope token; `/admin` redirects there): all owners' files, bots, tokens, chunk maps, and recent Telegram errors — request history stays in your own Cloudflare Workers Logs, no phone-home ([TECHNICAL.md](TECHNICAL.md#17-observability-and-operations) §17). Both are unauthenticated HTML; the token you paste stays in that origin's localStorage and is sent only as a Bearer header to same-origin `/api/*`. Use generated tokens, especially for administrators ([SECURITY.md](SECURITY.md)).

**Share** on a file shows its signed link as a QR code, a copy button, and native share where the browser has it — the QR is generated in the page, so no QR service sees the link. **Request a file** mints the other direction: one link (or QR) that lets anyone upload a single file, up to 1 GiB, into your files from a minimal page with no account or token. The link works for 15 minutes and one browser; an interrupted upload resumes by reopening the upload page in that browser and picking the same file, even after the link itself has expired. Signed and guest links are bearer secrets; short lifetimes are the control ([TECHNICAL.md](TECHNICAL.md#124-capability-based-sharing-guest-upload-invitations-atomic-redemption) §12.4). Either dialog can also make a **generated short link you can type** — `/s/sleepy-blue-panda-k7m9-x2p8`, same expiry, a less dense QR, revocable, and never reused. Generated names are an approved 64-bit convenience mode inside that short window, not a signed link's unguessability ([SECURITY.md](SECURITY.md)); signed links stay the default, and the choice for anything sensitive (§12.5). Revoking a generated or guest name blocks new resolution only — a signed URL already issued and a guest session already redeemed run to their own expiry.

A **chosen name publishes the file**: confirm it is public and `/s/vacation-2026` serves the bytes directly at that stable URL — no expiry until you revoke the name or delete the file, publicly cacheable for a day (edge-cached up to 10 MiB), and untouched by `SIGNING_SECRET` rotation. That is the image-hosting pattern: one custom alias per cover image, a stable `<img src="/s/…">`, edge hits with no per-view link-minting hop. Revoking by name is the off switch — there is no list endpoint, so keep the names you mint — and cached copies elsewhere may serve for up to a day after revoke or delete (§12.5).

### API in five steps

Bearer token with the matching scope; [full contract](TECHNICAL.md#11-rest-api-contract) §11. Your instance also documents itself: **`/docs`** for people, **`/openapi.json`** (OpenAPI 3.1, paths generated from the router) and **`/llms.txt`** (the flow and its gotchas) for agents — public, no token field, off with `ENABLE_API_DOCS=false`.

**One chunk or less (16 MiB by default) is one request** — raw bytes in, the published file back, same dedup and limits as multipart. Send an `Idempotency-Key` per logical upload: it is bound to the bytes, so a retry after a lost response returns the original file and different bytes under it are a `409` ([§8.8](TECHNICAL.md#88-single-request-upload-the-same-lifecycle-one-round-trip)).

```bash
curl -sS --fail-with-body "$BASE/api/files?filename=subtitle.zh.srt" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: $UPLOAD_KEY" \
  -H 'Content-Type: application/x-subrip' \
  --data-binary @subtitle.zh.srt
```

Larger files, resume, a pinned bot, or preflight skipping bytes your storage already holds — multipart:

1. `POST /api/uploads` `{filename, mime_type, size}` (optional `channel` pin, `allow_failover`, `Idempotency-Key`) → `201` with `upload_id`, `upload_url`, `chunk_size`, `total_chunks`, `part_assignments`, `expires_at`.
2. `PUT` each part's raw bytes to `upload_url` with `/{part_number}` inserted before `?token=...` — the signed capability authorizes it, no bearer token. One part in flight per bot; scheduling is client-side.
3. `GET /api/uploads/{id}` — accepted/missing parts and current assignments. This is the resume endpoint.
4. `POST /api/uploads/{id}/complete` — publish (file ID = upload ID).
5. `GET /api/files/{id}/content` or `POST /api/files/{id}/download-url` for a signed link (both `files:download`; link lifetime is instance-wide, `DOWNLOAD_TTL_SECONDS`, not per link).

Zero-byte files are rejected. Deleting hides a file immediately (`202`) — except cached copies of a published alias, which may serve up to a day (§12.5); Telegram message removal is asynchronous, best effort. Signed URLs are bearer credentials until they expire — never put them, tokens, or Telegram file URLs in logs or public messages.

### MCP

Stateless Streamable HTTP at `POST /mcp`, scoped bearer token on every request; `tools/list` shows only what the scopes allow. Tools never carry file bytes — `create_upload` returns a signed part-URL template, `get_download_url` a signed download URL. [Tool contract](TECHNICAL.md#15-mcp-contract) §15.

```bash
claude mcp add --transport http telegram-storage https://storage.example.com/mcp \
  --header "Authorization: Bearer YOUR_SCOPED_API_TOKEN"

export TELEGRAM_STORAGE_TOKEN=YOUR_SCOPED_API_TOKEN
codex mcp add telegram-storage --url https://storage.example.com/mcp \
  --bearer-token-env-var TELEGRAM_STORAGE_TOKEN
```

Give an agent only the scopes it needs, under its own owner if it should not touch your files: a non-admin token reaches only its owner's files (another owner's file ID is a plain 404), while a full 12-scope token is admin for the whole instance, whichever owner it belongs to.

## Configuration

Worker vars, all optional: `CHUNK_SIZE` 16 MiB (capped at 20 MiB — the Bot API download limit, not just uploads), `MAX_FILE_SIZE` 10 GiB, `UPLOAD_TTL_SECONDS` 3600, `DOWNLOAD_TTL_SECONDS` 900, `ENABLE_API_DOCS` on, `TELEGRAM_PRESERVE_FILENAMES` off (on: new single-part user files keep their name and type in Telegram, [§8.9](TECHNICAL.md#89-document-identity-at-the-send-boundary-opaque-by-default-opt-in-names)). Caps, the rest, and the 5-minute cron (cleanup, expired-upload reclaim, retention): [§16](TECHNICAL.md#16-configuration-contract).

## Project status & limitations

**v0.1.0-beta**, running in a real deployment, scoped for personal self-hosted operation ([CHANGELOG.md](CHANGELOG.md)). No load test, backup/restore documented not rehearsed, wizard and a fresh free-tier account unverified end to end, MCP verified with the official client in tests only. Gates: [§18.4](TECHNICAL.md#184-production-release-gates).

- **Single-copy storage.** Each chunk is one Telegram message, no replication. Every bot dead, channel deleted, or D1 lost = data gone. Keep independent backups of irreplaceable data.
- **Ownership is API-level.** The normal file list is own-owner only, even for the admin (all owners = dashboard); no quotas, transfer, or sign-up; sharing is short-lived capability links, plus published custom aliases — standing public names until revoked (§12.4–§12.5). Server-side dedup is global, so `deduplicated: true` reveals identical chunk content exists somewhere on the instance, and every bot can read the shared channel. `stats:read` and bot management stay instance-wide (TECHNICAL.md §12).
- **Telegram limits apply** — file size, rate limits, permissions, availability. A rate-limited origin bot never triggers failover: a wait of 60 seconds or less is waited out in-request, a longer one surfaces at once. A send whose outcome is ambiguous can leave a permanently unreferenced message (TECHNICAL.md §10.3).
- **Chunks are not encrypted.** A private channel and opaque random names are the protection — the names unless you opt single-part files into real ones (§8.9); encrypt before uploading if you need more. Bot tokens are encrypted.
- **Plan limits are file-size limits.** A download is 2 Telegram fetches per chunk in one Worker request, so on the free plan's 50 subrequests a full GET past 25 chunks (~400 MiB at defaults, less with retries or failover) fails mid-stream — the server does not split it; use Range requests from a client that sends them, or a paid plan. Published aliases of 10 MiB or less are the exception: edge-cache hits fetch nothing from Telegram ([DESIGN §12](DESIGN.md#12-capacity-arithmetic-assumptions-labelled-no-benchmarks)).
- **Key management.** One master key (version `1`), one signing secret, no rotation tool; changing either is manual and breaking — except published custom aliases, which survive `SIGNING_SECRET` rotation and stop only when revoked by name or deleted (TECHNICAL.md §13).

Detail: [DESIGN.md §14](DESIGN.md#14-limitations-and-validation-gaps) · [SECURITY.md](SECURITY.md).

## Development

```bash
npm ci
npm --prefix web ci     # web/ is a separate package; check rebuilds it
cp .env.example .dev.vars   # fill in both secrets, for wrangler dev
npx wrangler d1 migrations apply telegram-cloud-storage --local
npm run dev
npm run check           # Biome lint + typecheck + web freshness + tests
```

Page changes: edit `web/`, run `npm run build:web`, commit the regenerated `src/http/admin-html.ts` / `root-html.ts` with it — `check` fails if either is stale. README screenshots are regenerated from demo fixtures by `scripts/screenshots.mjs`; `docs/banner.png` and `docs/features/` are supplied artwork. Tests use a mock Telegram API and SQLite fake D1; no live end-to-end suite ([§18](TECHNICAL.md#18-testing-and-release-gates)).

## Documentation

| Document | Purpose |
|---|---|
| [Setup](docs/SETUP.md) | Install, custom domains, troubleshoot, recover |
| [Design](DESIGN.md) | Architecture, patterns, trade-offs, limitations |
| [Technical](TECHNICAL.md) | Contracts, invariants, implementation |
| [Security](SECURITY.md) | Trust boundaries, vulnerability reporting |
| [Changelog](CHANGELOG.md) | Releases and known limitations per version |

## License

MIT — see [LICENSE](LICENSE).
