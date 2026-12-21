// Admin file listing and metadata queries (TECHNICAL.md §10.4).
// Root-only callers only: these rows name bots and Telegram messages.
// telegram_file_id and chat ids are never selected.

import { all, first } from "./index";

export type AdminSort = "name" | "size" | "uploaded";
export type SortDir = "asc" | "desc";

// Allowlist: user input picks a key, never reaches the SQL text.
const SORT_COLUMNS: Record<AdminSort, string> = {
  name: "f.filename COLLATE NOCASE",
  size: "f.size_bytes",
  uploaded: "f.created_at",
};

export interface AdminFileRow {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  chunk_size: number;
  chunk_count: number;
  status: string;
  created_at: string;
  deleted_at: string | null;
  bot_count: number;
  bot_name: string | null;
  cleanup_job_id: string | null;
  cleanup_status: string | null;
  /** Nulls = system file (internal or legacy). */
  owner_id: string | null;
  owner_name: string | null;
}

export interface AdminListOptions {
  query: string;
  includeDeleted: boolean;
  sort: AdminSort;
  dir: SortDir;
  limit: number;
  offset: number;
  /** Exact owner ID, "system" for NULL owner, or undefined for all. */
  ownerId?: string;
}

function likePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (ch) => `\\${ch}`).toLowerCase()}%`;
}

function filter(options: AdminListOptions): { sql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (!options.includeDeleted) clauses.push("f.status = 'active'");
  if (options.query) {
    clauses.push("LOWER(f.filename) LIKE ? ESCAPE '\\'");
    params.push(likePattern(options.query));
  }
  if (options.ownerId === "system") clauses.push("f.owner_id IS NULL");
  else if (options.ownerId !== undefined) {
    clauses.push("f.owner_id = ?");
    params.push(options.ownerId);
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

const FILE_COLUMNS = `
  f.id, f.filename, f.mime_type, f.size_bytes, f.chunk_size, f.chunk_count,
  f.status, f.created_at, f.deleted_at, f.owner_id, o.name AS owner_name,
  (SELECT COUNT(DISTINCT c.storage_channel_id) FROM file_chunks c
    WHERE c.file_id = f.id) AS bot_count,
  (SELECT s.name FROM file_chunks c
    JOIN storage_channels s ON s.id = c.storage_channel_id
    WHERE c.file_id = f.id ORDER BY c.part_number ASC LIMIT 1) AS bot_name,
  (SELECT j.id FROM cleanup_jobs j WHERE j.file_id = f.id
    ORDER BY j.created_at DESC, j.id DESC LIMIT 1) AS cleanup_job_id,
  (SELECT j.status FROM cleanup_jobs j WHERE j.file_id = f.id
    ORDER BY j.created_at DESC, j.id DESC LIMIT 1) AS cleanup_status`;

/** One real page of files plus the total the filter matches. */
export async function listAdminFiles(
  db: D1Database,
  options: AdminListOptions,
): Promise<{ rows: AdminFileRow[]; total: number }> {
  const where = filter(options);
  const count = await first<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM files f ${where.sql}`,
    ...where.params,
  );
  const rows = await all<AdminFileRow>(
    db,
    `SELECT ${FILE_COLUMNS} FROM files f LEFT JOIN owners o ON o.id = f.owner_id ${where.sql}
     ORDER BY ${SORT_COLUMNS[options.sort]} ${options.dir === "asc" ? "ASC" : "DESC"}, f.id ASC
     LIMIT ? OFFSET ?`,
    ...where.params,
    options.limit,
    options.offset,
  );
  return { rows, total: count?.n ?? 0 };
}

export interface AdminFileDetailRow extends AdminFileRow {
  created_by_token_id: string | null;
  created_by_token_name: string | null;
}

/** Any file, active or not, with its creating token when known. */
export async function findAdminFile(
  db: D1Database,
  id: string,
): Promise<AdminFileDetailRow | null> {
  return first<AdminFileDetailRow>(
    db,
    `SELECT ${FILE_COLUMNS},
       u.created_by_token_id, t.name AS created_by_token_name
     FROM files f
     LEFT JOIN owners o ON o.id = f.owner_id
     LEFT JOIN upload_sessions u ON u.id = f.id
     LEFT JOIN api_tokens t ON t.id = u.created_by_token_id
     WHERE f.id = ?`,
    id,
  );
}

export interface AdminChunkRow {
  part_number: number;
  size_bytes: number;
  sha256: string;
  telegram_message_id: number;
  created_at: string;
  bot_name: string | null;
  bot_username: string | null;
  credential_version: number | null;
  physical_chunk_id: string | null;
  physical_status: string | null;
  live_references: number;
}

const LIVE_SESSIONS = "('created', 'uploading', 'finalizing', 'cancelling')";

/** Chunk map with bot and dedup facts; missing joins degrade to nulls. */
export async function listAdminChunks(db: D1Database, fileId: string): Promise<AdminChunkRow[]> {
  return all<AdminChunkRow>(
    db,
    `SELECT c.part_number, c.size_bytes, c.sha256, c.telegram_message_id, c.created_at,
       s.name AS bot_name, b.username AS bot_username,
       cred.version AS credential_version,
       c.physical_chunk_id, p.status AS physical_status,
       CASE WHEN c.physical_chunk_id IS NULL THEN 0 ELSE
         (SELECT COUNT(*) FROM file_chunks fc JOIN files ff ON ff.id = fc.file_id
           WHERE fc.physical_chunk_id = c.physical_chunk_id AND ff.status = 'active')
         + (SELECT COUNT(*) FROM upload_parts up
             JOIN upload_sessions us ON us.id = up.upload_id
             WHERE up.physical_chunk_id = c.physical_chunk_id
               AND us.status IN ${LIVE_SESSIONS})
       END AS live_references
     FROM file_chunks c
     LEFT JOIN storage_channels s ON s.id = c.storage_channel_id
     LEFT JOIN bot_identities b ON b.id = s.bot_identity_id
     LEFT JOIN bot_credentials cred ON cred.id = c.credential_version_id
     LEFT JOIN physical_chunks p ON p.id = c.physical_chunk_id
     WHERE c.file_id = ?
     ORDER BY c.part_number ASC`,
    fileId,
  );
}
