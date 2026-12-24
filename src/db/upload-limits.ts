// Bounded upload budgets (issue #8). A session is cheap to create but
// carries an assignment row per chunk and a signed write capability,
// so how many may be live at once — and how many chunks one file may
// split into — are capped. Constants, not config: the defaults are far
// above personal use, and every new env var is a setup question.

import type { UploadSessionRow } from "./repositories";

/** Live (not yet expired, not terminal) sessions one owner may hold.
 *  The dashboard uploads a handful of files at a time; 32 is headroom,
 *  not a target. System sessions (no owner) are exempt so internal
 *  work can never be locked out by a client. */
export const MAX_LIVE_SESSIONS_PER_OWNER = 32;

/** Chunks per file. 10 GiB at the 16 MiB default is 640; this ceiling
 *  only bites a misconfigured tiny CHUNK_SIZE, where assignment rows,
 *  status payloads, and cleanup jobs would otherwise scale without
 *  bound. Raise CHUNK_SIZE, not this. */
export const MAX_CHUNKS_PER_FILE = 4096;

/**
 * Insert a session only if its owner is under the live-session cap.
 * One conditional INSERT, so concurrent creates cannot race past the
 * cap between a count and a write; zero changes means capped.
 * Expired-but-not-yet-reclaimed sessions do not count: the cron runs
 * every five minutes, and a stale session must not block a real upload.
 * A statement, not a call, so session creation can batch it atomically
 * with the routing snapshot (upload-create.ts).
 */
export function cappedSessionStatement(row: UploadSessionRow, now: string): [string, unknown[]] {
  return [
    `INSERT INTO upload_sessions
       (id, idempotency_key, request_fingerprint, filename, mime_type, expected_size,
        chunk_size, total_chunks, preferred_channel_id, active_channel_id, routing_version,
        status, version, created_at, expires_at, completed_at, created_by_token_id, owner_id)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE ? IS NULL OR (
       -- LIMIT stops the count at the cap: D1 bills rows read, and an
       -- unbounded COUNT over an owner's whole session history cost
       -- millions of rows per bulk import (migration 0013).
       SELECT COUNT(*) FROM (
         SELECT 1 FROM upload_sessions
         WHERE owner_id = ?
           AND status IN ('created', 'uploading', 'finalizing')
           AND expires_at > ?
         LIMIT ?
       )
     ) < ?`,
    [
      row.id,
      row.idempotency_key,
      row.request_fingerprint,
      row.filename,
      row.mime_type,
      row.expected_size,
      row.chunk_size,
      row.total_chunks,
      row.preferred_channel_id,
      row.active_channel_id,
      row.routing_version,
      row.status,
      row.version,
      row.created_at,
      row.expires_at,
      row.completed_at,
      row.created_by_token_id ?? null,
      row.owner_id,
      row.owner_id,
      row.owner_id,
      now,
      MAX_LIVE_SESSIONS_PER_OWNER,
      MAX_LIVE_SESSIONS_PER_OWNER,
    ],
  ];
}
