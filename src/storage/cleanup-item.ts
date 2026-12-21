// One cleanup item (TECHNICAL.md §10.2, §8.7). Deduplication means a
// queued message may still be referenced by a surviving file or a live
// upload, so Telegram is touched only after the atomic retirement
// claim in db/physical-chunks.ts says no live reference exists.

import type { AppContext } from "../context";
import { nowIso } from "../context";
import { claimPhysicalRetirement, markPhysicalRetired } from "../db/physical-chunks";
import { type CleanupJobItemRow, findChannelById } from "../db/repositories";
import { decryptCredentialById } from "../pool/credentials";
import { type TelegramApi, TelegramError } from "../telegram/client";
import { deleteMessage } from "../telegram/delete";

export type ItemOutcome = {
  status: CleanupJobItemRow["status"];
  errorCode: string | null;
  /** Telegram's retry_after, when it named one: the item's next
   *  attempt is scheduled no sooner than this. */
  retryAfterSeconds?: number;
};

/** Bot clients already resolved this run, keyed channel+credential.
 *  A backlog is usually one bot's messages; without this every item
 *  re-reads the channel and credential rows (2 of its 5 queries). */
export type CleanupClientCache = Map<string, { chatId: string; client: TelegramApi }>;

/** Process one cleanup item. Returns the terminal/transient outcome. */
async function deleteTelegramMessage(
  ctx: AppContext,
  item: CleanupJobItemRow,
  cache: CleanupClientCache,
): Promise<ItemOutcome> {
  const now = nowIso(ctx);
  const key = `${item.storage_channel_id}\n${item.credential_version_id}`;
  let resolved = cache.get(key);
  if (resolved === undefined) {
    const channel = await findChannelById(ctx.db, item.storage_channel_id);
    if (!channel) return { status: "unavailable", errorCode: "channel_missing" };
    try {
      const { token } = await decryptCredentialById(ctx, item.credential_version_id);
      resolved = {
        chatId: channel.chat_id,
        client: ctx.telegramFactory(token, ctx.config.maxConcurrentTelegramOperations, {
          channelId: item.storage_channel_id,
        }),
      };
    } catch {
      return { status: "unavailable", errorCode: "credential_unavailable" };
    }
    cache.set(key, resolved);
  }
  const { chatId, client } = resolved;
  try {
    await deleteMessage(client, chatId, item.telegram_message_id);
    // deleteMessage returns false when Telegram says the message is
    // already gone: the goal (message absent) is achieved either way.
    return { status: "deleted", errorCode: null };
  } catch (error) {
    if (error instanceof TelegramError) {
      if (
        error.kind === "authentication" ||
        error.kind === "permission" ||
        error.kind === "invalid_resource" ||
        error.kind === "permanent"
      ) {
        // Already-absent never reaches here (the client returns
        // false); a hard refusal means the message may still exist,
        // so it is unavailable, never deleted or retired.
        return { status: "unavailable", errorCode: error.kind };
      }
      return {
        status: "retry_wait",
        errorCode: error.kind,
        retryAfterSeconds: error.retryAfterSeconds,
      };
    }
    return { status: "retry_wait", errorCode: "transient" };
  } finally {
    void now;
  }
}

/**
 * Process one cleanup item. A still-referenced chunk is a completed
 * item, not an error: the last reference to go queues its own job and
 * that job claims retirement. A transient failure leaves the chunk
 * `retiring`, so the retry still owns it and reuse never selects it.
 */
export async function processCleanupItem(
  ctx: AppContext,
  item: CleanupJobItemRow,
  cache: CleanupClientCache = new Map(),
): Promise<ItemOutcome> {
  const retirement = await claimPhysicalRetirement(
    ctx.db,
    item.storage_channel_id,
    item.telegram_message_id,
  );
  if (retirement.kind === "referenced") {
    // Done, but nothing was deleted: another file or live upload still
    // uses this chunk. Say so in the item's code instead of reporting
    // a physical deletion that never happened.
    return { status: "deleted", errorCode: "still_referenced" };
  }
  if (retirement.kind === "retired") return { status: "deleted", errorCode: null };
  const outcome = await deleteTelegramMessage(ctx, item, cache);
  if (outcome.status === "deleted" && retirement.physicalId) {
    await markPhysicalRetired(ctx.db, retirement.physicalId);
  }
  return outcome;
}
