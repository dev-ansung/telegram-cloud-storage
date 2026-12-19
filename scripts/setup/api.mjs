// The deployed instance's API, and bot registration through it.
//
// Real contract (src/http/channel-routes.ts, src/pool/service.ts):
//   GET  /api/me        → { id, name, scopes, owner_id, owner_name }
//   GET  /api/channels  → { channels: [{ id, name, chat_id,
//                           telegram_bot_id, bot_username, enabled, … }] }
//   POST /api/channels  { name?, chat_id (string), bot_token,
//                         priority?, enabled? } → 201 ChannelInfo
//   PATCH /api/channels/:id { enabled } → ChannelInfo
//   GET  /api/channels/:id/health → { reachable, error?, … }
// Reconciliation is by telegram_bot_id + chat_id, both exposed by the
// list endpoint, so no server-side idempotency change was needed.
// The bot token travels once, in this HTTPS body; bodies and
// token-bearing URLs are never logged.

import { SetupError, redact } from "./redact.mjs";

export class ApiError extends SetupError {
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export function createApi(ctx, adminToken) {
  const origin = new URL(ctx.state.workerUrl).origin;
  async function request(method, path, { body, headers = {}, raw = false } = {}) {
    let response;
    try {
      response = await ctx.fetch(`${origin}${path}`, {
        method,
        redirect: "error",
        headers: {
          authorization: `Bearer ${adminToken}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new SetupError(`${method} ${path} failed: ${redact(error.message, ctx.secrets)}`);
    }
    if (raw && response.ok) return response;
    const parsed = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = redact(parsed?.error?.message ?? parsed?.message ?? "", ctx.secrets);
      throw new ApiError(
        `${method} ${path} returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
        response.status,
      );
    }
    return parsed;
  }
  return { origin, request };
}

/** Prove the admin token works against the deployed Worker. */
export async function verifyAdminAccess(ctx, api) {
  const me = await api.request("GET", "/api/me");
  if (me?.id !== "tok_admin") {
    throw new SetupError("The deployed Worker did not recognize tok_admin. Rerun setup.");
  }
  ctx.ui.log(`Admin token verified (${me.scopes?.length ?? 0} scopes).`);
}

function findChannel(channels, bot, chatId) {
  return channels.find((c) => c.telegram_bot_id === String(bot.id) && c.chat_id === String(chatId));
}

/** A free channel name: the bot username, disambiguated if taken. */
export function channelName(channels, bot, chatId) {
  const base = (bot.username ?? `bot-${bot.id}`).slice(0, 100);
  if (!channels.some((c) => c.name === base)) return base;
  return `${base}-${String(chatId).replace("-", "")}`.slice(0, 128);
}

/**
 * Register the bot, or reuse the existing registration for the same
 * bot + channel. An ambiguous create is reconciled by re-listing
 * before anything is retried, so a lost response cannot duplicate it.
 */
export async function registerBot(ctx, api, { bot, botToken, chatId }) {
  const list = async () => (await api.request("GET", "/api/channels")).channels ?? [];
  let channels = await list();
  let channel = findChannel(channels, bot, chatId);
  if (!channel) {
    const clash = channels.find(
      (c) => c.telegram_bot_id === String(bot.id) || c.chat_id === String(chatId),
    );
    if (clash) {
      ctx.ui.log(
        `Note: "${clash.name}" already uses this bot or channel in a different pairing. Setup adds the pairing you confirmed; you can disable the other in the dashboard.`,
      );
    }
    try {
      channel = await api.request("POST", "/api/channels", {
        body: {
          name: channelName(channels, bot, chatId),
          chat_id: String(chatId),
          bot_token: botToken,
          enabled: true,
        },
      });
    } catch (error) {
      channels = await list().catch(() => []);
      channel = findChannel(channels, bot, chatId);
      if (!channel) throw error;
      ctx.ui.log("Registration had actually landed; reusing it.");
    }
  } else {
    ctx.ui.log(`Bot already registered as "${channel.name}"; reusing it.`);
  }
  if (!channel.enabled) {
    if (!(await ctx.ui.confirm(`Channel "${channel.name}" is disabled. Enable it?`))) {
      throw new SetupError("A disabled channel cannot store files. Nothing was changed.");
    }
    channel = await api.request("PATCH", `/api/channels/${channel.id}`, {
      body: { enabled: true },
    });
  }
  const health = await api.request("GET", `/api/channels/${channel.id}/health`);
  if (!health?.reachable) {
    throw new SetupError(
      `The Worker cannot reach @${bot.username ?? bot.id} in that channel${health?.error ? `: ${redact(health.error, ctx.secrets)}` : ""}. Check the bot is still a channel administrator, then rerun setup.`,
    );
  }
  ctx.state.channelId = channel.id;
  ctx.state.phase = "registered";
  await ctx.save();
  return channel;
}
