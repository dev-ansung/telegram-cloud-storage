// Destination CRUD, health, enable/disable (TECHNICAL.md §4).
// Provisioning validates the token with getMe (records the numeric bot
// identity) and proves channel access with getChat before enabling the
// destination. Responses carry safe metadata only — never a raw token.

import type { AppContext } from "../context";
import { newId, nowIso } from "../context";
import { channelHasLiveReferences } from "../db/channel-references";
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
import { HttpError, badRequest, conflict, notFound } from "../http/errors";
import type { BotChat } from "../telegram/types";
import { validateChatId } from "./chat-id";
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

/**
 * Refuse a public channel. `getChat` returns a username (or collectible
 * active usernames) exactly when the chat is public, and a public
 * channel lets anyone who finds it read every stored chunk. The setup
 * wizard already refuses one; this is the same check for bots added or
 * moved later through the dashboard, REST, or MCP. Existing destinations
 * are not re-checked on unrelated edits — only create and chat changes.
 */
function requirePrivateChat(chat: BotChat): void {
  const usernames = [...(chat.username ? [chat.username] : []), ...(chat.active_usernames ?? [])];
  if (usernames.length > 0) {
    throw badRequest(
      `"${chat.title ?? chat.id}" (@${usernames[0]}) is a public channel: anyone can find it and read the stored file chunks. In Telegram: channel → Edit → Channel Type → Private, or use a new private channel.`,
    );
  }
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
  /** Optional: when blank, the bot's username from getMe is used. */
  name?: string;
  chat_id: string;
  bot_token: string;
  priority?: number;
  enabled?: boolean;
}

export async function createChannel(
  ctx: AppContext,
  input: CreateChannelInput,
): Promise<ChannelInfo> {
  // Validate the chat ID format before calling Telegram: an internal
  // destination ID (ch_…) pasted here is a 400, not a Telegram lookup.
  const chatId = validateChatId(input.chat_id);
  if (!input.bot_token) throw badRequest("bot_token is required");
  const priority = input.priority ?? 100;
  if (!Number.isSafeInteger(priority) || priority < 1 || priority > 1000) {
    throw badRequest("priority must be an integer between 1 and 1000");
  }

  // Validate the token with getMe and prove channel access with getChat.
  const client = ctx.telegramFactory(input.bot_token, ctx.config.maxConcurrentTelegramOperations);
  const me = await client.getMe();
  if (!me.is_bot) throw badRequest("The supplied token does not belong to a bot");
  // A blank name defaults to the bot's username.
  const name = input.name?.trim() || me.username || "";
  if (!name || name.length > 128) {
    throw badRequest("channel name must be 1-128 characters");
  }
  const existing = await findChannelByName(ctx.db, name);
  if (existing) throw new HttpError(409, "conflict", "A channel with this name already exists");
  requirePrivateChat(await client.getChat(chatId));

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
  const client = ctx.telegramFactory(token, ctx.config.maxConcurrentTelegramOperations, {
    channelId,
  });
  return { channel: row, credential, client };
}

export interface UpdateChannelInput {
  name?: string;
  chat_id?: string;
  priority?: number;
  enabled?: boolean;
}

async function resolveUpdateName(
  ctx: AppContext,
  channelId: string,
  rawName: string | undefined,
): Promise<string | undefined> {
  if (rawName === undefined) return undefined;
  const name = rawName.trim();
  if (!name || name.length > 128) {
    throw badRequest("channel name must be 1-128 characters");
  }
  const clash = await findChannelByName(ctx.db, name);
  if (clash && clash.id !== channelId) {
    throw new HttpError(409, "conflict", "A channel with this name already exists");
  }
  return name;
}

/**
 * Validate a new chat ID and, when it differs from the stored one,
 * verify access with the channel's current credential before saving.
 * A Telegram failure propagates and the router maps it by kind.
 *
 * A channel that still holds live chunks, staging parts, or pending
 * cleanup cannot move at all: those rows name this channel and a
 * Telegram message ID, and reads/forwards/deletes resolve the chat
 * through the channel's current chat_id, so re-pointing it would
 * orphan them. Add the new chat as a new destination instead. The
 * guard runs before any Telegram call; the same chat_id is a no-op.
 */
async function resolveUpdateChatId(
  ctx: AppContext,
  row: StorageChannelRow,
  rawChatId: string | undefined,
): Promise<string | undefined> {
  if (rawChatId === undefined) return undefined;
  const chatId = validateChatId(rawChatId);
  if (chatId !== row.chat_id) {
    if (await channelHasLiveReferences(ctx.db, row.id)) {
      throw conflict(
        "This destination still stores file chunks, upload parts, or pending cleanup " +
          "in its current chat, so its chat_id cannot be changed; add the new chat as " +
          "a new destination instead",
        "channel_in_use",
      );
    }
    const { client } = await buildChannelClient(ctx, row.id);
    requirePrivateChat(await client.getChat(chatId));
  }
  return chatId;
}

export async function updateChannel(
  ctx: AppContext,
  channelId: string,
  input: UpdateChannelInput,
): Promise<ChannelInfo> {
  const row = await findChannelById(ctx.db, channelId);
  if (!row) throw notFound("Channel not found");
  const name = await resolveUpdateName(ctx, channelId, input.name);
  const chatId = await resolveUpdateChatId(ctx, row, input.chat_id);
  if (
    input.priority !== undefined &&
    (!Number.isSafeInteger(input.priority) || input.priority < 1 || input.priority > 1000)
  ) {
    throw badRequest("priority must be an integer between 1 and 1000");
  }
  const changed = await updateChannelSettings(ctx.db, channelId, {
    name,
    chat_id: chatId,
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
