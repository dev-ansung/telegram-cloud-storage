// Atomic session creation (TECHNICAL.md §8.1). The session row, its
// routing snapshot (candidates, per-part assignments), and its
// idempotency key commit in one D1 batch, so no crash point leaves a
// session without placement or a key pointing at nothing. The session
// insert is the capped conditional one (upload-limits.ts); every later
// statement is guarded on the session existing, so a capped owner
// writes nothing at all instead of failing a foreign key.

import type { PartAssignmentRow } from "./assignments";
import { batch } from "./index";
import type { IdempotencyRow, UploadCandidateRow, UploadSessionRow } from "./repositories";
import { cappedSessionStatement } from "./upload-limits";

const SESSION_EXISTS = "EXISTS (SELECT 1 FROM upload_sessions WHERE id = ?)";

/**
 * Persist a new session and everything that belongs to it. Returns
 * false when the owner is at the live-session cap (nothing written).
 * A duplicate session ID throws and rolls the whole batch back, which
 * is how concurrent creates of one predetermined session (guest
 * redemption, §12.4) settle on exactly one.
 */
export async function insertUploadSession(
  db: D1Database,
  session: UploadSessionRow,
  candidates: UploadCandidateRow[],
  assignments: PartAssignmentRow[],
  idempotency: IdempotencyRow | null,
  now: string,
): Promise<boolean> {
  const statements: Array<[string, unknown[]]> = [cappedSessionStatement(session, now)];
  for (const c of candidates) {
    statements.push([
      `INSERT INTO upload_session_candidates
         (upload_id, ordinal, storage_channel_id, state, failure_code, updated_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE ${SESSION_EXISTS}`,
      [
        c.upload_id,
        c.ordinal,
        c.storage_channel_id,
        c.state,
        c.failure_code,
        c.updated_at,
        session.id,
      ],
    ]);
  }
  for (const a of assignments) {
    statements.push([
      `INSERT INTO upload_part_assignments
         (upload_id, part_number, storage_channel_id, updated_at)
       SELECT ?, ?, ?, ? WHERE ${SESSION_EXISTS}`,
      [a.upload_id, a.part_number, a.storage_channel_id, a.updated_at, session.id],
    ]);
  }
  if (idempotency) {
    // OR IGNORE, as before: another request holding the key keeps it.
    statements.push([
      `INSERT OR IGNORE INTO idempotency_keys
         (key, operation, request_fingerprint, resource_id, created_at, expires_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE ${SESSION_EXISTS}`,
      [
        idempotency.key,
        idempotency.operation,
        idempotency.request_fingerprint,
        idempotency.resource_id,
        idempotency.created_at,
        idempotency.expires_at,
        session.id,
      ],
    ]);
  }
  const changes = await batch(db, statements);
  return changes[0] === 1;
}
