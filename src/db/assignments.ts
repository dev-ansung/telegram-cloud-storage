// Per-part bot assignment snapshot for striped uploads (TECHNICAL.md
// §5, migration 0002). One row per part of an in-flight session; rows
// are removed when the session reaches a terminal state, mirroring
// upload_session_candidates. Sessions created before striping have no
// rows and fall back to the session's active channel.

import { all, batch, run } from "./index";

export interface PartAssignmentRow {
  upload_id: string;
  part_number: number;
  storage_channel_id: string;
  updated_at: string;
}

export async function insertPartAssignments(
  db: D1Database,
  rows: PartAssignmentRow[],
): Promise<void> {
  if (rows.length === 0) return;
  await batch(
    db,
    rows.map(
      (r) =>
        [
          `INSERT INTO upload_part_assignments
             (upload_id, part_number, storage_channel_id, updated_at)
           VALUES (?, ?, ?, ?)`,
          [r.upload_id, r.part_number, r.storage_channel_id, r.updated_at],
        ] as [string, unknown[]],
    ),
  );
}

export async function listPartAssignments(
  db: D1Database,
  uploadId: string,
): Promise<PartAssignmentRow[]> {
  return all<PartAssignmentRow>(
    db,
    "SELECT * FROM upload_part_assignments WHERE upload_id = ? ORDER BY part_number ASC",
    uploadId,
  );
}

/** Point the given parts at new channels (mid-upload re-placement). */
export async function updatePartAssignments(
  db: D1Database,
  uploadId: string,
  updates: Array<{ part_number: number; storage_channel_id: string }>,
  now: string,
): Promise<void> {
  if (updates.length === 0) return;
  await batch(
    db,
    updates.map(
      (u) =>
        [
          `UPDATE upload_part_assignments
             SET storage_channel_id = ?, updated_at = ?
           WHERE upload_id = ? AND part_number = ?`,
          [u.storage_channel_id, now, uploadId, u.part_number],
        ] as [string, unknown[]],
    ),
  );
}

/** Remove the assignment snapshot once the session is terminal. */
export async function deletePartAssignments(db: D1Database, uploadId: string): Promise<void> {
  await run(db, "DELETE FROM upload_part_assignments WHERE upload_id = ?", uploadId);
}
