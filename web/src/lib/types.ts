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

/**
 * GET /api/uploads/:id — session status. A fresh transfer capability is
 * minted only while the session is still open (created/uploading); a
 * completed or terminal session returns null for both transfer fields.
 */
export interface UploadStatusResponse {
  upload_id: string;
  chunk_size: number;
  total_chunks: number;
  channel: string;
  expires_at: string;
  status: string;
  uploaded_chunks: number[];
  missing_chunks: number[];
  /** This session's accepted-part digests, for resume verification. */
  accepted_parts: Array<{ part_number: number; size_bytes: number; sha256: string }>;
  part_assignments: PartAssignment[];
  capability: string | null;
  upload_url: string | null;
  /** The finished file's id, or null before completion. */
  file_id: string | null;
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

export interface TelemetryEvent {
  id: string;
  created_at: string;
  day: string;
  request_id: string;
  seq: number;
  category: "http" | "telegram" | "db" | "system";
  name: string;
  outcome: "ok" | "error" | "disconnected";
  duration_ms: number;
  status_code: number | null;
  error_code: string | null;
  actor_token_id: string | null;
  channel_id: string | null;
  resource_id: string | null;
  bytes: number | null;
  detail: Record<string, string | number | boolean | null>;
}

export interface TelemetryEventsPage {
  day: string;
  total: number;
  limit: number;
  offset: number;
  events: TelemetryEvent[];
}

export interface TelemetrySummary {
  day: string;
  total: number;
  by_category: Record<string, number>;
  by_outcome: Record<string, number>;
  http_status_classes: Record<string, number>;
  telegram_calls: number;
  telegram_errors: number;
  db_calls: number;
  audit_events: number;
  bytes: number;
  duration_ms_total: number;
  duration_ms_max: number;
}

/** Who files belong to. Every token sits under one owner; there is no
 *  separate owners screen — owners are made by creating a token. */
export interface Owner {
  id: string;
  name: string;
}

export interface ApiTokenInfo {
  id: string;
  name: string;
  scopes: string[];
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  owner_id: string | null;
  owner_name: string | null;
  token_suffix: string | null;
}

export interface Me {
  id: string;
  name: string;
  scopes: string[];
  owner_id: string | null;
  owner_name: string | null;
}
