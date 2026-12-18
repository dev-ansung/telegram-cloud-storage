-- 0004_chunk_dedup.sql
-- Phase 1 chunk deduplication (issue #7). One physical record per
-- confirmed Telegram document, logical file and staging rows point at
-- it. No reference counter: live references are the rows themselves,
-- and retirement is claimed with a conditional UPDATE that requires
-- none to exist. Backfill covers active files and live staging parts
-- only, deleted content is never a reuse source, and historical
-- duplicate messages are neither merged nor deleted.

CREATE TABLE physical_chunks (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  storage_channel_id TEXT NOT NULL,
  credential_version_id TEXT NOT NULL,
  telegram_file_id TEXT NOT NULL,
  telegram_message_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('live', 'retiring', 'retired')),
  created_at TEXT NOT NULL,
  UNIQUE (storage_channel_id, telegram_message_id),
  FOREIGN KEY (storage_channel_id) REFERENCES storage_channels(id),
  FOREIGN KEY (credential_version_id) REFERENCES bot_credentials(id)
);

CREATE INDEX idx_physical_chunks_content
  ON physical_chunks(sha256, size_bytes, status);

ALTER TABLE file_chunks ADD COLUMN physical_chunk_id TEXT;

ALTER TABLE upload_parts ADD COLUMN physical_chunk_id TEXT;

CREATE INDEX idx_file_chunks_physical ON file_chunks(physical_chunk_id);

CREATE INDEX idx_upload_parts_physical ON upload_parts(physical_chunk_id);

INSERT INTO physical_chunks
  (id, sha256, size_bytes, storage_channel_id, credential_version_id,
   telegram_file_id, telegram_message_id, status, created_at)
SELECT 'phys_' || c.file_id || '_' || c.part_number, c.sha256, c.size_bytes,
       c.storage_channel_id, c.credential_version_id, c.telegram_file_id,
       c.telegram_message_id, 'live', c.created_at
FROM file_chunks c JOIN files f ON f.id = c.file_id
WHERE f.status = 'active';

UPDATE file_chunks
SET physical_chunk_id = 'phys_' || file_id || '_' || part_number
WHERE file_id IN (SELECT id FROM files WHERE status = 'active');

INSERT INTO physical_chunks
  (id, sha256, size_bytes, storage_channel_id, credential_version_id,
   telegram_file_id, telegram_message_id, status, created_at)
SELECT 'phys_' || p.upload_id || '_' || p.part_number, p.sha256, p.size_bytes,
       p.storage_channel_id, p.credential_version_id, p.telegram_file_id,
       p.telegram_message_id, 'live', p.uploaded_at
FROM upload_parts p JOIN upload_sessions s ON s.id = p.upload_id
WHERE p.status = 'accepted'
  AND s.status IN ('created', 'uploading', 'finalizing', 'cancelling');

UPDATE upload_parts
SET physical_chunk_id = 'phys_' || upload_id || '_' || part_number
WHERE status = 'accepted'
  AND upload_id IN (SELECT id FROM upload_sessions
                    WHERE status IN ('created', 'uploading', 'finalizing', 'cancelling'));
