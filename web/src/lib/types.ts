export interface Stats {
  files: { count: number; bytes: number };
  channels: { total: number; enabled: number };
  cleanup_jobs_queued: number;
  cleanup_jobs_retry_wait: number;
}

export interface Channel {
  id: string;
  name: string;
  chat_id: string;
  bot_identity_id: string;
  telegram_bot_id: string;
  bot_username: string | null;
  current_credential_id: string;
  credential_configured: boolean;
  enabled: boolean;
  priority: number;
  created_at: string;
  updated_at: string;
}

export interface ChannelHealth {
  channel_id: string;
  channel_name: string;
  bot_username: string | null;
  telegram_bot_id: string;
  reachable: boolean;
  last_checked_at: string | null;
  error?: string;
  /** Local-only: the health request itself failed (not a Telegram answer). */
  failed?: boolean;
}

export interface FileInfo {
  file_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  chunk_size: number;
  chunk_count: number;
  status: string;
  created_at: string;
  deleted_at: string | null;
}

export interface FilesPage {
  files: FileInfo[];
  next_cursor: string | null;
}

/** One part's assigned bot in a striped upload session. */
export interface PartAssignment {
  part_number: number;
  channel_id: string;
  channel: string;
}

export interface CreateUploadResponse {
  upload_id: string;
  upload_url: string;
  chunk_size: number;
  total_chunks: number;
  channel: string | null;
  part_assignments: PartAssignment[];
  expires_at: string;
}

/** GET /api/uploads/:id — session status plus a fresh transfer capability. */
export interface UploadStatusResponse {
  upload_id: string;
  chunk_size: number;
  total_chunks: number;
  channel: string;
  expires_at: string;
  status: string;
  uploaded_chunks: number[];
  missing_chunks: number[];
  part_assignments: PartAssignment[];
  capability: string;
  upload_url: string;
}

export interface CompleteUploadResponse {
  file_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  chunk_count: number;
  status: string;
  created_at: string;
}

export type HealthMap = Record<string, ChannelHealth>;
