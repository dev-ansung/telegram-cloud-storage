-- 0002_part_assignments.sql
-- Chunk striping: persist the per-part bot assignment snapshot for an
-- upload session (TECHNICAL.md §5). Additive only: one new table, no
-- existing table or column is altered. Sessions created before this
-- migration have no rows here and fall back to their active channel.

CREATE TABLE upload_part_assignments (
  upload_id TEXT NOT NULL,
  part_number INTEGER NOT NULL CHECK (part_number >= 0),
  storage_channel_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (upload_id, part_number),
  FOREIGN KEY (upload_id) REFERENCES upload_sessions(id),
  FOREIGN KEY (storage_channel_id) REFERENCES storage_channels(id)
);

CREATE INDEX idx_part_assignments_channel
  ON upload_part_assignments(storage_channel_id);
