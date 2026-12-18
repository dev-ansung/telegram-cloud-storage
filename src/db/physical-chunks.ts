// Physical Telegram documents and chunk deduplication (issue #7,
// TECHNICAL.md §8.7). There is deliberately no reference counter to
// drift: a live reference IS a file_chunks row of an active file or an
// upload_parts row of a live session. Reuse and retirement serialize
// on the physical row's status, each in ONE conditional statement:
//
// - Reuse inserts the staging row by SELECTing a `live` physical chunk
//   that still has a live reference, while the session accepts writes.
// - Retirement claims `live -> retiring` only when NO live reference
//   exists. Cleanup calls this before touching Telegram.
//
// SQLite/D1 runs each statement atomically, so exactly one side wins:
// if reuse lands first the retirement claim sees the new reference and
// fails; if retirement (or file deletion, which removes the last live
// reference) lands first, reuse finds no eligible row and the caller
// sends fresh bytes. No check-then-insert window exists.

import { batch, first, run } from "./index";
import type { UploadPartRow } from "./repositories";

const LIVE_SESSIONS = "('created', 'uploading', 'finalizing', 'cancelling')";

/** EXISTS: an active file references the physical row `alias`. */
function activeFileRef(alias: string): string {
  return `EXISTS (SELECT 1 FROM file_chunks fc JOIN files f ON f.id = fc.file_id
            WHERE fc.physical_chunk_id = ${alias}.id AND f.status = 'active')`;
}

/** EXISTS: a live upload session references the physical row `alias`. */
function liveStagingRef(alias: string): string {
  return `EXISTS (SELECT 1 FROM upload_parts up
            JOIN upload_sessions s ON s.id = up.upload_id
            WHERE up.physical_chunk_id = ${alias}.id
              AND s.status IN ${LIVE_SESSIONS})`;
}

function sessionAcceptsWrites(uploadId: string): { sql: string; params: unknown[] } {
  return {
    sql: `EXISTS (SELECT 1 FROM upload_sessions
            WHERE id = ? AND status IN ('created', 'uploading'))`,
    params: [uploadId],
  };
}

/**
 * Try to satisfy one part from an already-stored chunk. The digest was
 * computed server-side from the received bytes, never supplied by the
 * client. A hit must be `live` and still referenced by an active file
 * or a live session (staging parts are confirmed Telegram messages,
 * and this new reference is what protects them if that session is
 * cancelled). Origin channel/credential are copied onto the staging
 * row, so download and sibling failover work unchanged across chats.
 * False means no eligible chunk, or the session closed.
 */
export async function insertReusedPart(
  db: D1Database,
  uploadId: string,
  partNumber: number,
  sha256: string,
  sizeBytes: number,
  now: string,
): Promise<boolean> {
  const guard = sessionAcceptsWrites(uploadId);
  const result = await run(
    db,
    `INSERT INTO upload_parts
       (upload_id, part_number, storage_channel_id, credential_version_id,
        telegram_file_id, telegram_message_id, size_bytes, sha256, status,
        uploaded_at, physical_chunk_id)
     SELECT ?, ?, p.storage_channel_id, p.credential_version_id,
            p.telegram_file_id, p.telegram_message_id, p.size_bytes,
            p.sha256, 'accepted', ?, p.id
     FROM physical_chunks p
     WHERE p.sha256 = ? AND p.size_bytes = ? AND p.status = 'live'
       AND (${activeFileRef("p")} OR ${liveStagingRef("p")})
       AND ${guard.sql}
     ORDER BY p.created_at ASC, p.id ASC
     LIMIT 1`,
    uploadId,
    partNumber,
    now,
    sha256,
    sizeBytes,
    ...guard.params,
  );
  return (result.meta?.changes ?? 0) === 1;
}

/**
 * Record a freshly sent part and its physical document in one batch,
 * only while the session still accepts writes (§8.6 late part). If the
 * session closed during the Telegram send, neither row lands and the
 * caller queues that one message for cleanup, so no reference leaks.
 */
export async function insertFreshPartIfActive(
  db: D1Database,
  physicalId: string,
  row: UploadPartRow,
): Promise<boolean> {
  const guard = sessionAcceptsWrites(row.upload_id);
  const changes = await batch(db, [
    [
      `INSERT INTO physical_chunks
         (id, sha256, size_bytes, storage_channel_id, credential_version_id,
          telegram_file_id, telegram_message_id, status, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, 'live', ? WHERE ${guard.sql}`,
      [
        physicalId,
        row.sha256,
        row.size_bytes,
        row.storage_channel_id,
        row.credential_version_id,
        row.telegram_file_id,
        row.telegram_message_id,
        row.uploaded_at,
        ...guard.params,
      ],
    ],
    [
      `INSERT INTO upload_parts
         (upload_id, part_number, storage_channel_id, credential_version_id,
          telegram_file_id, telegram_message_id, size_bytes, sha256, status,
          uploaded_at, physical_chunk_id)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE ${guard.sql}
         AND EXISTS (SELECT 1 FROM physical_chunks WHERE id = ?)`,
      [
        row.upload_id,
        row.part_number,
        row.storage_channel_id,
        row.credential_version_id,
        row.telegram_file_id,
        row.telegram_message_id,
        row.size_bytes,
        row.sha256,
        row.status,
        row.uploaded_at,
        physicalId,
        ...guard.params,
        physicalId,
      ],
    ],
  ]);
  return changes[1] === 1;
}

export type Retirement =
  /** This caller (or an earlier cleanup attempt) owns deletion. */
  | { kind: "claimed"; physicalId: string }
  /** A live file or session still references it: never delete. */
  | { kind: "referenced"; physicalId: string }
  /** Already physically deleted. */
  | { kind: "retired"; physicalId: string }
  /** No physical record (pre-dedup or orphan): delete as before. */
  | { kind: "legacy"; physicalId: null };

/**
 * Claim retirement of the physical document a cleanup item names,
 * identified by origin channel + message (unique), so every cleanup
 * queue path works unchanged, including jobs queued before dedup.
 * The claim is one conditional UPDATE requiring no live reference;
 * see the race argument at the top of this file. `retiring` is
 * returned as claimed so a transient Telegram failure can be retried
 * by the cleanup job, while reuse can never select it again.
 */
export async function claimPhysicalRetirement(
  db: D1Database,
  channelId: string,
  messageId: number,
): Promise<Retirement> {
  const claimed = await run(
    db,
    `UPDATE physical_chunks SET status = 'retiring'
      WHERE storage_channel_id = ? AND telegram_message_id = ?
        AND status = 'live'
        AND NOT ${activeFileRef("physical_chunks")}
        AND NOT ${liveStagingRef("physical_chunks")}`,
    channelId,
    messageId,
  );
  const row = await first<{ id: string; status: string }>(
    db,
    "SELECT id, status FROM physical_chunks WHERE storage_channel_id = ? AND telegram_message_id = ?",
    channelId,
    messageId,
  );
  if (!row) return { kind: "legacy", physicalId: null };
  if ((claimed.meta?.changes ?? 0) === 1 || row.status === "retiring") {
    return { kind: "claimed", physicalId: row.id };
  }
  return row.status === "retired"
    ? { kind: "retired", physicalId: row.id }
    : { kind: "referenced", physicalId: row.id };
}

/** Telegram confirmed the message gone: retirement is complete. */
export async function markPhysicalRetired(db: D1Database, physicalId: string): Promise<void> {
  await run(
    db,
    "UPDATE physical_chunks SET status = 'retired' WHERE id = ? AND status = 'retiring'",
    physicalId,
  );
}

/** Release a content claim only if this caller still owns it. */
export async function deleteContentClaim(
  db: D1Database,
  key: string,
  owner: string,
): Promise<void> {
  await run(db, "DELETE FROM idempotency_keys WHERE key = ? AND resource_id = ?", key, owner);
}
