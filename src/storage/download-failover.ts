// Download failover via forward-retrieval (TECHNICAL.md §9.4).
// Telegram file_ids are per-bot: a sibling bot cannot getFile with a
// dead bot's file_id. But every pool bot is an admin of the same
// channel, and an admin bot can forwardMessage any message in that
// channel by message_id; the returned Message carries a fresh
// document file_id valid for the forwarding bot. So when a chunk's
// own bot hard-fails, a surviving sibling in the same channel
// forwards the chunk message to itself, downloads the bytes, and
// best-effort deletes the forwarded copy. Chunk provenance is never
// mutated: failover repeats per download while the own bot is down.

import { CancelledError, isCancelled, sleep, throwIfCancelled } from "../cancellation";
import type { AppContext } from "../context";
import { sha256Hex } from "../crypto/utils";
import {
  type FileChunkRow,
  type StorageChannelRow,
  findChannelById,
  listEnabledChannels,
} from "../db/repositories";
import { HttpError, upstreamError } from "../http/errors";
import { decryptCredentialById } from "../pool/credentials";
import { buildChannelClient } from "../pool/service";
import { type TelegramApi, TelegramError } from "../telegram/client";
import { downloadFile } from "../telegram/download";

const HARD_FAILURES = new Set(["authentication", "permission", "invalid_resource", "permanent"]);

/** Channel rows and own-bot clients resolved this download. Without
 *  it every chunk re-reads both rows — 2 D1 queries per chunk, which
 *  alone put a 640-chunk download over even the paid D1 page's
 *  1,000-query invocation limit. With it, D1 is O(bots), and the
 *  external subrequest limit is the only size ceiling (DESIGN §12). */
export interface DownloadBotCache {
  channels: Map<string, StorageChannelRow | null>;
  clients: Map<string, TelegramApi>;
}

export function newDownloadBotCache(): DownloadBotCache {
  return { channels: new Map(), clients: new Map() };
}

/** Classify a fetch failure; a missing channel/credential is a hard
 * failure, anything unclassified is transient. */
function failureKind(error: unknown): string {
  if (error instanceof TelegramError) return error.kind;
  if (error instanceof HttpError && error.status === 404) return "invalid_resource";
  return "transient";
}

async function verifyChunk(chunk: FileChunkRow, bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length !== chunk.size_bytes) {
    throw upstreamError("Downloaded chunk has an unexpected size");
  }
  const digest = await sha256Hex(bytes);
  if (digest !== chunk.sha256) {
    throw upstreamError("Downloaded chunk failed integrity verification");
  }
  return bytes;
}

/**
 * Fetch via the chunk's own bot and recorded credential version.
 * Transient failures retry the same bot with bounded backoff (the
 * client already retried underneath); the caller decides what a
 * thrown failure means. A missing/unusable credential is thrown as
 * an invalid_resource TelegramError so it counts as a hard failure.
 */
async function fetchViaOwnBot(
  ctx: AppContext,
  chunk: FileChunkRow,
  cache: DownloadBotCache,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const key = `${chunk.storage_channel_id}\n${chunk.credential_version_id}`;
  let client = cache.clients.get(key);
  if (!client) {
    let token: string;
    try {
      ({ token } = await decryptCredentialById(ctx, chunk.credential_version_id));
    } catch {
      throw new TelegramError("invalid_resource", "Chunk credential is unavailable");
    }
    client = ctx.telegramFactory(token, ctx.config.maxConcurrentTelegramOperations, {
      channelId: chunk.storage_channel_id,
    });
    cache.clients.set(key, client);
  }
  let transientRetries = 0;
  for (;;) {
    try {
      return await downloadFile(client, chunk.telegram_file_id, signal);
    } catch (error) {
      if (isCancelled(signal, error)) throw new CancelledError();
      if (failureKind(error) !== "transient" || transientRetries >= ctx.config.maxPartRetries) {
        throw error;
      }
      transientRetries += 1;
      await sleep(Math.min(100 * 2 ** transientRetries, 1000), signal);
    }
  }
}

/**
 * Enabled sibling destinations: other bots in the same Telegram
 * channel as the chunk's origin. Same-bot duplicates are excluded —
 * forwarding with the dead bot itself cannot help.
 */
async function siblingChannels(
  ctx: AppContext,
  origin: StorageChannelRow,
): Promise<StorageChannelRow[]> {
  const enabled = await listEnabledChannels(ctx.db);
  const seenBots = new Set([origin.bot_identity_id]);
  const siblings: StorageChannelRow[] = [];
  for (const channel of enabled) {
    if (channel.chat_id !== origin.chat_id) continue;
    if (seenBots.has(channel.bot_identity_id)) continue;
    seenBots.add(channel.bot_identity_id);
    siblings.push(channel);
  }
  return siblings;
}

/**
 * Retrieve one chunk through a sibling bot: forward the chunk
 * message within the channel, download via the fresh file_id, and
 * best-effort delete the forwarded copy (bots may lack delete
 * permission, in which case the copy stays visible — accepted).
 */
async function fetchViaSibling(
  ctx: AppContext,
  chunk: FileChunkRow,
  sibling: StorageChannelRow,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const { client } = await buildChannelClient(ctx, sibling.id);
  const forwarded = await client.forwardMessage(
    sibling.chat_id,
    sibling.chat_id,
    chunk.telegram_message_id,
    signal,
  );
  try {
    const fileId = forwarded.document?.file_id;
    if (!fileId) {
      throw new TelegramError("invalid_resource", "Forwarded chunk has no document");
    }
    return await downloadFile(client, fileId, signal);
  } finally {
    // Deliberately not the stream signal: a known copy is cleaned up
    // even when the consumer has gone away.
    await deleteForwardedCopy(client, sibling.chat_id, forwarded.message_id);
  }
}

async function deleteForwardedCopy(
  client: TelegramApi,
  chatId: string,
  messageId: number,
): Promise<void> {
  try {
    await client.deleteMessage(chatId, messageId);
  } catch {
    // Best effort only: a leftover forwarded copy is accepted (§9.4).
  }
}

/** Try each sibling in turn; returns verified bytes or throws. */
async function fetchViaSiblings(
  ctx: AppContext,
  chunk: FileChunkRow,
  origin: StorageChannelRow,
  ownKind: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const siblings = await siblingChannels(ctx, origin);
  if (siblings.length === 0) {
    throw upstreamError(
      `Telegram download failed (${ownKind}) and no sibling bot in the channel can retrieve the chunk`,
    );
  }
  let lastKind = ownKind;
  for (const sibling of siblings) {
    let bytes: Uint8Array;
    try {
      bytes = await fetchViaSibling(ctx, chunk, sibling, signal);
    } catch (error) {
      if (isCancelled(signal, error)) throw new CancelledError();
      // Any sibling failure moves to the next sibling; the pool is
      // bounded, so this cannot loop.
      lastKind = failureKind(error);
      continue;
    }
    // Integrity failure is final: every copy of the message carries
    // the same bytes, so another sibling cannot do better.
    return verifyChunk(chunk, bytes);
  }
  throw upstreamError(
    `Telegram download failed (${ownKind}) and no sibling bot could retrieve the chunk (last sibling failure: ${lastKind})`,
  );
}

/**
 * Fetch and verify one chunk. Normal path: its own bot + recorded
 * credential. Hard failure (authentication / permission /
 * invalid-resource / permanent, missing credential) or transient
 * failure after bounded retries fails over to sibling bots in the
 * same channel via forward-retrieval. Rate limiting never fails
 * over. A missing origin channel row cannot fail over — without it
 * the chat_id, and therefore the siblings, are unknown.
 */
export async function fetchChunkWithFailover(
  ctx: AppContext,
  chunk: FileChunkRow,
  signal?: AbortSignal,
  cache: DownloadBotCache = newDownloadBotCache(),
): Promise<Uint8Array> {
  throwIfCancelled(signal);
  let origin = cache.channels.get(chunk.storage_channel_id);
  if (origin === undefined) {
    origin = await findChannelById(ctx.db, chunk.storage_channel_id);
    cache.channels.set(chunk.storage_channel_id, origin);
  }
  if (!origin) throw upstreamError("Chunk origin channel is unavailable");
  let bytes: Uint8Array;
  try {
    bytes = await fetchViaOwnBot(ctx, chunk, cache, signal);
  } catch (error) {
    if (isCancelled(signal, error)) throw new CancelledError();
    const kind = failureKind(error);
    if (kind === "rate_limited") {
      throw upstreamError("Telegram download failed (rate_limited)");
    }
    if (kind !== "transient" && !HARD_FAILURES.has(kind)) {
      throw upstreamError(`Telegram download failed (${kind})`);
    }
    return fetchViaSiblings(ctx, chunk, origin, kind, signal);
  }
  throwIfCancelled(signal);
  return verifyChunk(chunk, bytes);
}
