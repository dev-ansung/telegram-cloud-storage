-- 0012_telegram_errors.sql
-- General telemetry leaves D1 (TECHNICAL.md §17). Cloudflare already
-- records requests, status, CPU, exceptions, D1 rows, and cron runs,
-- and Workers Logs keeps the structured console line each request
-- emits, so a per-request table only competed with file metadata for
-- D1's daily write budget. Telegram is the blind spot, so the one
-- durable table left is Bot API failures that exhausted their retries.
--
-- No secondary index: the integer primary key orders the dashboard
-- list, and the retention prune scans a table that only grows on
-- failure. Archive files already in Telegram stay where they are,
-- as ordinary NULL-owner files root can delete.
--
-- Code runs before this migration too: error writes and reads are
-- best-effort, so a missing table degrades to console lines only.

CREATE TABLE IF NOT EXISTS telegram_errors (
  id INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL,
  method TEXT NOT NULL,
  error_kind TEXT NOT NULL,
  error_code INTEGER,
  attempts INTEGER NOT NULL DEFAULT 1,
  retry_after_seconds INTEGER,
  channel_id TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  request_id TEXT NOT NULL
);

DROP TABLE IF EXISTS telemetry_archives;
DROP TABLE IF EXISTS telemetry_events;
