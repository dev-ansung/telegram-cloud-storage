// Per-destination health check (answers "what bot is up").
// Telegram bots have no presence: "reachable" means a getMe call with
// the channel's current credential succeeded right now, and getChat
// confirmed the bot can still see the channel. The check is on demand
// only; nothing is polled or stored.

import type { AppContext } from "../context";
import { nowIso } from "../context";
import { findBotIdentityById, findChannelById } from "../db/repositories";
import { notFound } from "../http/errors";
import { TelegramError } from "../telegram/client";
import { buildChannelClient } from "./service";

export interface ChannelHealth {
  channel_id: string;
  channel_name: string;
  bot_username: string | null;
  telegram_bot_id: string;
  reachable: boolean;
  last_checked_at: string;
  error?: string;
}

function healthBase(
  channelId: string,
  channelName: string,
  botUsername: string | null,
  telegramBotId: string,
  checkedAt: string,
): Omit<ChannelHealth, "reachable"> {
  return {
    channel_id: channelId,
    channel_name: channelName,
    bot_username: botUsername,
    telegram_bot_id: telegramBotId,
    last_checked_at: checkedAt,
  };
}

/** A failed check: reachable is false and the error is a short, safe message. */
function failedHealth(base: Omit<ChannelHealth, "reachable">, error: unknown): ChannelHealth {
  const message = error instanceof TelegramError ? error.message : "Channel health check failed";
  return { ...base, reachable: false, error: message };
}

export async function checkChannelHealth(
  ctx: AppContext,
  channelId: string,
): Promise<ChannelHealth> {
  const row = await findChannelById(ctx.db, channelId);
  if (!row) throw notFound("Channel not found");
  const identity = await findBotIdentityById(ctx.db, row.bot_identity_id);
  const checkedAt = nowIso(ctx);
  const base = healthBase(
    row.id,
    row.name,
    identity?.username ?? null,
    identity?.telegram_bot_id ?? "",
    checkedAt,
  );
  let client: Awaited<ReturnType<typeof buildChannelClient>>["client"];
  try {
    ({ client } = await buildChannelClient(ctx, channelId));
  } catch (error) {
    return failedHealth(base, error);
  }
  try {
    const me = await client.getMe();
    await client.getChat(row.chat_id);
    return {
      ...base,
      bot_username: me.username ?? base.bot_username,
      telegram_bot_id: String(me.id),
      reachable: true,
    };
  } catch (error) {
    return failedHealth(base, error);
  }
}
