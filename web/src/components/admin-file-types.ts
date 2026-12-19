import type { FileInfo } from "@/lib/types";

/** Admin listing row (GET /api/admin/files): every owner, not just the
 *  caller's. A null owner is a system file, e.g. a telemetry archive. */
export interface AdminFile extends FileInfo {
  owner_id: string | null;
  owner_name: string | null;
  bot_count: number;
  bot_name: string | null;
  cleanup: { job_id: string; status: string | null } | null;
}

export interface AdminFilesPage {
  files: AdminFile[];
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
}

export interface AdminChunk {
  part_number: number;
  size_bytes: number;
  sha256: string;
  bot_name: string | null;
  bot_username: string | null;
  credential_version: number | null;
  telegram_message_id: number;
  physical_chunk_id: string | null;
  physical_status: string | null;
  live_references: number;
  created_at: string;
}

export interface FileMetadata extends AdminFile {
  manifest_hash: string;
  uploaded_by: { token_id: string; token_name: string | null } | null;
  chunks: AdminChunk[];
}
