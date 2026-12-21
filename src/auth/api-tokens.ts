// API-token generation, hashing, verification, revocation (TECHNICAL.md §12.1).
// High-entropy random bearer tokens. A SHA-256 hash and the last four
// characters (for the admin list) are stored in D1;
// the plaintext is shown exactly once, at creation. Verification uses a
// constant-time hash comparison.

import { base64UrlEncode, randomBytes, sha256Hex, timingSafeEqual } from "../crypto/utils";
import { DEFAULT_OWNER } from "../db/owners";
import { insertApiToken, revokeApiToken, updateTokenLastUsed } from "../db/repositories";
import type { ApiTokenRow } from "../db/repositories";
import { HttpError } from "../http/errors";

/** Minimum scopes (TECHNICAL.md §12.2). */
export const SCOPES = [
  "uploads:create",
  "uploads:read",
  "uploads:complete",
  "uploads:cancel",
  "files:read",
  "files:download",
  "files:delete",
  "channels:read",
  "channels:write",
  "channels:delete",
  "credentials:write",
  "stats:read",
] as const;

export type Scope = (typeof SCOPES)[number];

export function isValidScope(scope: string): scope is Scope {
  return (SCOPES as readonly string[]).includes(scope);
}

export function parseScopes(value: unknown): Scope[] {
  if (!Array.isArray(value)) throw new HttpError(400, "invalid_request", "scopes must be an array");
  const scopes: Scope[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !isValidScope(entry)) {
      throw new HttpError(400, "invalid_request", `unknown scope: ${String(entry)}`);
    }
    if (!scopes.includes(entry)) scopes.push(entry);
  }
  if (scopes.length === 0)
    throw new HttpError(400, "invalid_request", "at least one scope is required");
  return scopes;
}

export interface ApiToken {
  id: string;
  name: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string | null;
  /** The one owner this token acts for (migration 0006). */
  ownerId: string;
  ownerName: string;
}

/** A token row with its owner's name joined in. */
type TokenWithOwner = ApiTokenRow & { owner_name: string | null };

export interface CreatedApiToken {
  token: ApiToken;
  /** Plaintext bearer token — shown once, never stored. */
  plaintext: string;
}

export function generateApiToken(): string {
  return `tcs_${base64UrlEncode(randomBytes(32))}`;
}

export async function hashApiToken(token: string): Promise<string> {
  return sha256Hex(token);
}

export function tokenRowToApiToken(row: TokenWithOwner): ApiToken {
  return {
    id: row.id,
    name: row.name,
    scopes: JSON.parse(row.scopes_json) as string[],
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ownerId: row.owner_id,
    // Owners are never deleted, so a missing name means hand-written
    // SQL named an owner that does not exist; show the ID, not a guess.
    ownerName: row.owner_name ?? row.owner_id,
  };
}

/**
 * Create a token and store only its hash. Returns the plaintext once.
 * This is an administrative operation; the caller must already be
 * authorized (bootstrap procedure / admin token management, §11.1).
 */
export async function createApiToken(
  db: D1Database,
  name: string,
  scopes: Scope[],
  expiresAt: string | null,
  now: string,
  chosenValue?: string,
  owner: { id: string; name: string } = DEFAULT_OWNER,
): Promise<CreatedApiToken> {
  if (!name || name.length > 128) {
    throw new HttpError(400, "invalid_request", "token name must be 1-128 characters");
  }
  const plaintext = chosenValue ?? generateApiToken();
  const id = `tok_${crypto.randomUUID()}`;
  await insertApiToken(db, {
    id,
    name,
    token_hash: await hashApiToken(plaintext),
    token_suffix: plaintext.slice(-4),
    scopes_json: JSON.stringify(scopes),
    created_at: now,
    expires_at: expiresAt,
    owner_id: owner.id,
  });
  return {
    token: {
      id,
      name,
      scopes: [...scopes],
      createdAt: now,
      expiresAt,
      ownerId: owner.id,
      ownerName: owner.name,
    },
    plaintext,
  };
}

export async function verifyApiToken(
  token: string,
  db: D1Database,
  now: string,
): Promise<ApiToken | null> {
  const hash = await hashApiToken(token);
  const row = await findTokenByHash(db, hash);
  if (!row) return null;
  if (row.revoked_at) return null;
  if (row.expires_at && row.expires_at <= now) return null;
  // Constant-time compare against the stored hash (hash is looked up by
  // value, so compare the recomputed hash to the stored one).
  const stored = new TextEncoder().encode(row.token_hash);
  const candidate = new TextEncoder().encode(hash);
  if (!timingSafeEqual(stored, candidate)) return null;
  // last_used_at is a "recently seen" hint, not an audit log: writing
  // it on every request makes every read a D1 write. Five minutes of
  // staleness is plenty; Workers Logs carry the precise history.
  const staleBefore = new Date(Date.parse(now) - 5 * 60_000).toISOString();
  // A missing suffix (pre-0010 row) is worth the write now: this request
  // is the one moment the plaintext is in hand to backfill it from.
  if (!row.last_used_at || row.last_used_at < staleBefore || row.token_suffix === null) {
    await updateTokenLastUsed(db, row.id, now, token.slice(-4));
  }
  return tokenRowToApiToken(row);
}

export async function revokeToken(db: D1Database, tokenId: string, now: string): Promise<void> {
  const changed = await revokeApiToken(db, tokenId, now);
  if (!changed) throw new HttpError(404, "not_found", "API token not found");
}

async function findTokenByHash(db: D1Database, hash: string): Promise<TokenWithOwner | null> {
  const row = await db
    .prepare(
      `SELECT t.*, o.name AS owner_name FROM api_tokens t
       LEFT JOIN owners o ON o.id = t.owner_id WHERE t.token_hash = ?`,
    )
    .bind(hash)
    .first<TokenWithOwner>();
  return row ?? null;
}
