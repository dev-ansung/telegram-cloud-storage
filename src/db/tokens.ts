// API-token listing queries (TECHNICAL.md §12.1). Kept out of the already
// over-cap repositories.ts. Hashes are never selected for listing.

export interface TokenListRow {
  id: string;
  name: string;
  scopes_json: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  owner_id: string;
  owner_name: string;
  token_suffix: string | null;
}

const COLUMNS = `t.id, t.name, t.scopes_json, t.created_at, t.last_used_at, t.expires_at,
  t.owner_id, COALESCE(o.name, t.owner_id) AS owner_name, t.token_suffix`;
const FROM = "api_tokens t LEFT JOIN owners o ON o.id = t.owner_id";

/** Every unrevoked token, oldest first. */
export async function listActiveTokens(db: D1Database): Promise<TokenListRow[]> {
  const result = await db
    .prepare(`SELECT ${COLUMNS} FROM ${FROM} WHERE t.revoked_at IS NULL ORDER BY t.created_at ASC`)
    .all<TokenListRow>();
  return result.results;
}

export async function findActiveToken(db: D1Database, id: string): Promise<TokenListRow | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM ${FROM} WHERE t.id = ? AND t.revoked_at IS NULL`)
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
