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

The wizard sets up one bot and deploys the Worker to `workers.dev`. It
refuses a public channel — one with a public `@username` — because
anyone could read the stored file chunks; make the channel private
(channel → Edit → Channel Type → Private) or use a new private one.
Keep it private afterwards too. Adding a bot or moving one to a
different chat — dashboard, REST, or MCP — runs the same check and
refuses a public channel, but nothing re-checks a channel you make
public later. Add more bots later in the dashboard
(**Settings**) — every bot must be an administrator of the same
private channel — and see [Custom domains](#custom-domains) to move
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

If setup was interrupted, rerun `npm run setup` to resume rather than
deleting the resources it already created.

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

All bots must admin the *same* channel — that is what lets a
sibling retrieve a dead bot's chunks.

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
losing `MASTER_ENCRYPTION_KEY` makes stored bot tokens (and
telemetry archives) unrecoverable:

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

`owner_id` defaults to the seeded
`Default` owner (`owner_default`). After this, manage tokens in the
dashboard (**Settings → Tokens**): one per client or device, each
assigned to an owner (existing, or a new name), from a preset
(Admin, Files, Upload & download, Read only) or explicit scopes.
**Prefer generated tokens, especially for administrators** — leave
the value blank and store what it gives you in a password manager.
A value you choose yourself is allowed (minimum 12 characters, 16
for a full admin token, common passwords refused), but it is a
convenience for a token you must type, not the default.

### 4. Register bots, upload a file

Open `https://storage.example.com/dashboard`, paste the admin
token, and in **Settings** use **Add bot** per bot (bot token +
channel `chat_id`; name defaults to the bot's username). The
Worker checks the token and channel access with `getMe`/`getChat`
before saving, and refuses a public channel. Post/delete permission is exercised on first use,
so set both when adding the bot to the channel.

Then open `https://storage.example.com/` and drop a file.

## Custom domains

The wizard deploys to `workers.dev` only. A custom domain needs a
hostname **in a Cloudflare zone on your account** (`custom_domain`
requires it).

Manual installs set this up front in step 2 above, by replacing
`storage.example.com` in `wrangler.jsonc`. For a wizard install, add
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
  `SIGNING_SECRET` — that invalidates **every** outstanding signed
  upload and download link at once, and touches nothing else.
- **An API token.** Revoke it in **Settings → Tokens** (or
  `DELETE /api/tokens/{id}`). Revocation is immediate; the value can
  never be reused. Then read the telemetry audit filter for that
  token ID to see what it did. Signed links it already minted live
  until their own expiry — rotate `SIGNING_SECRET` if that matters.
- **The admin (root) token.** Mint a replacement first (the server
  refuses to revoke the last admin or the token you are using), switch
  to it, revoke the leaked one, rotate `SIGNING_SECRET`, and audit
  telemetry for token, bot, and file changes. If you no longer hold
  any admin token, mint one directly in D1 — see **Lost admin token**
  below.
- **A bot token.** Revoke it at BotFather first — that is the real
  credential — then rotate the destination's credential in the
  dashboard with the new token. Chunks recorded under the old
  credential version read through sibling failover meanwhile
  (TECHNICAL.md §4.3).
- **The master key.** Assume every stored bot token is known: revoke
  them all at BotFather, set a new `MASTER_ENCRYPTION_KEY`, and
  re-enter the bot tokens. Telemetry archives under the old key are
  gone. There is no rotation tool (TECHNICAL.md §13.1).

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
- **`/healthz` returns 500.** Config is validated before routing, so
  missing or invalid secrets 500 every route. Check that both secrets
  are set and that `MASTER_ENCRYPTION_KEY` is base64 for exactly 32
  bytes. If the instance has already stored bot tokens, restore the
  backed-up master key instead of generating a new one (below).
  `/healthz` returning `{"ok":true}` proves the Worker and config
  load; a real upload and download prove storage works.
- **A bot cannot post, or cleanup never removes messages.** Every
  bot must administer the *same* private channel, with both post and
  delete permission. Delete is what lets physical cleanup remove
  messages; a sibling bot in the same channel is what lets downloads
  recover through healthy bots when one bot dies.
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
- **Lost master key.** Losing `MASTER_ENCRYPTION_KEY` loses every
  stored bot token and telemetry archive; recovery is re-entering
  bot tokens by hand. There is no key rotation or
  re-encryption tool ([TECHNICAL.md](../TECHNICAL.md) §13.1). Back
  the key up offline.
- **Changing `SIGNING_SECRET`** invalidates every outstanding signed
  upload and download link. Tokens and stored files are unaffected.
- **Data loss.** Each chunk is one Telegram message, with no
  replication, and D1 holds the only chunk maps. If every bot dies,
  the channel is deleted, or D1 is lost, the data is gone. Keep
  independent backups of irreplaceable data, and export D1
  regularly ([Backups](#backups)) — rehearsed backup/restore is
  outside the current release ([TECHNICAL.md](../TECHNICAL.md) §18.4).
