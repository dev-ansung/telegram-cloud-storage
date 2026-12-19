// Invitation redemption rows (migration 0007, TECHNICAL.md §12.4).
// One row per redeemed invitation, keyed by the invitation ID: the
// primary key decides concurrent redemptions, and the stored session
// ID is what a retry recovers or finishes creating.

import { first, run } from "./index";

export interface RedemptionRow {
  id: string;
  owner_id: string;
  upload_id: string;
  guest_secret_hash: string;
  request_fingerprint: string;
  created_at: string;
  expires_at: string;
}

export async function findRedemption(
  db: D1Database,
  invitationId: string,
): Promise<RedemptionRow | null> {
  return first<RedemptionRow>(db, "SELECT * FROM upload_invitations WHERE id = ?", invitationId);
}

/**
 * Claim an invitation. INSERT OR IGNORE on the primary key, so exactly
 * one concurrent caller writes the row and the rest read the winner's
 * back — no lock, no check-then-write window.
 */
export async function claimRedemption(db: D1Database, row: RedemptionRow): Promise<void> {
  await run(
    db,
    `INSERT OR IGNORE INTO upload_invitations
       (id, owner_id, upload_id, guest_secret_hash, request_fingerprint, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.owner_id,
    row.upload_id,
    row.guest_secret_hash,
    row.request_fingerprint,
    row.created_at,
    row.expires_at,
  );
}

/** Keep the row at least until `expiresAt` (session expiry plus grace,
 *  once the session exists); never shorten it. */
export async function extendRedemption(
  db: D1Database,
  invitationId: string,
  expiresAt: string,
): Promise<void> {
  await run(
    db,
    "UPDATE upload_invitations SET expires_at = MAX(expires_at, ?) WHERE id = ?",
    expiresAt,
    invitationId,
  );
}

/** Rows one cron run may drop. Cheap SQL, not Telegram calls, so a
 *  bigger bite than cleanup's 50 items — still bounded, and a backlog
 *  drains oldest-first over successive 5-minute runs. */
export const REDEMPTION_PRUNE_LIMIT = 500;

/**
 * Cron retention: drop redemption rows past their expiry, except one
 * whose session is still live — a session created late in the recovery
 * window must not lose its recovery row while the guest can still use
 * it. Bounded either way: the session's own TTL ends the exception,
 * and each run deletes at most `limit` rows, oldest expiry first
 * (the expiry index), with the live-session exclusion re-checked in
 * the DELETE itself, not just the selection.
 */
export async function deleteExpiredRedemptions(
  db: D1Database,
  now: string,
  limit = REDEMPTION_PRUNE_LIMIT,
): Promise<number> {
  const live = `EXISTS (
         SELECT 1 FROM upload_sessions
         WHERE upload_sessions.id = upload_invitations.upload_id
           AND upload_sessions.status IN ('created', 'uploading', 'finalizing')
           AND upload_sessions.expires_at > ?
       )`;
  const result = await run(
    db,
    `DELETE FROM upload_invitations
     WHERE id IN (
       SELECT id FROM upload_invitations
       WHERE expires_at <= ? AND NOT ${live}
       ORDER BY expires_at ASC, id ASC
       LIMIT ?
     )
       AND expires_at <= ?
       AND NOT ${live}`,
    now,
    now,
    limit,
    now,
    now,
  );
  return result.meta?.changes ?? 0;
}
