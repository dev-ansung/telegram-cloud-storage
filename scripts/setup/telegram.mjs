// Telegram Bot API client for setup: identity, channel, permissions.
//
// The Bot API requires the token in the URL path, so the URL is built
// in memory, redirects are rejected, and every error is redacted
// before it can be printed. Nothing here logs a request URL or body.

import { SetupError, redact } from "./redact.mjs";

const API_ORIGIN = "https://api.telegram.org";

/** A Bot API failure with the HTTP/API error code kept for branching. */
export class TelegramError extends SetupError {
  constructor(message, { code, retryAfter } = {}) {
    super(message);
    this.name = "TelegramError";
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function createTelegram(ctx, botToken) {
  ctx.secrets.add(botToken);
  async function call(method, params = {}) {
    let response;
    try {
      response = await ctx.fetch(`${API_ORIGIN}/bot${botToken}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        redirect: "error",
      });
    } catch (error) {
      // fetch errors embed the URL — and therefore the token.
      throw new TelegramError(
        `Could not reach Telegram (${method}): ${redact(error.message, ctx.secrets)}`,
      );
    }
    let body;
    try {
      body = await response.json();
    } catch {
      throw new TelegramError(`Telegram ${method} returned HTTP ${response.status}, not JSON.`, {
        code: response.status,
      });
    }
    if (!body?.ok) {
      const code = body?.error_code ?? response.status;
      const description = redact(body?.description ?? `HTTP ${response.status}`, ctx.secrets);
      throw new TelegramError(`Telegram ${method} failed (${code}): ${description}`, {
        code,
        retryAfter: body?.parameters?.retry_after,
      });
    }
    return body.result;
  }
  return { call };
}

/** Validate the token; distinguish a bad token from a transient failure. */
export async function getBot(telegram) {
  let me;
  try {
    me = await telegram.call("getMe");
  } catch (error) {
    if (error instanceof TelegramError && error.code === 401) {
      throw new SetupError(
        "Telegram rejected that bot token (401). Copy the token @BotFather " +
          "gave you for this bot and try again.",
      );
    }
    if (error instanceof TelegramError && error.code === 429) {
      throw new SetupError(
        `Telegram is rate-limiting this bot. Wait ${error.retryAfter ?? "a few"}s and rerun.`,
      );
    }
    throw error;
  }
  if (!me?.is_bot || !Number.isSafeInteger(me.id)) {
    throw new SetupError("That token does not belong to a Telegram bot.");
  }
  return { id: me.id, username: me.username ?? null };
}

/** Signed decimal, safe integer — the only manual chat IDs accepted. */
export function parseChatId(raw) {
  const text = String(raw ?? "").trim();
  if (!/^-?[0-9]+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value !== 0 ? value : null;
}

/**
 * Prove the chat is a channel and the bot can post and delete there.
 * Returns the channel title; names the exact missing permissions.
 */
export async function verifyChannel(telegram, bot, chatId) {
  const chat = await telegram.call("getChat", { chat_id: chatId });
  if (chat?.type !== "channel") {
    throw new SetupError(
      `Chat ${chatId} is a ${chat?.type ?? "unknown"} chat, not a channel. Create a private channel, add the bot as administrator, and retry.`,
    );
  }
  const member = await telegram.call("getChatMember", { chat_id: chatId, user_id: bot.id });
  const missing = [];
  if (!["administrator", "creator"].includes(member?.status)) {
    missing.push("administrator status");
  } else if (member.status === "administrator") {
    if (!member.can_post_messages) missing.push("Post Messages (can_post_messages)");
    if (!member.can_delete_messages) missing.push("Delete Messages (can_delete_messages)");
  }
  if (missing.length > 0) {
    throw new SetupError(
      `@${bot.username ?? bot.id} is missing ${missing.join(" and ")} in "${chat.title ?? chatId}". In Telegram: channel → Administrators → the bot → enable Post Messages and Delete Messages, then rerun setup.`,
    );
  }
  return { title: chat.title ?? String(chatId) };
}

/**
 * Optional end-to-end probe: post one clearly labeled message and
 * delete it immediately. A failed deletion is reported with the
 * message ID, never silently left behind.
 */
export async function probeChannel(ctx, telegram, chatId) {
  const message = await telegram.call("sendMessage", {
    chat_id: chatId,
    text: "Telegram Cloud Storage setup probe — this message is deleted immediately.",
  });
  try {
    await telegram.call("deleteMessage", { chat_id: chatId, message_id: message.message_id });
    ctx.ui.log("Probe message posted and deleted.");
  } catch (error) {
    ctx.ui.log(
      `Warning: the setup probe (message ${message.message_id}) could not be deleted automatically (${redact(error.message, ctx.secrets)}). You can delete it in the channel yourself.`,
    );
  }
}
