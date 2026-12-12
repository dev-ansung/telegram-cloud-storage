-- 0003_telemetry.sql
-- Local operational + audit telemetry (TECHNICAL.md §17). One uniform
-- event table for HTTP, Telegram, DB, and system events. Hot rows are
-- kept for two UTC days and older complete days are cold-archived as
-- encrypted regular files and tracked by telemetry_archives.

CREATE TABLE telemetry_events (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  day TEXT NOT NULL,
  request_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('http', 'telegram', 'db', 'system')),
  name TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'error', 'disconnected')),
  duration_ms INTEGER NOT NULL DEFAULT 0,
  status_code INTEGER,
  error_code TEXT,
  actor_token_id TEXT,
  channel_id TEXT,
  resource_id TEXT,
  bytes INTEGER,
  detail_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX idx_telemetry_day_time
  ON telemetry_events(day, created_at, seq);

CREATE INDEX idx_telemetry_request
  ON telemetry_events(request_id, seq);

CREATE INDEX idx_telemetry_category_day
  ON telemetry_events(category, day);

CREATE INDEX idx_telemetry_actor_day
  ON telemetry_events(actor_token_id, day);

CREATE TABLE telemetry_archives (
  day TEXT PRIMARY KEY,
  file_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'complete', 'failed')),
  row_count INTEGER NOT NULL DEFAULT 0,
  plaintext_bytes INTEGER NOT NULL DEFAULT 0,
  ciphertext_bytes INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  ciphertext_sha256 TEXT NOT NULL DEFAULT '',
  schema_version INTEGER NOT NULL DEFAULT 1,
  key_version TEXT NOT NULL DEFAULT '1',
  nonce TEXT NOT NULL DEFAULT '',
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (file_id) REFERENCES files(id)
);
