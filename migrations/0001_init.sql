-- 0001_init.sql
-- D1 schema from TECHNICAL.md §7.1 (core schema) and §7.2 (indexes).
-- Baseline only: review D1 transaction / foreign-key behaviour in the
-- deployed runtime before relying on it (TECHNICAL.md §7.3).

PRAGMA foreign_keys = ON;

CREATE TABLE bot_identities (
  id TEXT PRIMARY KEY,
  telegram_bot_id TEXT NOT NULL UNIQUE,
  username TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE bot_credentials (
  id TEXT PRIMARY KEY,
  bot_identity_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  token_ciphertext TEXT NOT NULL,
  token_nonce TEXT NOT NULL,
  key_version TEXT NOT NULL,
  token_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'retired', 'revoked')),
  created_at TEXT NOT NULL,
  retired_at TEXT,
  UNIQUE (bot_identity_id, version),
  FOREIGN KEY (bot_identity_id) REFERENCES bot_identities(id)
);

CREATE TABLE storage_channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  chat_id TEXT NOT NULL,
  bot_identity_id TEXT NOT NULL,
  current_credential_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  priority INTEGER NOT NULL DEFAULT 100,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (bot_identity_id) REFERENCES bot_identities(id),
  FOREIGN KEY (current_credential_id) REFERENCES bot_credentials(id)
);

CREATE TABLE files (
  id TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  chunk_size INTEGER NOT NULL CHECK (chunk_size > 0),
  chunk_count INTEGER NOT NULL CHECK (chunk_count > 0),
  status TEXT NOT NULL CHECK (status IN ('active', 'deleting', 'deleted')),
  created_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE TABLE file_chunks (
  file_id TEXT NOT NULL,
  part_number INTEGER NOT NULL CHECK (part_number >= 0),
  storage_channel_id TEXT NOT NULL,
  credential_version_id TEXT NOT NULL,
  telegram_file_id TEXT NOT NULL,
  telegram_message_id INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (file_id, part_number),
  FOREIGN KEY (file_id) REFERENCES files(id),
  FOREIGN KEY (storage_channel_id) REFERENCES storage_channels(id),
  FOREIGN KEY (credential_version_id) REFERENCES bot_credentials(id)
);

CREATE TABLE upload_sessions (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT,
  request_fingerprint TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  expected_size INTEGER NOT NULL CHECK (expected_size > 0),
  chunk_size INTEGER NOT NULL CHECK (chunk_size > 0),
  total_chunks INTEGER NOT NULL CHECK (total_chunks > 0),
  preferred_channel_id TEXT,
  active_channel_id TEXT NOT NULL,
  routing_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('created', 'uploading', 'finalizing', 'completed',
               'cancelling', 'cancelled', 'expired', 'failed')
  ),
  version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY (preferred_channel_id) REFERENCES storage_channels(id),
  FOREIGN KEY (active_channel_id) REFERENCES storage_channels(id)
);

CREATE TABLE upload_session_candidates (
  upload_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  storage_channel_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'failed', 'exhausted')),
  failure_code TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (upload_id, ordinal),
  UNIQUE (upload_id, storage_channel_id),
  FOREIGN KEY (upload_id) REFERENCES upload_sessions(id),
  FOREIGN KEY (storage_channel_id) REFERENCES storage_channels(id)
);

CREATE TABLE upload_parts (
  upload_id TEXT NOT NULL,
  part_number INTEGER NOT NULL CHECK (part_number >= 0),
  storage_channel_id TEXT NOT NULL,
  credential_version_id TEXT NOT NULL,
  telegram_file_id TEXT NOT NULL,
  telegram_message_id INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('accepted', 'cleanup_pending')),
  uploaded_at TEXT NOT NULL,
  PRIMARY KEY (upload_id, part_number),
  FOREIGN KEY (upload_id) REFERENCES upload_sessions(id),
  FOREIGN KEY (storage_channel_id) REFERENCES storage_channels(id),
  FOREIGN KEY (credential_version_id) REFERENCES bot_credentials(id)
);

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT,
  revoked_at TEXT
);

CREATE TABLE idempotency_keys (
  key TEXT PRIMARY KEY,
  operation TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE cleanup_jobs (
  id TEXT PRIMARY KEY,
  file_id TEXT,
  upload_id TEXT,
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'running', 'retry_wait', 'completed', 'partial', 'failed')
  ),
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TEXT NOT NULL,
  lease_until TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (file_id) REFERENCES files(id),
  FOREIGN KEY (upload_id) REFERENCES upload_sessions(id)
);

CREATE TABLE cleanup_job_items (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  storage_channel_id TEXT NOT NULL,
  credential_version_id TEXT NOT NULL,
  telegram_message_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'deleted', 'unavailable', 'retry_wait', 'failed')
  ),
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TEXT NOT NULL,
  last_error_code TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (job_id) REFERENCES cleanup_jobs(id),
  FOREIGN KEY (storage_channel_id) REFERENCES storage_channels(id),
  FOREIGN KEY (credential_version_id) REFERENCES bot_credentials(id)
);

CREATE INDEX idx_channels_enabled_priority
  ON storage_channels(enabled, priority);

CREATE INDEX idx_files_created
  ON files(created_at DESC, id DESC);

CREATE INDEX idx_files_status
  ON files(status);

CREATE INDEX idx_upload_expiry
  ON upload_sessions(status, expires_at);

CREATE INDEX idx_upload_parts_session
  ON upload_parts(upload_id, part_number);

CREATE INDEX idx_cleanup_due
  ON cleanup_jobs(status, available_at);

CREATE INDEX idx_cleanup_items_due
  ON cleanup_job_items(status, available_at);

CREATE INDEX idx_credentials_identity_status
  ON bot_credentials(bot_identity_id, status);
