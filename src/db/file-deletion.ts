// Atomic logical file deletion (TECHNICAL.md §10.1). The cleanup job,
// its items, and `active -> deleting` commit in one guarded batch.
// This ordering matters for deduplication: a cleanup job must never be
// visible while the file is still an active reference (its retirement
// claim would be refused and the message leaked), and reuse must never
// select a file whose deletion has begun.

import { batch } from "./index";

/** False when the file was not active; nothing was written. */
export async function deleteFileWithCleanup(
  db: D1Database,
  fileId: string,
  jobId: string,
  now: string,
): Promise<boolean> {
  const guard = "EXISTS (SELECT 1 FROM files WHERE id = ? AND status = 'active')";
  const changes = await batch(db, [
    [
      `INSERT INTO cleanup_jobs (id, file_id, upload_id, status, attempts,
         available_at, lease_until, last_error_code, created_at, updated_at)
       SELECT ?, ?, NULL, 'queued', 0, ?, NULL, NULL, ?, ? WHERE ${guard}`,
      [jobId, fileId, now, now, now, fileId],
    ],
    [
      `INSERT INTO cleanup_job_items (id, job_id, storage_channel_id,
         credential_version_id, telegram_message_id, status, attempts,
         available_at, last_error_code, updated_at)
       SELECT ? || '_' || part_number, ?, storage_channel_id,
              credential_version_id, telegram_message_id, 'pending', 0,
              ?, NULL, ?
       FROM file_chunks WHERE file_id = ? AND ${guard}`,
      [jobId, jobId, now, now, fileId, fileId],
    ],
    [
      "UPDATE files SET status = 'deleting', deleted_at = ? WHERE id = ? AND status = 'active'",
      [now, fileId],
    ],
  ]);
  return changes[2] === 1;
}
