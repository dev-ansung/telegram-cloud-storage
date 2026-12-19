-- 0006_ownership.sql
-- Token ownership and file access control. An owner is the identity
-- shared by tokens (a person, a phone, an agent), a token belongs to
-- exactly one owner, and upload sessions and files carry the owner of
-- the token that created them. A NULL file or session owner means the
-- system itself (telemetry archives) and is root-only. Root is not a
-- row here, it is still the full 12-scope token, and a root token also
-- belongs to an owner.
--
-- Existing data all becomes one default owner, except telemetry
-- archive files named by the manifest (and the sessions that published
-- them, file id equals upload id), which become system. Fresh installs
-- get the same seeded owner, so bootstrap SQL can reference
-- 'owner_default' directly. Owners are never deleted, so the token
-- column needs no foreign key (SQLite also refuses a non-NULL default
-- on a REFERENCES column while foreign keys are on, and the default is
-- what keeps old bootstrap inserts working).

CREATE TABLE owners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- One owner per name, however it is capitalised, so creating a token
-- for "alice" reuses Alice instead of forking her files.
CREATE UNIQUE INDEX idx_owners_name_nocase ON owners(name COLLATE NOCASE);

INSERT INTO owners (id, name, created_at)
VALUES ('owner_default', 'Default',
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

ALTER TABLE api_tokens ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'owner_default';

ALTER TABLE upload_sessions ADD COLUMN owner_id TEXT REFERENCES owners(id);

ALTER TABLE files ADD COLUMN owner_id TEXT REFERENCES owners(id);

UPDATE upload_sessions SET owner_id = 'owner_default'
WHERE id NOT IN (SELECT file_id FROM telemetry_archives WHERE file_id IS NOT NULL);

UPDATE files SET owner_id = 'owner_default'
WHERE id NOT IN (SELECT file_id FROM telemetry_archives WHERE file_id IS NOT NULL);

CREATE INDEX idx_files_owner_created
  ON files(owner_id, status, created_at DESC, id DESC);

CREATE INDEX idx_upload_sessions_owner ON upload_sessions(owner_id);

CREATE INDEX idx_api_tokens_owner ON api_tokens(owner_id);
