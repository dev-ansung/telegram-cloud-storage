// Share-alias rows (migrations 0008 + 0009, TECHNICAL.md §12.5). The primary
// key is the uniqueness and the no-recycling policy at once: one
// atomic conditional insert decides collisions and creation limits
// together, and rows are tombstoned, never deleted.

import { all, first, run } from "./index";

export interface AliasRow {
  alias: string;
  type: "download" | "guest";
  owner_id: string;
  file_id: string | null;
  file_owner_id: string | null;
  invitation_id: string | null;
  max_size: number | null;
  custom: number;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  /** Signing-secret generation at mint (auth/signing.ts). NULL is a
   *  pre-0009 row or a cleared tombstone, and never resolves. */
  key_generation: string | null;
}

/** Live aliases one owner may hold. Links live minutes; fifty at once
 *  is a person sharing a folder file by file, with room to spare. */
export const MAX_ACTIVE_ALIASES = 50;
/** Aliases one owner may create per rolling day. Tombstones are
 *  permanent, so this is also the storage bound: at the cap, every
 *  day, one owner adds at most ~73k small rows a year. */
export const MAX_ALIASES_PER_DAY = 200;
/** Published (custom) names are a catalog, not a handful of links:
 *  a cover library is thousands of names that never expire. The cap
 *  is a storage bound, not a sharing bound. */
export const MAX_ACTIVE_CUSTOM_ALIASES = 10_000;
export const MAX_CUSTOM_ALIASES_PER_DAY = 1_000;

export async function findAlias(db: D1Database, alias: string): Promise<AliasRow | null> {
  return first<AliasRow>(db, "SELECT * FROM share_aliases WHERE alias = ?", alias);
}

export type InsertAliasResult = "inserted" | "collision" | "limit";

/**
 * Insert one alias if the name is free and the owner is inside both
 * creation limits — one statement, so concurrent mints cannot race
 * past a count or both take a name. A refused insert is then named:
 * the row existing means collision (tombstones included, state never
 * revealed), otherwise a limit.
 */
export async function insertAlias(
  db: D1Database,
  row: AliasRow,
  now: string,
): Promise<InsertAliasResult> {
  const dayAgo = new Date(Date.parse(now) - 24 * 60 * 60 * 1000).toISOString();
  const result = await run(
    db,
    `INSERT OR IGNORE INTO share_aliases
       (alias, type, owner_id, file_id, file_owner_id, invitation_id,
        max_size, custom, created_at, expires_at, revoked_at, key_generation)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?
     WHERE (SELECT COUNT(*) FROM share_aliases
            WHERE owner_id = ? AND custom = ? AND revoked_at IS NULL
              AND expires_at > ?) < ?
       AND (SELECT COUNT(*) FROM share_aliases
            WHERE owner_id = ? AND custom = ? AND created_at > ?) < ?`,
    row.alias,
    row.type,
    row.owner_id,
    row.file_id,
    row.file_owner_id,
    row.invitation_id,
    row.max_size,
    row.custom,
    row.created_at,
    row.expires_at,
    row.key_generation,
    row.owner_id,
    row.custom,
    now,
    row.custom === 1 ? MAX_ACTIVE_CUSTOM_ALIASES : MAX_ACTIVE_ALIASES,
    row.owner_id,
    row.custom,
    dayAgo,
    row.custom === 1 ? MAX_CUSTOM_ALIASES_PER_DAY : MAX_ALIASES_PER_DAY,
  );
  if ((result.meta?.changes ?? 0) === 1) return "inserted";
  return (await findAlias(db, row.alias)) ? "collision" : "limit";
}

/** Revoke: the target goes now, the tombstone stays. Idempotent — a
 *  second revoke changes nothing and still succeeds for the owner. */
export async function revokeAliasRow(db: D1Database, alias: string, now: string): Promise<void> {
  await run(
    db,
    `UPDATE share_aliases
     SET revoked_at = COALESCE(revoked_at, ?), file_id = NULL,
         file_owner_id = NULL, invitation_id = NULL, max_size = NULL,
         key_generation = NULL
     WHERE alias = ?`,
    now,
    alias,
  );
}

/** Targets one cron run may clear; same bite as redemption pruning. */
export const ALIAS_PRUNE_LIMIT = 500;

/**
 * Cron retention: clear the targets of expired aliases, oldest expiry
 * first, at most `limit` a run. The tombstone — alias, type, owner,
 * state — is permanent by design; what expires is only what the name
 * pointed at. Resolution checks expiry itself, so this is hygiene,
 * never the enforcement.
 */
export async function clearExpiredAliases(
  db: D1Database,
  now: string,
  limit = ALIAS_PRUNE_LIMIT,
): Promise<number> {
  const result = await run(
    db,
    `UPDATE share_aliases
     SET file_id = NULL, file_owner_id = NULL, invitation_id = NULL,
         max_size = NULL, key_generation = NULL
     WHERE alias IN (
       SELECT alias FROM share_aliases
       WHERE expires_at <= ? AND (file_id IS NOT NULL OR invitation_id IS NOT NULL)
       ORDER BY expires_at ASC, alias ASC
       LIMIT ?
     )`,
    now,
    limit,
  );
  return result.meta?.changes ?? 0;
}

/** Live published names pointing at one file, for edge purge on
 *  delete. Generated names redirect and cache nothing. */
export async function listCustomAliasesForFile(db: D1Database, fileId: string): Promise<string[]> {
  const rows = await all<{ alias: string }>(
    db,
    "SELECT alias FROM share_aliases WHERE file_id = ? AND custom = 1 AND revoked_at IS NULL",
    fileId,
  );
  return rows.map((r) => r.alias);
}
