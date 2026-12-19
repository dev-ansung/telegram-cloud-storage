-- Guest upload invitations (issue #13, TECHNICAL.md §12.4). The
-- invitation itself is stateless (a signed capability), this table is
-- only the redemption: which session one invitation became, for which
-- guest, for which file. The primary key is the atomicity — concurrent
-- redemptions of one invitation insert one row, and everyone reads that
-- row back. The session ID is chosen and stored here before the session
-- exists, so a crash or a refused session (owner at the live-session
-- cap) leaves a reservation the same guest can retry into the same
-- session, never a consumed invitation with nothing to recover.
--
-- guest_secret_hash is SHA-256 of a high-entropy secret the guest's
-- browser generated, the secret itself is never stored, and the
-- invitation ID alone recovers nothing. No foreign key on upload_id:
-- the row deliberately exists before the session does. Retention is
-- bounded by expires_at and the cron (src/db/guest-redemptions.ts).

CREATE TABLE upload_invitations (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  upload_id TEXT NOT NULL UNIQUE,
  guest_secret_hash TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX idx_upload_invitations_expiry ON upload_invitations(expires_at);
