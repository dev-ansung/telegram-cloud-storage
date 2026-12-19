// Owner queries (migration 0006). An owner is the identity shared by
// tokens; owners are created on demand from token management and never
// deleted, so a file's owner always resolves. The access rules that
// read these rows live in auth/ownership.ts.

import { all, first, newId, run } from "./index";

/** Seeded by migration 0006 on fresh and existing installs alike. */
export const DEFAULT_OWNER = { id: "owner_default", name: "Default" } as const;

export interface OwnerRow {
  id: string;
  name: string;
  created_at: string;
}

/** Every owner, default first, then by name: the token form's choices. */
export async function listOwners(db: D1Database): Promise<OwnerRow[]> {
  return all<OwnerRow>(
    db,
    `SELECT * FROM owners
     ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, name COLLATE NOCASE ASC`,
    DEFAULT_OWNER.id,
  );
}

export async function findOwnerById(db: D1Database, id: string): Promise<OwnerRow | null> {
  return first<OwnerRow>(db, "SELECT * FROM owners WHERE id = ?", id);
}

/** Names are unique case-insensitively (idx_owners_name_nocase). */
export async function findOwnerByName(db: D1Database, name: string): Promise<OwnerRow | null> {
  return first<OwnerRow>(db, "SELECT * FROM owners WHERE name = ? COLLATE NOCASE", name);
}

/**
 * The owner with this name, created when missing. A concurrent creator
 * of the same name loses the unique index and reads the winner back,
 * keeping its original capitalisation.
 */
export async function ensureOwnerByName(
  db: D1Database,
  name: string,
  now: string,
): Promise<OwnerRow> {
  const existing = await findOwnerByName(db, name);
  if (existing) return existing;
  const row: OwnerRow = { id: newId("own_"), name, created_at: now };
  try {
    await run(
      db,
      "INSERT INTO owners (id, name, created_at) VALUES (?, ?, ?)",
      row.id,
      row.name,
      row.created_at,
    );
    return row;
  } catch (error) {
    const winner = await findOwnerByName(db, name);
    if (winner) return winner;
    throw error;
  }
}

/**
 * Owner of a cleanup job, through the file or session it cleans up.
 * Null for a system file/session, and for a job naming neither (or a
 * row that no longer exists), which makes it root-only.
 */
export async function cleanupJobOwnerId(db: D1Database, jobId: string): Promise<string | null> {
  const row = await first<{ owner_id: string | null }>(
    db,
    `SELECT CASE WHEN j.file_id IS NOT NULL
              THEN (SELECT f.owner_id FROM files f WHERE f.id = j.file_id)
              ELSE (SELECT s.owner_id FROM upload_sessions s WHERE s.id = j.upload_id)
            END AS owner_id
     FROM cleanup_jobs j WHERE j.id = ?`,
    jobId,
  );
  return row?.owner_id ?? null;
}
