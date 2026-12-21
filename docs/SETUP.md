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
login. And it only means anything once `workers.dev` is off (above).

## If something leaks

- **A signed download link.** It works for anyone until it expires
  (15 minutes by default) and there is no per-link revocation. If
  waiting is not an option: delete the file, or rotate
  `SIGNING_SECRET` — that invalidates **every** outstanding link at
  once, signed and short alike, and touches nothing else.
- **A short link.** Revoke the name in the dialog that minted it (or
  `POST /api/aliases/revoke`): new resolution stops at once, and the
  name is never recycled. A signed URL already issued through it and
  a guest session already redeemed run to their own short expiry —
  rotate `SIGNING_SECRET`, delete the file, or cancel the session if
  that window matters. The name may also sit in Cloudflare access
  logs, since it rides in a URL path (SECURITY.md).
- **An API token.** Revoke it in **Settings → Tokens** (or
  `DELETE /api/tokens/{id}`). Revocation is immediate; the value can
  never be reused. Then filter Cloudflare Workers Logs on that
  token ID to see what it did, within log retention (7 days free). Signed links it already minted live
  until their own expiry — rotate `SIGNING_SECRET` if that matters.
- **The admin (root) token.** Mint a replacement first (the server
  refuses to revoke the last admin or the token you are using), switch
  to it, revoke the leaked one, rotate `SIGNING_SECRET`, and check
  Workers Logs for token, bot, and file changes. If you no longer hold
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
  the channel is download failover).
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
- **Changing `SIGNING_SECRET`** invalidates every outstanding link,
  signed and short alike — short links are bound to the secret that
  minted them and are never re-signed under a new one. Tokens and
  stored files are unaffected. Applying migration `0009` does the
  same to short links minted before it, by design; mint new ones.
- **D1 writes blocked for the day.** The free tier stops writes at
  100,000 rows/day (indexes count) until 00:00 UTC; reads and data
  are unaffected. Deploying code still works, applying a migration
  may not — re-run `wrangler d1 migrations apply ... --remote` after
  the reset and confirm `GET /api/telegram-errors` reports
  `available: true`. Sanity-check the budget against production the
  same way the suite prices it ([TECHNICAL.md](../TECHNICAL.md)
  §17, `test/d1-write-budget.test.ts`): note the database's rows
  written in Cloudflare's D1 analytics, upload one small unique
  file on an otherwise idle instance, and compare the delta with
  the test's number for your bot count (52 at four bots, plus any
  cron work that landed in the window). A large gap means the model
  or the deployment drifted; the exact test is the regression guard,
  this is the occasional reality check.
- **Data loss.** Single copy, D1 holds the only chunk maps: every
  bot dead, channel deleted, or D1 lost = data gone. Keep
  independent backups and export D1 regularly ([Backups](#backups)).
