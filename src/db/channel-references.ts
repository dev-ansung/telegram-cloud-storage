// Does a destination still hold anything in its Telegram chat?
// Chunk and cleanup rows record a channel ID and a Telegram message
// ID, and every later read, forward, or delete resolves the chat
// through the channel's current chat_id — so re-pointing a channel
// that still has live references would silently orphan them. Kept out
// of the already over-cap repositories.ts.

import { first } from "./index";

/**
 * True while anything live still points into this channel's chat:
 * a live/retiring physical chunk, a chunk of an active file, a
 * staging part of a live session, or cleanup still owed for a
 * message there. Physical rows cover the dedup era; the logical and
 * cleanup checks are belt-and-suspenders for rows that predate them
 * (the migration backfilled only active files and live staging, and
 * orphan cleanup items may have no physical row at all). Retired
 * chunks, deleted files, and finished cleanup do not block a move.
 */
export async function channelHasLiveReferences(
  db: D1Database,
  channelId: string,
): Promise<boolean> {
  const row = await first<{ used: number }>(
    db,
    `SELECT (
       EXISTS (SELECT 1 FROM physical_chunks
                WHERE storage_channel_id = ? AND status IN ('live', 'retiring'))
       OR EXISTS (SELECT 1 FROM file_chunks c JOIN files f ON f.id = c.file_id
                   WHERE c.storage_channel_id = ? AND f.status = 'active')
       OR EXISTS (SELECT 1 FROM upload_parts p
                    JOIN upload_sessions s ON s.id = p.upload_id
                   WHERE p.storage_channel_id = ?
                     AND s.status IN ('created', 'uploading', 'finalizing', 'cancelling'))
       OR EXISTS (SELECT 1 FROM cleanup_job_items i
                    JOIN cleanup_jobs j ON j.id = i.job_id
                   WHERE i.storage_channel_id = ?
                     AND i.status IN ('pending', 'retry_wait')
                     AND j.status IN ('queued', 'running', 'retry_wait'))
     ) AS used`,
    channelId,
    channelId,
    channelId,
    channelId,
  );
  return row?.used === 1;
}
