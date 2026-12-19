-- Memorable sharing URLs (issue #14, TECHNICAL.md §12.5). One row per
-- alias, ever: the alias is the primary key and rows are never deleted,
-- so a name can never be recycled onto unrelated content. Expiry and
-- revocation clear the target and leave a tombstone (alias, type,
-- owner, state) — bounded by the per-owner creation limits in
-- src/db/share-aliases.ts, not by deletion.
--
-- No bearer capability is stored. A download row holds the file and a
-- fixed expiry, a guest row holds the invitation claims (ID, size
-- allowance, expiry). The resolver re-signs those claims at use, with
-- the stored expiry exactly, so the signed link underneath is minted
-- fresh each time and the guest invitation keeps one identity.
-- file_owner_id is the file's owner at mint (NULL for system files,
-- which only root can mint for), owner_id is the minter's owner, who
-- carries the creation limits and the revoke right. Globally unique
-- across both types: /s/ and /u/ can never hold the same name.

CREATE TABLE share_aliases (
  alias TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('download', 'guest')),
  owner_id TEXT NOT NULL REFERENCES owners(id),
  file_id TEXT,
  file_owner_id TEXT,
  invitation_id TEXT,
  max_size INTEGER,
  custom INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX idx_share_aliases_owner_created ON share_aliases(owner_id, created_at);
CREATE INDEX idx_share_aliases_expiry ON share_aliases(expires_at);
