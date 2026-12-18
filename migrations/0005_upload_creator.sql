-- Uploaded-by token, going forward only (TECHNICAL.md §10.4).
-- Nullable: sessions created before this migration, and system uploads
-- such as telemetry archives, have no creating token. No foreign key on
-- purpose: revoking or removing a token row must never block history.
ALTER TABLE upload_sessions ADD COLUMN created_by_token_id TEXT;
