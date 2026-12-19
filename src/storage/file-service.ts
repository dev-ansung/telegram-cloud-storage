// Listing, metadata, logical deletion (TECHNICAL.md §10.1, §11).
// Listing is cursor-paginated over active files only; deleting/deleted
// files are excluded from list and download. Logical deletion is
// immediate and creates a durable cleanup job (§10.1). Ownership
// (auth/ownership.ts): listing is the caller's owner only, root
// included; direct access is owner-or-root, anything else a 404.

import { canAccess } from "../auth/ownership";
import type { AppContext } from "../context";
import { newId, nowIso } from "../context";
import { base64UrlDecode, base64UrlEncode, utf8Bytes, utf8String } from "../crypto/utils";
import { deleteFileWithCleanup } from "../db/file-deletion";
import {
  type FileRow,
  countActiveFiles,
  countCleanupJobsByStatus,
  findFileById,
  listActiveFilesPage,
  listEnabledChannels,
  listStorageChannels,
  setFileStatus,
} from "../db/repositories";
import { HttpError, badRequest, notFound } from "../http/errors";

export interface FileInfo {
  file_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  chunk_size: number;
  chunk_count: number;
  status: string;
  created_at: string;
}

export function toFileInfo(row: FileRow): FileInfo {
  return {
    file_id: row.id,
    filename: row.filename,
    mime_type: row.mime_type,
    size_bytes: row.size_bytes,
    chunk_size: row.chunk_size,
    chunk_count: row.chunk_count,
    status: row.status,
    created_at: row.created_at,
  };
}

interface PageCursor {
  created_at: string;
  id: string;
}

function encodeCursor(cursor: PageCursor): string {
  return base64UrlEncode(utf8Bytes(JSON.stringify(cursor)));
}

function decodeCursor(raw: string): PageCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8String(base64UrlDecode(raw)));
  } catch {
    throw badRequest("Invalid pagination cursor");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as PageCursor).created_at !== "string" ||
    typeof (parsed as PageCursor).id !== "string"
  ) {
    throw badRequest("Invalid pagination cursor");
  }
  return parsed as PageCursor;
}

export interface FileListPage {
  files: FileInfo[];
  next_cursor: string | null;
}

export async function listFiles(
  ctx: AppContext,
  options: { cursor?: string | null; limit?: number } = {},
): Promise<FileListPage> {
  const limit = options.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw badRequest("limit must be an integer between 1 and 100");
  }
  const cursor = options.cursor ? decodeCursor(options.cursor) : undefined;
  // Fetch one extra row to know whether another page exists. An
  // authenticated caller lists only its own owner, root too (the admin
  // listing is the all-owners view); no actor is internal work.
  const rows = await listActiveFilesPage(
    ctx.db,
    limit + 1,
    ctx.actor?.ownerId,
    cursor?.created_at,
    cursor?.id,
  );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const lastPageRow = page[page.length - 1];
  const nextCursor =
    hasMore && lastPageRow !== undefined
      ? encodeCursor({ created_at: lastPageRow.created_at, id: lastPageRow.id })
      : null;
  return { files: page.map(toFileInfo), next_cursor: nextCursor };
}

export async function getFileInfo(ctx: AppContext, fileId: string): Promise<FileInfo> {
  const row = await findFileById(ctx.db, fileId);
  if (!row || row.status !== "active" || !canAccess(ctx.actor, row.owner_id)) {
    throw notFound("File not found or not visible");
  }
  return toFileInfo(row);
}

/**
 * Logical deletion (§10.1): active -> deleting, durable cleanup job with
 * one item per Telegram message, committed together. Returns 202-style
 * info; physical deletion is best-effort and reported via the job.
 */
export async function deleteFile(
  ctx: AppContext,
  fileId: string,
): Promise<{ cleanup_job_id: string; status: string }> {
  const row = await findFileById(ctx.db, fileId);
  // Ownership before status: another owner's deleted file is a 404,
  // never a 409 confirming it exists.
  if (!row || !canAccess(ctx.actor, row.owner_id)) {
    throw notFound("File not found or not visible");
  }
  if (row.status === "deleting" || row.status === "deleted") {
    throw new HttpError(409, "conflict", `File is already ${row.status}`);
  }
  const jobId = newId("job_");
  if (!(await deleteFileWithCleanup(ctx.db, fileId, jobId, nowIso(ctx)))) {
    const current = await findFileById(ctx.db, fileId);
    throw new HttpError(409, "conflict", `File is already ${current?.status ?? "gone"}`);
  }
  return { cleanup_job_id: jobId, status: "deleting" };
}

/** Mark a file deleted once its cleanup job has finished (operator/cron). */
export async function markFileDeleted(ctx: AppContext, fileId: string): Promise<void> {
  await setFileStatus(ctx.db, fileId, "deleted", nowIso(ctx));
}

export interface StorageStats {
  files: { count: number; bytes: number };
  channels: { total: number; enabled: number };
  cleanup_jobs_queued: number;
  cleanup_jobs_retry_wait: number;
}

export async function getStorageStats(ctx: AppContext): Promise<StorageStats> {
  const files = await countActiveFiles(ctx.db);
  const channels = await listEnabledChannels(ctx.db);
  const allChannels = await listStorageChannels(ctx.db);
  const queued = await countCleanupJobsByStatus(ctx.db, "queued");
  const retryWait = await countCleanupJobsByStatus(ctx.db, "retry_wait");
  return {
    files: { count: files.count, bytes: files.bytes },
    channels: { total: allChannels.length, enabled: channels.length },
    cleanup_jobs_queued: queued,
    cleanup_jobs_retry_wait: retryWait,
  };
}
