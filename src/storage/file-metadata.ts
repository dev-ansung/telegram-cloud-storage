// Admin file metadata (TECHNICAL.md §10.4). Callers are root only;
// the route enforces that before anything here runs.

import type { AppContext } from "../context";
import { sha256Hex } from "../crypto/utils";
import {
  type AdminChunkRow,
  type AdminFileRow,
  type AdminListOptions,
  findAdminFile,
  listAdminChunks,
  listAdminFiles,
} from "../db/admin-files";
import { notFound } from "../http/errors";

function fileView(row: AdminFileRow) {
  return {
    file_id: row.id,
    filename: row.filename,
    mime_type: row.mime_type,
    size_bytes: row.size_bytes,
    chunk_size: row.chunk_size,
    chunk_count: row.chunk_count,
    status: row.status,
    created_at: row.created_at,
    deleted_at: row.deleted_at,
    owner_id: row.owner_id,
    owner_name: row.owner_name,
    bot_count: row.bot_count,
    // A name is only a summary when there is exactly one bot.
    bot_name: row.bot_count === 1 ? row.bot_name : null,
    cleanup:
      row.cleanup_job_id === null
        ? null
        : { job_id: row.cleanup_job_id, status: row.cleanup_status },
  };
}

export type AdminFileView = ReturnType<typeof fileView>;

/** One server-side page: filter and sort apply across every file. */
export async function adminFilePage(ctx: AppContext, options: AdminListOptions & { page: number }) {
  const { rows, total } = await listAdminFiles(ctx.db, options);
  return {
    files: rows.map(fileView),
    page: options.page,
    page_size: options.limit,
    total,
    total_pages: Math.max(1, Math.ceil(total / options.limit)),
  };
}

/**
 * Manifest hash (§10.4): SHA-256 of one "part:sha256:size" line per
 * chunk, in part order, newline-joined with a trailing newline. It
 * identifies the exact chunk map. It is NOT the file's SHA-256 — the
 * server never sees the file in order, so it cannot compute that.
 */
export async function manifestHash(chunks: AdminChunkRow[]): Promise<string> {
  const lines = [...chunks]
    .sort((a, b) => a.part_number - b.part_number)
    .map((c) => `${c.part_number}:${c.sha256}:${c.size_bytes}`);
  return sha256Hex(lines.length ? `${lines.join("\n")}\n` : "");
}

/** Full metadata for one file, deleted included. */
export async function fileMetadata(ctx: AppContext, fileId: string) {
  const row = await findAdminFile(ctx.db, fileId);
  if (!row) throw notFound("File not found");
  const chunks = await listAdminChunks(ctx.db, fileId);
  return {
    ...fileView(row),
    manifest_hash: await manifestHash(chunks),
    uploaded_by:
      row.created_by_token_id === null
        ? null
        : { token_id: row.created_by_token_id, token_name: row.created_by_token_name },
    chunks: chunks.map((c) => ({
      part_number: c.part_number,
      size_bytes: c.size_bytes,
      sha256: c.sha256,
      bot_name: c.bot_name,
      bot_username: c.bot_username,
      credential_version: c.credential_version,
      telegram_message_id: c.telegram_message_id,
      physical_chunk_id: c.physical_chunk_id,
      physical_status: c.physical_status,
      live_references: c.live_references,
      created_at: c.created_at,
    })),
  };
}
