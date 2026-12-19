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

export type ItemOutcome = { status: CleanupJobItemRow["status"]; errorCode: string | null };

/** Process one cleanup item. Returns the terminal/transient outcome. */
async function deleteTelegramMessage(
  ctx: AppContext,
  item: CleanupJobItemRow,
): Promise<ItemOutcome> {
  const now = nowIso(ctx);
  const channel = await findChannelById(ctx.db, item.storage_channel_id);
  if (!channel) return { status: "unavailable", errorCode: "channel_missing" };
  let client: TelegramApi;
  try {
    const { token } = await decryptCredentialById(ctx, item.credential_version_id);
    client = ctx.telegramFactory(token, ctx.config.maxConcurrentTelegramOperations, {
      channelId: item.storage_channel_id,
    });
  } catch {
    return { status: "unavailable", errorCode: "credential_unavailable" };
  }
  try {
    await deleteMessage(client, channel.chat_id, item.telegram_message_id);
    // deleteMessage returns false when Telegram says the message is
    // already gone: the goal (message absent) is achieved either way.
    return { status: "deleted", errorCode: null };
  } catch (error) {
    if (error instanceof TelegramError) {
      if (
        error.kind === "authentication" ||
        error.kind === "permission" ||
        error.kind === "invalid_resource"
      ) {
        // "message to delete not found" arrives as invalid_resource from
        // some clients; treat a missing message as already deleted.
        if (error.kind === "invalid_resource") return { status: "deleted", errorCode: null };
        return { status: "unavailable", errorCode: error.kind };
      }
      return { status: "retry_wait", errorCode: error.kind };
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
  const outcome = await deleteTelegramMessage(ctx, item);
  if (outcome.status === "deleted" && retirement.physicalId) {
    await markPhysicalRetired(ctx.db, retirement.physicalId);
  }
  return outcome;
}
