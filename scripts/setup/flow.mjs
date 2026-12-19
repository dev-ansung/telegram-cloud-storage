// Setup orchestration. Order matters:
//
//   identity → Telegram (cheap to abandon, before billable resources)
//   → D1 + migrations → what already exists? → credentials → deploy
//   → secrets → health → admin → register bot → smoke test
//
// Remote state is the authority at every step; .setup/state.json only
// says where to look. Nothing is rolled back automatically — a timed
// out create may have succeeded, and deleting a user's resources to
// tidy up after an error is worse than leaving them to resume into.

import { ensureAdmin, findAdmin, hasEncryptedData } from "./admin.mjs";
import { createApi, registerBot, verifyAdminAccess } from "./api.mjs";
import { selectAccount } from "./cloudflare.mjs";
import { WORKER_NAME } from "./config.mjs";
import { resolveCredentials } from "./credentials.mjs";
import { ensureDatabase } from "./d1.mjs";
import {
  deployWorker,
  listSecretNames,
  putSecrets,
  waitForHealth,
  workerExists,
} from "./deploy.mjs";
import { discoverChannel } from "./discovery.mjs";
import { SetupError } from "./redact.mjs";
import { smokeTest } from "./smoke.mjs";
import { createTelegram, getBot, probeChannel, verifyChannel } from "./telegram.mjs";

const WELCOME = `Telegram Cloud Storage setup

We'll configure Cloudflare, connect one Telegram bot, and verify your
first transfer. You'll need a Telegram account and a Cloudflare
account. Telegram bot and channel creation happen in the app.
Cloudflare charges and limits depend on your plan. You can stop and
resume setup.
`;

const TELEGRAM_PAUSE = `
Open Telegram and message @BotFather. Send /newbot, choose a name and
username, and copy the token. Create a private channel, add your new
bot as an administrator, and enable Post Messages and Delete Messages.
Return here when ready. Your token will not be echoed.`;

async function connectTelegram(ctx) {
  ctx.ui.log(TELEGRAM_PAUSE);
  const botToken = await ctx.ui.secret("Bot token (hidden):");
  if (!botToken) throw new SetupError("No bot token given. Rerun setup when ready.");
  const telegram = createTelegram(ctx, botToken);
  const bot = await getBot(telegram);
  ctx.ui.log(`Bot: @${bot.username ?? bot.id}`);

  // Resume: the remembered channel still has to prove itself for THIS
  // bot; a different bot or a lost admin role falls back to discovery.
  let chatId = ctx.state.botId === bot.id ? ctx.state.chatId : undefined;
  let title;
  if (chatId !== undefined) {
    try {
      title = (await verifyChannel(telegram, bot, chatId)).title;
      ctx.ui.log(`Channel: "${title}" (${chatId}) — permissions verified.`);
    } catch (error) {
      // A channel that has since gone public is a hard stop with a
      // clear fix, not a reason to silently discover another one.
      if (error?.code === "public_channel") throw error;
      chatId = undefined;
    }
  }
  if (chatId === undefined) {
    chatId = await discoverChannel(ctx, telegram);
    title = (await verifyChannel(telegram, bot, chatId)).title;
    if (!(await ctx.ui.confirm(`Use channel "${title}" (${chatId})?`, { defaultValue: true }))) {
      throw new SetupError("Channel not confirmed. Nothing was created.");
    }
    if (
      await ctx.ui.confirm("Post and delete a probe message to prove both work?", {
        defaultValue: true,
      })
    ) {
      await probeChannel(ctx, telegram, chatId);
    }
  }
  ctx.state.botId = bot.id;
  ctx.state.chatId = chatId;
  ctx.state.channelTitle = title;
  await ctx.save();
  return { bot, botToken, chatId, title };
}

/**
 * Existing Worker: reuse it, redeploy only on request, and never
 * blindly overwrite a Worker setup did not create. Returns whether a
 * deploy is needed this run.
 */
async function planDeploy(ctx, exists) {
  if (!exists) return true;
  if (ctx.state.workerUrl) {
    ctx.ui.log(`Worker already deployed at ${ctx.state.workerUrl}.`);
    return ctx.ui.confirm("Redeploy the current code over it?");
  }
  ctx.ui.log(
    `A Worker named "${ctx.state.workerName}" already exists in this account, but setup has no record of deploying it (different machine, manual install, or an unrelated Worker).`,
  );
  if (
    !(await ctx.ui.confirm("Is it this project, and may setup redeploy over it to learn its URL?"))
  ) {
    throw new SetupError(
      "Existing Worker left untouched. Delete .setup/state.json and pick " +
        "another Worker name, or remove that Worker in Cloudflare.",
    );
  }
  return true;
}

export async function runSetup(ctx) {
  ctx.ui.log(WELCOME);
  const account = await selectAccount(ctx);
  ctx.state.workerName ??= await ctx.ui.ask("Worker name?", { defaultValue: WORKER_NAME });
  if (!/^[a-z0-9][a-z0-9-]*$/.test(ctx.state.workerName)) {
    throw new SetupError("Worker names are lowercase letters, digits, and hyphens.");
  }
  await ctx.save();
  if (
    !(await ctx.ui.confirm(
      `Set up "${ctx.state.workerName}" in Cloudflare account "${account.name}" (${account.id})?`,
      { defaultValue: true },
    ))
  ) {
    throw new SetupError("Stopped before changing anything.");
  }

  const telegram = await connectTelegram(ctx);
  await ensureDatabase(ctx);

  const exists = await workerExists(ctx);
  const needsDeploy = await planDeploy(ctx, exists);
  const { toPut, adminToken } = await resolveCredentials(ctx, {
    secretNames: exists ? await listSecretNames(ctx) : [],
    hasEncryptedData: await hasEncryptedData(ctx),
    adminRow: await findAdmin(ctx),
  });

  if (needsDeploy) await deployWorker(ctx);
  // A fresh Worker 500s until secrets land; that is expected, so
  // health is only polled after this point.
  await putSecrets(ctx, toPut);
  await waitForHealth(ctx);

  await ensureAdmin(ctx, adminToken);
  const api = createApi(ctx, adminToken);
  await verifyAdminAccess(ctx, api);
  const channel = await registerBot(ctx, api, telegram);
  await smokeTest(ctx, api, channel);

  ctx.ui.log(`
Setup complete.

  Worker:    ${ctx.state.workerUrl}
  Database:  ${ctx.state.databaseName}
  Telegram:  @${telegram.bot.username ?? telegram.bot.id} / ${telegram.title}
  Test upload and download: passed
  Test file: deleted from the file list; storage cleanup is asynchronous.

Open ${ctx.state.workerUrl}/ and paste your saved admin token. The
dashboard is at ${ctx.state.workerUrl}/dashboard. Create a narrower
token for daily use or agents in Settings → Tokens. Keep independent
backups of important files.

Later deploys are just \`npm run deploy\` — it detects the generated
.setup/wrangler.json automatically. Other Wrangler commands for this
instance still need it passed explicitly, e.g.
  ./node_modules/.bin/wrangler d1 migrations apply telegram-cloud-storage --remote --config .setup/wrangler.json`);
  return ctx.state;
}
