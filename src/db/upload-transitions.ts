// Guarded, atomic upload-session transitions (TECHNICAL.md §8.5, §8.6).
//
// Completion, cancellation, and expiry all race for the same session, so
// every transition here is a compare-and-swap on BOTH status and version,
// and every side effect that must agree with the winner (publishing the
// file, queueing Telegram cleanup) happens in the same D1 batch(), which
// is transactional. Statements other than the transition itself are
// guarded by an EXISTS check on the pre-transition session row, so a
// batch whose claim was lost writes nothing at all.

import { batch, run } from "./index";
import type { UploadSessionRow } from "./repositories";

type SessionStatus = UploadSessionRow["status"];

/** `status IN (?, ...)` with one placeholder per status. */
function statusIn(statuses: SessionStatus[]): string {
  return `status IN (${statuses.map(() => "?").join(", ")})`;
}

/**
 * EXISTS guard matching the session only while it is still in one of the
 * given states at the given version. Returns the SQL and its parameters,
 * in placeholder order.
 */
function sessionGuard(
  uploadId: string,
  version: number,
  statuses: SessionStatus[],
): { sql: string; params: unknown[] } {
  return {
    sql: `EXISTS (SELECT 1 FROM upload_sessions
            WHERE id = ? AND version = ? AND ${statusIn(statuses)})`,
    params: [uploadId, version, ...statuses],
  };
}

/**
 * Claim a session: move it to `to` only if it is still in one of `from`
 * at `expectedVersion`. True when this caller won; the session version
 * is then `expectedVersion + 1`.
 */
export async function claimSession(
  db: D1Database,
  uploadId: string,
  to: SessionStatus,
  from: SessionStatus[],
  expectedVersion: number,
): Promise<boolean> {
  const result = await run(
    db,
    `UPDATE upload_sessions SET status = ?, version = version + 1
      WHERE id = ? AND version = ? AND ${statusIn(from)}`,
    to,
    uploadId,
    expectedVersion,
    ...from,
  );
  return (result.meta?.changes ?? 0) === 1;
}

/**
 * Publish a claimed (`finalizing`) session in one atomic batch: the file
 * row, the complete chunk map copied from the validated staging parts,
 * staging-row removal, and the `completed` transition commit together or
 * not at all, so readers see a complete file or no file. The upsert plus
 * chunk-map replacement also reconciles a partial file left by the old
 * non-atomic completion. False when the claim is no longer held (another
 * completion re-claimed the session); nothing was written.
 */
export async function publishUpload(
  db: D1Database,
  session: UploadSessionRow,
  claimedVersion: number,
  now: string,
): Promise<boolean> {
  const guard = sessionGuard(session.id, claimedVersion, ["finalizing"]);
  const changes = await batch(db, [
    [
      // The file inherits the session's owner here, in the publish
      // batch itself; session owners never change after creation.
      `INSERT INTO files (id, filename, mime_type, size_bytes, chunk_size,
         chunk_count, status, created_at, deleted_at, owner_id)
       SELECT ?, ?, ?, ?, ?, ?, 'active', ?, NULL, ? WHERE ${guard.sql}
       ON CONFLICT(id) DO UPDATE SET
         filename = excluded.filename, mime_type = excluded.mime_type,
         size_bytes = excluded.size_bytes, chunk_size = excluded.chunk_size,
         chunk_count = excluded.chunk_count, status = 'active',
         created_at = excluded.created_at, deleted_at = NULL,
         owner_id = excluded.owner_id`,
      [
        session.id,
        session.filename,
        session.mime_type,
        session.expected_size,
        session.chunk_size,
        session.total_chunks,
        now,
        session.owner_id,
        ...guard.params,
      ],
    ],
    [`DELETE FROM file_chunks WHERE file_id = ? AND ${guard.sql}`, [session.id, ...guard.params]],
    [
      `INSERT INTO file_chunks (file_id, part_number, storage_channel_id,
         credential_version_id, telegram_file_id, telegram_message_id,
         size_bytes, sha256, created_at, physical_chunk_id)
       SELECT upload_id, part_number, storage_channel_id,
         credential_version_id, telegram_file_id, telegram_message_id,
         size_bytes, sha256, ?, physical_chunk_id
       FROM upload_parts WHERE upload_id = ? AND ${guard.sql}`,
      [now, session.id, ...guard.params],
    ],
    [
      `DELETE FROM upload_parts WHERE upload_id = ? AND ${guard.sql}`,
      [session.id, ...guard.params],
    ],
    [
      `DELETE FROM upload_session_candidates WHERE upload_id = ? AND ${guard.sql}`,
      [session.id, ...guard.params],
    ],
    [
      `DELETE FROM upload_part_assignments WHERE upload_id = ? AND ${guard.sql}`,
      [session.id, ...guard.params],
    ],
    [
      `UPDATE upload_sessions
          SET status = 'completed', version = version + 1, completed_at = ?
        WHERE id = ? AND version = ? AND status = 'finalizing'`,
      [now, session.id, claimedVersion],
    ],
  ]);
  return changes[changes.length - 1] === 1;
}

/**
 * Terminate a session (`cancelled`/`expired`) and queue cleanup for its
 * accepted parts in one atomic batch. The cleanup writes are guarded by
 * the pre-transition status+version and the transition runs last, so if
 * completion (or anything else) claimed the session first, this batch
 * queues no cleanup and returns false. Because transition and cleanup
 * commit together, there is no interrupted state to resume and a repeat
 * cannot duplicate the job. No parts means no cleanup job, as before.
 */
export async function terminateUploadWithCleanup(
  db: D1Database,
  session: UploadSessionRow,
  to: "cancelled" | "expired",
  from: SessionStatus[],
  jobId: string,
  now: string,
): Promise<boolean> {
  const guard = sessionGuard(session.id, session.version, from);
  const changes = await batch(db, [
    [
      `INSERT INTO cleanup_jobs (id, file_id, upload_id, status, attempts,
         available_at, lease_until, last_error_code, created_at, updated_at)
       SELECT ?, NULL, ?, 'queued', 0, ?, NULL, NULL, ?, ?
       WHERE ${guard.sql}
         AND EXISTS (SELECT 1 FROM upload_parts WHERE upload_id = ?)`,
      [jobId, session.id, now, now, now, ...guard.params, session.id],
    ],
    [
      `INSERT INTO cleanup_job_items (id, job_id, storage_channel_id,
         credential_version_id, telegram_message_id, status, attempts,
         available_at, last_error_code, updated_at)
       SELECT ? || '_' || part_number, ?, storage_channel_id,
         credential_version_id, telegram_message_id, 'pending', 0, ?, NULL, ?
       FROM upload_parts WHERE upload_id = ? AND ${guard.sql}`,
      [jobId, jobId, now, now, session.id, ...guard.params],
    ],
    [
      `UPDATE upload_parts SET status = 'cleanup_pending'
        WHERE upload_id = ? AND ${guard.sql}`,
      [session.id, ...guard.params],
    ],
    [
      `UPDATE upload_sessions SET status = ?, version = version + 1
        WHERE id = ? AND version = ? AND ${statusIn(from)}`,
      [to, session.id, session.version, ...from],
    ],
  ]);
  return changes[changes.length - 1] === 1;
}
