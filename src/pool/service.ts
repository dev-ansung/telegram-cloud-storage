// Destination CRUD, health, enable/disable (TECHNICAL.md §4).
// Provisioning validates the token with getMe (records the numeric bot
// identity) and proves channel access with getChat before enabling the
// destination. Responses carry safe metadata only — never a raw token.

import type { AppContext } from "../context";
import { newId, nowIso } from "../context";
import {
  type StorageChannelRow,
  findBotIdentityById,
  findBotIdentityByTelegramId,
  findChannelById,
  findChannelByName,
  insertBotIdentity,
  insertStorageChannel,
  listStorageChannels,
  updateChannelSettings,
} from "../db/repositories";
import { HttpError, badRequest, notFound } from "../http/errors";
import { decryptChannelCredential, encryptAndStoreCredential } from "./credentials";

export interface ChannelInfo {
  id: string;
  name: string;
  chat_id: string;
  bot_identity_id: string;
  telegram_bot_id: string;
  bot_username: string | null;
  current_credential_id: string;
  credential_configured: boolean;
  enabled: boolean;
  priority: number;
  created_at: string;
  updated_at: string;
}

export function toChannelInfo(
  row: StorageChannelRow,
  telegramBotId: string,
  botUsername: string | null,
): ChannelInfo {
  return {
    id: row.id,
    name: row.name,
    chat_id: row.chat_id,
    bot_identity_id: row.bot_identity_id,
    telegram_bot_id: telegramBotId,
    bot_username: botUsername,
    current_credential_id: row.current_credential_id,
    credential_configured: true,
    enabled: row.enabled === 1,
    priority: row.priority,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function listChannels(ctx: AppContext): Promise<ChannelInfo[]> {
  const rows = await listStorageChannels(ctx.db);
  const out: ChannelInfo[] = [];
  for (const row of rows) {
    const identity = await findBotIdentityById(ctx.db, row.bot_identity_id);
    out.push(toChannelInfo(row, identity?.telegram_bot_id ?? "", identity?.username ?? null));
  }
  return out;
}

export interface CreateChannelInput {
  name: string;
  chat_id: string;
  bot_token: string;
  priority?: number;
  enabled?: boolean;
}

export async function createChannel(
  ctx: AppContext,
  input: CreateChannelInput,
): Promise<ChannelInfo> {
  const name = input.name?.trim();
  if (!name || name.length > 128) throw badRequest("channel name must be 1-128 characters");
  const chatId = input.chat_id?.trim();
  if (!chatId) throw badRequest("chat_id is required");
  if (!input.bot_token) throw badRequest("bot_token is required");
  const priority = input.priority ?? 100;
  if (!Number.isSafeInteger(priority) || priority < 1 || priority > 1000) {
    throw badRequest("priority must be an integer between 1 and 1000");
  }
  const existing = await findChannelByName(ctx.db, name);
  if (existing) throw new HttpError(409, "conflict", "A channel with this name already exists");

  // Validate the token with getMe and prove channel access with getChat.
  const client = ctx.telegramFactory(input.bot_token, ctx.config.maxConcurrentTelegramOperations);
  const me = await client.getMe();
  if (!me.is_bot) throw badRequest("The supplied token does not belong to a bot");
  await client.getChat(chatId);

  const now = nowIso(ctx);
  let identity = await findBotIdentityByTelegramId(ctx.db, String(me.id));
  if (!identity) {
    identity = {
      id: newId("bot_"),
      telegram_bot_id: String(me.id),
      username: me.username ?? null,
      created_at: now,
    };
    await insertBotIdentity(ctx.db, identity);
  }
  const credential = await encryptAndStoreCredential(ctx, identity.id, input.bot_token);
  const channel: StorageChannelRow = {
    id: newId("ch_"),
    name,
    chat_id: chatId,
    bot_identity_id: identity.id,
    current_credential_id: credential.id,
    enabled: input.enabled === false ? 0 : 1,
    priority,
    created_at: now,
    updated_at: now,
  };
  await insertStorageChannel(ctx.db, channel);
  return toChannelInfo(channel, identity.telegram_bot_id, identity.username);
}

export async function getChannel(ctx: AppContext, channelId: string): Promise<ChannelInfo> {
  const row = await findChannelById(ctx.db, channelId);
  if (!row) throw notFound("Channel not found");
  const identity = await findBotIdentityById(ctx.db, row.bot_identity_id);
  return toChannelInfo(row, identity?.telegram_bot_id ?? "", identity?.username ?? null);
}

/**
 * Resolve a channel to a ready Telegram client using the credential
 * version the channel currently points at. Chunk origins record the
 * credential version used at upload time, so downloads and cleanup
 * resolve their own recorded version instead (see pool/credentials.ts).
 */
export async function buildChannelClient(ctx: AppContext, channelId: string) {
  const row = await findChannelById(ctx.db, channelId);
  if (!row) throw notFound("Channel not found");
  const { row: credential, token } = await decryptChannelCredential(ctx, row);
  const client = ctx.telegramFactory(token, ctx.config.maxConcurrentTelegramOperations);
  return { channel: row, credential, client };
}

export interface UpdateChannelInput {
  priority?: number;
  enabled?: boolean;
}

export async function updateChannel(
  ctx: AppContext,
  channelId: string,
  input: UpdateChannelInput,
): Promise<ChannelInfo> {
  const row = await findChannelById(ctx.db, channelId);
  if (!row) throw notFound("Channel not found");
  if (
    input.priority !== undefined &&
    (!Number.isSafeInteger(input.priority) || input.priority < 1 || input.priority > 1000)
  ) {
    throw badRequest("priority must be an integer between 1 and 1000");
  }
  const changed = await updateChannelSettings(ctx.db, channelId, {
    priority: input.priority,
    enabled: input.enabled === undefined ? undefined : input.enabled ? 1 : 0,
    updated_at: nowIso(ctx),
  });
  if (!changed) throw notFound("Channel not found");
  return getChannel(ctx, channelId);
}

/** Disable a destination: no new placement, historical references kept (§4.4). */
export async function disableChannel(ctx: AppContext, channelId: string): Promise<ChannelInfo> {
  return updateChannel(ctx, channelId, { enabled: false });
}
