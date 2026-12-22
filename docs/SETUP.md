# Setup guide

Most people should start with the setup wizard in the
[README Quick Start](../README.md#quick-start). This guide covers the
generated wizard config, manual installation, custom domains, and
troubleshooting and recovery.

## If you used the setup wizard

**Beta:** the wizard is mock-tested and has not yet been verified
end to end on a fresh Cloudflare account, and Cloudflare free-tier
compatibility is unverified. The manual steps below are the fallback
if it misbehaves.

**Diagram — idempotent provisioning: verify Telegram, provision, deploy, bootstrap (beta wizard)**

<img src="diagrams/onboarding.png" width="520" alt="Onboarding: the setup wizard connects a Telegram bot and private channel, provisions D1, deploys the Worker with its secrets, bootstraps the admin token, and verifies a test transfer">

*One bot is enough to start. If a step is interrupted, rerun
`npm run setup` to resume instead of deleting what it created.*

The wizard sets up one bot on `workers.dev` and refuses a public
channel (a public `@username` — anyone could read the chunks): make
it private (channel → Edit → Channel Type → Private) or use a new
private one, and keep it private. Adding or moving a bot runs the
same check; nothing re-checks a channel made public later. Add more
bots in the dashboard (**Settings**), each an administrator of the
same private channel. [Custom domains](#custom-domains) moves you
off `workers.dev`.

It writes a generated config to `.setup/wrangler.json`. Keep `.setup/`
local: do not commit it, and do not delete it between deploys.
`npm run deploy` detects that config automatically when it exists
(and otherwise falls back to the tracked `wrangler.jsonc`, the manual
install). **Other Wrangler commands for a wizard install must still
pass it explicitly**, for example:

```bash
npm run deploy
npx wrangler d1 migrations apply telegram-cloud-storage --remote --config .setup/wrangler.json
```

Without `--config`, Wrangler reads the tracked `wrangler.jsonc`
template instead, which still has placeholder values. The manual
commands below are the opposite case: they assume you edited
`wrangler.jsonc` yourself, so they take no `--config` — and if a
`.setup/wrangler.json` is also lying around, `npm run deploy` will
prefer it, so pass `-- --config wrangler.jsonc` to override.

Rerunning the wizard merges into `.setup/wrangler.json` instead of
rewriting it: your `routes`/custom domain, `workers_dev`, vars, cron,
and other keys are kept, while the wizard updates the worker name,
entry point, account, and database it owns. A corrupt config is an
error, never silently replaced.

## Manual setup

You need a Telegram account, a Cloudflare account, and **Node.js
24** (what CI uses; the tests need `node:sqlite`). Values below are
examples.

### 1. Bots and channel (Telegram)

1. Create one or more bots with [@BotFather](https://t.me/BotFather)
   (`/newbot`) and save each token. More bots = more parallel parts.
2. Create **one private channel** and add every bot as an
   administrator with post and delete permission — delete is what
   lets physical cleanup remove messages.
3. Note the channel's numeric `chat_id` (like `-1001234567890`),
   e.g. by forwarding a channel message to a chat-ID helper bot
   you trust.

Same channel for all bots is what makes sibling failover work.

### 2. Database, deploy, secrets (Cloudflare)

```bash
git clone https://github.com/dev-ansung/telegram-cloud-storage
cd telegram-cloud-storage
npm ci
npx wrangler login
npx wrangler d1 create telegram-cloud-storage   # note the database_id
```

Edit `wrangler.jsonc` (a template): replace `YOUR_DATABASE_ID`,
and either replace `storage.example.com` with a hostname **in a
Cloudflare zone on your account** (`custom_domain` requires it) or
delete the `routes` block to use `*.workers.dev`.

```bash
npx wrangler d1 migrations apply telegram-cloud-storage --remote
npm run deploy
```

Now the two secrets. Generate, **back up**, then store them —
losing `MASTER_ENCRYPTION_KEY` makes stored bot tokens
unrecoverable:

```bash
MASTER_ENCRYPTION_KEY=$(openssl rand -base64 32)   # exactly 32 bytes, base64
SIGNING_SECRET=$(openssl rand -base64 48)
echo "$MASTER_ENCRYPTION_KEY"; echo "$SIGNING_SECRET"   # save both offline now
printf %s "$MASTER_ENCRYPTION_KEY" | npx wrangler secret put MASTER_ENCRYPTION_KEY
printf %s "$SIGNING_SECRET" | npx wrangler secret put SIGNING_SECRET
```

Config is validated before routing: `/healthz` returns 500 until
valid secrets are set. After that,
`GET https://storage.example.com/healthz` returns `{"ok":true}`.

### 3. First API token

The first token is created directly in D1 as a SHA-256 hash. This one has all 12 scopes (admin — treat it
like a password):

```bash
export TOKEN="tcs_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
echo "$TOKEN"   # save it; only the hash is stored
HASH=$(node -e 'console.log(require("crypto").createHash("sha256").update(process.env.TOKEN).digest("hex"))')
npx wrangler d1 execute telegram-cloud-storage --remote --command \
"INSERT INTO api_tokens (id, name, token_hash, scopes_json, created_at) VALUES ('tok_admin', 'admin', '$HASH', '[\"uploads:create\",\"uploads:read\",\"uploads:complete\",\"uploads:cancel\",\"files:read\",\"files:download\",\"files:delete\",\"channels:read\",\"channels:write\",\"channels:delete\",\"credentials:write\",\"stats:read\"]', strftime('%Y-%m-%dT%H:%M:%SZ','now'));"
```

`owner_id` defaults to the seeded `Default` owner
(`owner_default`). After this, manage tokens in **Settings →
Tokens**: one per client, assigned to an owner, preset or explicit
scopes. Prefer generated tokens
([SECURITY.md](../SECURITY.md#token-guidance)); a chosen value needs
12+ characters (16 for admin), common passwords refused.

### 4. Register bots, upload a file

Open `https://storage.example.com/dashboard`, paste the admin
token, and in **Settings** use **Add bot** per bot (bot token +
channel `chat_id`; name defaults to the bot's username). The Worker
runs the `getMe`/`getChat` and private-channel checks above before
saving; post/delete permission is exercised on first use, so set
both when adding the bot to the channel.

Then open `https://storage.example.com/` and drop a file.

## Free tier, plainly

The ceilings a free-plan install lives under; a fresh
free-tier account is still unverified end to end, and free CPU may
bind first (DESIGN.md §12).

- **Big downloads fail mid-stream.** A chunk is two Telegram
  fetches inside one Worker request, so at 50 external subrequests
  a full GET past 25 chunks (~400 MiB at default 16 MiB chunks)
  cannot finish — it errors partway rather than refusing, and
  retries or failover lower the line. Use a Range client
  (≤25 chunks a request) or a paid plan; the bundled pages send a
  plain GET, so they hit this. One exception: a published custom
  alias of 10 MiB or less served from the edge cache fetches
  nothing from Telegram (TECHNICAL.md §12.5).
- **~1,900 small files a day, as arithmetic.** D1 allows 100,000
  rows written a day and a small unique upload costs 52 at four
  enabled bots: 100,000 / 52 ≈ 1,900. That is a ceiling, not a
  promise — deletes, retries, and everything else that writes
  spend the same budget.
- **Big deletions take hours.** Cron is budgeted to ~10 cleanup
  items a five-minute run (a budget-stopped job stays due for the
  next run; only real failures back off), so removing a 640-chunk
  file's messages runs for hours. The file itself is hidden right
  away — except cached copies of a published alias, which may
  serve for up to a day after deletion.

## Custom domains

A custom domain needs a hostname **in a Cloudflare zone on your
account** (`custom_domain` requires it). Manual installs set it in
step 2. For a wizard install, add
a `routes` block to `.setup/wrangler.json`:

```json
"routes": [
  {
    "pattern": "storage.example.com",
    "custom_domain": true
  }
]
```

Then redeploy (`npm run deploy` picks up the generated config) and
check the new origin:

```bash
npm run deploy
curl https://storage.example.com/healthz   # {"ok":true}
```

Your pasted token lives in that origin's localStorage, so paste it
again on the new hostname. Point API and MCP clients at the new
origin too.

**Then turn `workers.dev` off.** Adding a custom domain does not
remove the `*.workers.dev` address — the same Worker keeps answering
on both, so any Cloudflare Access, WAF, or rate-limit rule you put on
your domain is bypassed by anyone using the old hostname. Set
`"workers_dev": false` in the same config file and redeploy, then
confirm the old address no longer answers.

## API docs

Public by default, on your own origin: `/docs` (human reference),
`/openapi.json` (OpenAPI 3.1), `/llms.txt` (agent guide), `/docs.md`.
They carry no instance data, no tokens, and no console — defaults are
labelled defaults and examples are synthetic. To hide them, set
`"ENABLE_API_DOCS": "false"` in your config's `vars` and redeploy;
all five docs routes answer a plain 404 and the API is untouched.
Anything else unrecognised is a config error, so a typo cannot
silently publish or hide them. Detail: TECHNICAL.md §11.4, §16.

## Recognizable files in Telegram (optional)

By default every document in the channel is a random
`chunk_<uuid>.bin`. Set `"TELEGRAM_PRESERVE_FILENAMES": "true"` in
your config's `vars` and redeploy, and newly uploaded single-part
files of yours (one chunk or less, 16 MiB by default) keep their
filename and type in Telegram instead. Guest submissions,
internal files, and multi-part files stay opaque; a duplicate of bytes
already stored sends nothing, so it keeps the first upload's name;
nothing already stored is renamed. Anyone who can read the channel
may then see those names and types — that is the trade. Rerunning
setup preserves the setting. Detail: TECHNICAL.md §8.9, §16.

## Optional: Cloudflare Access

The token is the gate; Access is a second one for the dashboard page
if you want it. In Cloudflare Zero Trust, add a self-hosted
application for `storage.example.com/dashboard` with your own email
as the policy. Scope it to that path only: putting Access in front
of `/api`, `/mcp`, or `/transfer` breaks API clients, agents, and
signed links, which authenticate with tokens and cannot do a browser
login; in front of `/s/` it unpublishes your custom aliases, which
are public by design (TECHNICAL.md §12.5). And it only means anything once `workers.dev` is off (above).

## Upgrading

Read the CHANGELOG's Unreleased entry first, then check two things
a pull does not do for you.

**Observability.** Your config needs exactly this — Workers Logs on
for the structured per-request line, invocation logs off because
they carry request URLs, and URLs here carry `?token=` signed
capabilities, share aliases in the path, and `?filename=`:

```json
"observability": {
  "enabled": true,
  "logs": { "enabled": true, "invocation_logs": false }
}
```

The shipped template and a fresh wizard config have it. A manual
config you already edited does not get it automatically, and a
wizard rerun keeps a pre-existing `observability` block as-is — so
verify the block in the config you deploy with, don't assume it.

**Migrations, in order.** Export D1 first if you want the old
telemetry ([Backups](#backups)): `0012` drops those tables. If
`0007`–`0010` are pending, take a brief maintenance window — apply
all migrations, then deploy immediately; new code expects that
schema, and old code should not sit on it. If only `0012` is
pending, the code can deploy first: Telegram-error rows degrade to
console lines until it is applied.

```bash
npx wrangler d1 migrations apply telegram-cloud-storage --remote
# wizard install: add --config .setup/wrangler.json
npm run deploy
```

Verify with an admin token: `GET /api/telegram-errors` reports
`"available": true`. What lands there is one row per Telegram call
the client gave up on — failover-recovered failures included — at
most 10 per request or cron run, pruned past 30 days.

## If something leaks

- **A signed download link.** It works for anyone until it expires
  (15 minutes by default) and there is no per-link revocation. If
  waiting is not an option: delete the file, or rotate
  `SIGNING_SECRET` — that invalidates every outstanding signed
  link and generated/guest name at once, and touches nothing else.
  Published custom aliases survive it; revoke those by name. Logs
  won't attribute it: a signed link carries no token ID, so rotation
  is the real control, not investigation.
- **A generated or guest short link.** Revoke the name in the dialog
  that minted it (or `POST /api/aliases/revoke`): new resolution
  stops at once, and the name is never recycled. A signed URL
  already issued through it and a guest session already redeemed
  run to their own short expiry — rotate `SIGNING_SECRET`, delete
  the file, or cancel the session if that window matters. The name
  may also sit in Cloudflare access logs, since it rides in a URL
  path (SECURITY.md).
- **A published custom alias.** It has no expiry and rotation does
  not kill it: revoke it by name (`POST /api/aliases/revoke`) or
  delete the file. There is no list endpoint, so keep your own
  record of names you mint. Revoke/delete purges only the local
  colo — other colos, browsers, and shared caches may serve their
  copy for up to a day; nothing recalls those.
- **An API token.** Revoke it in **Settings → Tokens** (or
  `DELETE /api/tokens/{id}`). Revocation is immediate; the value can
  never be reused. Then filter Cloudflare Workers Logs on that
  token ID, within log retention (7 days free): the lines show route
  templates, status, timing, and bytes — not which files, since no
  file ID or name is logged. Signed links it already minted carry no
  token ID and live until their own expiry, so rotate
  `SIGNING_SECRET` if that window matters; that, not the logs, is
  the control.
- **The admin (root) token.** Mint a replacement first (the server
  refuses to revoke the last admin or the token you are using), switch
  to it, revoke the leaked one, rotate `SIGNING_SECRET`, and check
  Workers Logs for token, bot, and file changes. Published custom
  aliases survive that rotation and cannot be listed — revoke any
  name the attacker may have minted, if you know it, or delete the
  files it could point at. If you no longer hold
  any admin token, mint one directly in D1 — see **Lost admin token**
  below.
- **A bot token.** Revoke it at BotFather first — that is the real
  credential — then rotate the destination's credential in the
  dashboard with the new token. Chunks recorded under the old
  credential version read through sibling failover meanwhile
  (TECHNICAL.md §4.3).
- **The master key.** Assume every stored bot token is known: revoke
  them all at BotFather, set a new `MASTER_ENCRYPTION_KEY`, and
  re-enter the bot tokens. There is no rotation tool
  (TECHNICAL.md §13.1).

## Backups

D1 holds the only chunk maps, tokens, and bot credentials; Telegram
holds the bytes. Back up both secrets offline, and export D1 on
whatever schedule you can stand to lose:

```bash
npx wrangler d1 export telegram-cloud-storage --remote --output backup.sql
# wizard install: add --config .setup/wrangler.json, and use its database name
```

Restore is a new D1 database loaded from that file
(`npx wrangler d1 execute <new-db> --remote --file backup.sql`),
pointed at by your config, with the **same** `MASTER_ENCRYPTION_KEY`
— a different key cannot read the stored bot tokens. This is
documented, not rehearsed (TECHNICAL.md §18.4): try it once on a
throwaway database before you need it.

## Troubleshooting and recovery

- **Setup was interrupted.** Rerun `npm run setup` to resume. Keep
  `.setup/` and the credentials you backed up; do not start by
  deleting the Worker, database, bot, or channel it already made.
- **The marker post is not found.** The bot must be an administrator
  of the private channel, with post and delete permission, and the
  exact marker must go up as a new channel post after the wizard
  asks for it. Use a dedicated bot for this instance rather than one
  another application is already polling.
- **No `workers.dev` subdomain.** Set one up for the account in the
  Cloudflare dashboard, then rerun `npm run setup`. The wizard cannot
  guess your deployed URL without it.
- **`/healthz` returns 500.** Missing/invalid secrets 500 every
  route (step 2). Check both are set and `MASTER_ENCRYPTION_KEY` is
  base64 for exactly 32 bytes; if bot tokens are already stored,
  restore the backed-up key, don't generate a new one. `{"ok":true}`
  proves config loads; a real transfer proves storage.
- **A bot cannot post, or cleanup never removes messages.** Check
  step 1: every bot administers the *same* private channel, with
  post **and** delete permission (delete is cleanup; a sibling in
  the channel is download failover). Fixing permissions helps future
  jobs only: a job already `partial` or `failed` is not retried, and
  its messages stay in the channel until you remove them by hand.
- **Lost admin token.** If you still control the Cloudflare account,
  mint a new one directly in D1 as in
  [step 3](#3-first-api-token), with two changes: give it a new
  unique `id` (for example `tok_admin_recovery`) instead of
  `tok_admin`, which already exists, and — for a wizard install —
  add `--config .setup/wrangler.json` to the
  `wrangler d1 execute` command. Then revoke the lost token in the
  dashboard (**Settings → Tokens**). Nobody else can do this for
  you: there is no account recovery service behind a self-hosted
  instance.
- **Lost master key.** Stored bot tokens are gone; re-enter bot tokens by hand. No rotation tool
  ([TECHNICAL.md](../TECHNICAL.md) §13.1).
- **Changing `SIGNING_SECRET`** invalidates every outstanding signed
  link and generated/guest name — those are bound to the secret
  that minted them and are never re-signed under a new one.
  Published custom aliases survive by design; revoke them by name
  if they should stop. Tokens and stored files are unaffected.
  Applying migration `0009` does the same to generated/guest names
  minted before it, by design; mint new ones.
- **D1 writes blocked for the day.** The free tier stops writes at
  100,000 rows/day (indexes count) until 00:00 UTC; reads and data
  are unaffected. Deploying code still works, applying a migration
  may not — re-run `wrangler d1 migrations apply ... --remote` after
  the reset and confirm `GET /api/telegram-errors` reports
  `available: true`. Sanity-check the budget against production the
  same way the suite prices it ([TECHNICAL.md](../TECHNICAL.md)
  §17, `test/d1-write-budget.test.ts`): warm the admin token with
  one request first (a cold token's `last_used_at` touch is +1 row,
  and it recurs after five idle minutes), note the database's rows
  written in Cloudflare's D1 analytics, upload one small unique
  file on an otherwise idle instance, and compare the delta with
  the test's number — 52 at four enabled bots, +2 if you sent an
  idempotency key, plus any cron work that landed in the window.
  Rows read have their own cap; don't mix the two counters. A large
  gap means the model or the deployment drifted; the exact test is
  the regression guard, this is the occasional reality check.
- **Data loss.** Single copy, D1 holds the only chunk maps: every
  bot dead, channel deleted, or D1 lost = data gone. Keep
  independent backups and export D1 regularly ([Backups](#backups)).
