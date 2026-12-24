-- 0013_rows_read_indexes.sql
-- D1 bills rows read, and three hot lookups scanned far more rows
-- than they returned once an owner accumulated thousands of files:
--
-- - The live-session cap (upload-limits.ts) counted an owner's live
--   sessions through idx_upload_sessions_owner(owner_id) alone, so
--   every upload create read every session that owner had ever made
--   (~2.4k rows per create in production, millions per bulk import).
-- - Admin file listing joins cleanup_jobs by file_id per row — no
--   index existed, so each row scanned the whole jobs table.
-- - Published-alias caps count share_aliases by owner + custom flag —
--   the owner/created index still read every alias the owner made.
--
-- Covering indexes make each lookup read only matching rows. The old
-- owner-only session index is subsumed by the new composite.

CREATE INDEX idx_upload_sessions_owner_status_expiry
  ON upload_sessions(owner_id, status, expires_at);

DROP INDEX idx_upload_sessions_owner;

CREATE INDEX idx_cleanup_jobs_file_created
  ON cleanup_jobs(file_id, created_at DESC, id DESC);

CREATE INDEX idx_cleanup_jobs_upload
  ON cleanup_jobs(upload_id);

CREATE INDEX idx_share_aliases_owner_custom
  ON share_aliases(owner_id, custom, revoked_at, expires_at, created_at);
