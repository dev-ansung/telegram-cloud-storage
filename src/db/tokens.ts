// API-token listing queries (TECHNICAL.md §12.1). Kept out of the already
// over-cap repositories.ts. Hashes are never selected for listing.

export interface TokenListRow {
  id: string;
  name: string;
  scopes_json: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
}

const COLUMNS = "id, name, scopes_json, created_at, last_used_at, expires_at";

/** Every unrevoked token, oldest first. */
export async function listActiveTokens(db: D1Database): Promise<TokenListRow[]> {
  const result = await db
    .prepare(`SELECT ${COLUMNS} FROM api_tokens WHERE revoked_at IS NULL ORDER BY created_at ASC`)
    .all<TokenListRow>();
  return result.results;
}

export async function findActiveToken(db: D1Database, id: string): Promise<TokenListRow | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM api_tokens WHERE id = ? AND revoked_at IS NULL`)
    .bind(id)
    .first<TokenListRow>();
  return row ?? null;
}

/** True when any token row (revoked included — the hash is UNIQUE) uses this hash. */
export async function tokenHashExists(db: D1Database, hash: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT id FROM api_tokens WHERE token_hash = ?")
    .bind(hash)
    .first<{ id: string }>();
  return row !== null;
}
