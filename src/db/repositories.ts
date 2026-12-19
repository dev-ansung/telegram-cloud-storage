// D1 repositories (TECHNICAL.md §7). One typed row interface and a set of
// parameterized queries per table. Timestamps are UTC ISO-8601 strings.
// No SQL is built from user input; every value is a bound parameter.

import { all, batch, first, run } from "./index";

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export interface BotIdentityRow {
  id: string;
  telegram_bot_id: string;
  username: string | null;
  created_at: string;
}

export interface BotCredentialRow {
  id: string;
  bot_identity_id: string;
  version: number;
  token_ciphertext: string;
  token_nonce: string;
  key_version: string;
  token_fingerprint: string;
  status: "active" | "retired" | "revoked";
  created_at: string;
  retired_at: string | null;
}

export interface StorageChannelRow {
  id: string;
  name: string;
  chat_id: string;
  bot_identity_id: string;
  current_credential_id: string;
  enabled: number;
  priority: number;
  created_at: string;
  updated_at: string;
}

export interface FileRow {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  chunk_size: number;
  chunk_count: number;
  status: "active" | "deleting" | "deleted";
  created_at: string;
  deleted_at: string | null;
  /** Null = system (telemetry archive), root-only. */
  owner_id: string | null;
}

export interface FileChunkRow {
  file_id: string;
  part_number: number;
  storage_channel_id: string;
  credential_version_id: string;
  telegram_file_id: string;
  telegram_message_id: number;
  size_bytes: number;
  sha256: string;
  created_at: string;
  physical_chunk_id?: string | null;
}

export interface UploadSessionRow {
  id: string;
  idempotency_key: string | null;
  request_fingerprint: string;
  filename: string;
  mime_type: string;
  expected_size: number;
  chunk_size: number;
  total_chunks: number;
  preferred_channel_id: string | null;
  active_channel_id: string;
  routing_version: string;
  status:
    | "created"
    | "uploading"
    | "finalizing"
    | "completed"
    | "cancelling"
    | "cancelled"
    | "expired"
    | "failed";
  version: number;
  created_at: string;
  expires_at: string;
  completed_at: string | null;
  created_by_token_id?: string | null;
  /** Null = system upload; the published file inherits this. */
  owner_id: string | null;
}

export interface UploadCandidateRow {
  upload_id: string;
  ordinal: number;
  storage_channel_id: string;
  state: "pending" | "active" | "failed" | "exhausted";
  failure_code: string | null;
  updated_at: string;
}

export interface UploadPartRow {
  upload_id: string;
  part_number: number;
  storage_channel_id: string;
  credential_version_id: string;
  telegram_file_id: string;
  telegram_message_id: number;
  size_bytes: number;
  sha256: string;
  status: "accepted" | "cleanup_pending";
  uploaded_at: string;
  physical_chunk_id?: string | null;
}

export interface ApiTokenRow {
  id: string;
  name: string;
  token_hash: string;
  scopes_json: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  owner_id: string;
}

export interface IdempotencyRow {
  key: string;
  operation: string;
  request_fingerprint: string;
  resource_id: string;
  created_at: string;
  expires_at: string;
}

export interface CleanupJobRow {
  id: string;
  file_id: string | null;
  upload_id: string | null;
  status: "queued" | "running" | "retry_wait" | "completed" | "partial" | "failed";
  attempts: number;
  available_at: string;
  lease_until: string | null;
  last_error_code: string | null;
  created_at: string;
  updated_at: string;
}

export interface CleanupJobItemRow {
  id: string;
  job_id: string;
  storage_channel_id: string;
  credential_version_id: string;
  telegram_message_id: number;
  status: "pending" | "deleted" | "unavailable" | "retry_wait" | "failed";
  attempts: number;
  available_at: string;
  last_error_code: string | null;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Bot identities + credentials
// ---------------------------------------------------------------------------

export async function findBotIdentityByTelegramId(
  db: D1Database,
  telegramBotId: string,
): Promise<BotIdentityRow | null> {
  return first<BotIdentityRow>(
    db,
    "SELECT * FROM bot_identities WHERE telegram_bot_id = ?",
    telegramBotId,
  );
}

export async function findBotIdentityById(
  db: D1Database,
  id: string,
): Promise<BotIdentityRow | null> {
  return first<BotIdentityRow>(db, "SELECT * FROM bot_identities WHERE id = ?", id);
}

export async function insertBotIdentity(db: D1Database, row: BotIdentityRow): Promise<void> {
  await run(
    db,
    "INSERT INTO bot_identities (id, telegram_bot_id, username, created_at) VALUES (?, ?, ?, ?)",
    row.id,
    row.telegram_bot_id,
    row.username,
    row.created_at,
  );
}

export async function findCredentialById(
  db: D1Database,
  id: string,
): Promise<BotCredentialRow | null> {
  return first<BotCredentialRow>(db, "SELECT * FROM bot_credentials WHERE id = ?", id);
}

export async function maxCredentialVersion(db: D1Database, botIdentityId: string): Promise<number> {
  const row = await first<{ v: number | null }>(
    db,
    "SELECT MAX(version) AS v FROM bot_credentials WHERE bot_identity_id = ?",
    botIdentityId,
  );
  return row?.v ?? 0;
}

export async function insertBotCredential(db: D1Database, row: BotCredentialRow): Promise<void> {
  await run(
    db,
    `INSERT INTO bot_credentials
       (id, bot_identity_id, version, token_ciphertext, token_nonce, key_version,
        token_fingerprint, status, created_at, retired_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.bot_identity_id,
    row.version,
    row.token_ciphertext,
    row.token_nonce,
    row.key_version,
    row.token_fingerprint,
    row.status,
    row.created_at,
    row.retired_at,
  );
}

export async function setCredentialStatus(
  db: D1Database,
  id: string,
  status: "active" | "retired" | "revoked",
  retiredAt: string | null,
): Promise<boolean> {
  const result = await run(
    db,
    "UPDATE bot_credentials SET status = ?, retired_at = ? WHERE id = ?",
    status,
    retiredAt,
    id,
  );
  return (result.meta?.changes ?? 0) === 1;
}

/** Count retained references to a credential version (chunks, parts, cleanup items). */
export async function countCredentialReferences(
  db: D1Database,
  credentialId: string,
): Promise<number> {
  const [a, b, c] = await Promise.all([
    first<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM file_chunks WHERE credential_version_id = ?",
      credentialId,
    ),
    first<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM upload_parts WHERE credential_version_id = ?",
      credentialId,
    ),
    first<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM cleanup_job_items WHERE credential_version_id = ? AND status IN ('pending','retry_wait')",
      credentialId,
    ),
  ]);
  return (a?.n ?? 0) + (b?.n ?? 0) + (c?.n ?? 0);
}

// ---------------------------------------------------------------------------
// Storage channels (destinations)
// ---------------------------------------------------------------------------

export async function listStorageChannels(db: D1Database): Promise<StorageChannelRow[]> {
  return all<StorageChannelRow>(
    db,
    "SELECT * FROM storage_channels ORDER BY priority ASC, name ASC",
  );
}

export async function listEnabledChannels(db: D1Database): Promise<StorageChannelRow[]> {
  return all<StorageChannelRow>(
    db,
    "SELECT * FROM storage_channels WHERE enabled = 1 ORDER BY priority ASC, name ASC",
  );
}

export async function findChannelById(
  db: D1Database,
  id: string,
): Promise<StorageChannelRow | null> {
  return first<StorageChannelRow>(db, "SELECT * FROM storage_channels WHERE id = ?", id);
}

export async function findChannelByName(
  db: D1Database,
  name: string,
): Promise<StorageChannelRow | null> {
  return first<StorageChannelRow>(db, "SELECT * FROM storage_channels WHERE name = ?", name);
}

export async function insertStorageChannel(db: D1Database, row: StorageChannelRow): Promise<void> {
  await run(
    db,
    `INSERT INTO storage_channels
       (id, name, chat_id, bot_identity_id, current_credential_id, enabled, priority, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.name,
    row.chat_id,
    row.bot_identity_id,
    row.current_credential_id,
    row.enabled,
    row.priority,
    row.created_at,
    row.updated_at,
  );
}

export async function updateChannelSettings(
  db: D1Database,
  id: string,
  fields: {
    name?: string;
    chat_id?: string;
    priority?: number;
    enabled?: number;
    current_credential_id?: string;
    updated_at: string;
  },
): Promise<boolean> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (fields.name !== undefined) {
    sets.push("name = ?");
    params.push(fields.name);
  }
  if (fields.chat_id !== undefined) {
    sets.push("chat_id = ?");
    params.push(fields.chat_id);
  }
  if (fields.priority !== undefined) {
    sets.push("priority = ?");
    params.push(fields.priority);
  }
  if (fields.enabled !== undefined) {
    sets.push("enabled = ?");
    params.push(fields.enabled);
  }
  if (fields.current_credential_id !== undefined) {
    sets.push("current_credential_id = ?");
    params.push(fields.current_credential_id);
  }
  sets.push("updated_at = ?");
  params.push(fields.updated_at);
  params.push(id);
  const result = await run(
    db,
    `UPDATE storage_channels SET ${sets.join(", ")} WHERE id = ?`,
    ...params,
  );
  return (result.meta?.changes ?? 0) === 1;
}

// ---------------------------------------------------------------------------
// Files + file chunks
// ---------------------------------------------------------------------------

export async function insertFile(db: D1Database, row: FileRow): Promise<void> {
  await run(
    db,
    `INSERT INTO files (id, filename, mime_type, size_bytes, chunk_size, chunk_count, status, created_at, deleted_at, owner_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.filename,
    row.mime_type,
    row.size_bytes,
    row.chunk_size,
    row.chunk_count,
    row.status,
    row.created_at,
    row.deleted_at,
    row.owner_id,
  );
}

export async function findFileById(db: D1Database, id: string): Promise<FileRow | null> {
  return first<FileRow>(db, "SELECT * FROM files WHERE id = ?", id);
}

/** Active files, newest first. `ownerId` scopes the page to that one
 * owner (normal listing, root included); undefined is internal work. */
export async function listActiveFilesPage(
  db: D1Database,
  limit: number,
  ownerId?: string,
  cursorCreatedAt?: string,
  cursorId?: string,
): Promise<FileRow[]> {
  const clauses = ["status = 'active'"];
  const params: unknown[] = [];
  if (ownerId !== undefined) {
    clauses.push("owner_id = ?");
    params.push(ownerId);
  }
  if (cursorCreatedAt !== undefined && cursorId !== undefined) {
    clauses.push("(created_at < ? OR (created_at = ? AND id < ?))");
    params.push(cursorCreatedAt, cursorCreatedAt, cursorId);
  }
  return all<FileRow>(
    db,
    `SELECT * FROM files WHERE ${clauses.join(" AND ")}
     ORDER BY created_at DESC, id DESC LIMIT ?`,
    ...params,
    limit,
  );
}

export async function countActiveFiles(db: D1Database): Promise<{ count: number; bytes: number }> {
  const row = await first<{ n: number; b: number | null }>(
    db,
    "SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS b FROM files WHERE status = 'active'",
  );
  return { count: row?.n ?? 0, bytes: row?.b ?? 0 };
}

export async function setFileStatus(
  db: D1Database,
  id: string,
  status: FileRow["status"],
  deletedAt: string | null,
): Promise<boolean> {
  const result = await run(
    db,
    "UPDATE files SET status = ?, deleted_at = ? WHERE id = ?",
    status,
    deletedAt,
    id,
  );
  return (result.meta?.changes ?? 0) === 1;
}

export async function listFileChunks(db: D1Database, fileId: string): Promise<FileChunkRow[]> {
  return all<FileChunkRow>(
    db,
    "SELECT * FROM file_chunks WHERE file_id = ? ORDER BY part_number ASC",
    fileId,
  );
}

export async function insertFileChunks(db: D1Database, rows: FileChunkRow[]): Promise<void> {
  await batch(
    db,
    rows.map(
      (r) =>
        [
          `INSERT INTO file_chunks
         (file_id, part_number, storage_channel_id, credential_version_id,
          telegram_file_id, telegram_message_id, size_bytes, sha256, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            r.file_id,
            r.part_number,
            r.storage_channel_id,
            r.credential_version_id,
            r.telegram_file_id,
            r.telegram_message_id,
            r.size_bytes,
            r.sha256,
            r.created_at,
          ],
        ] as [string, unknown[]],
    ),
  );
}

// ---------------------------------------------------------------------------
// Upload sessions, candidates, parts
// ---------------------------------------------------------------------------

export async function insertUploadSession(db: D1Database, row: UploadSessionRow): Promise<void> {
  await run(
    db,
    `INSERT INTO upload_sessions
       (id, idempotency_key, request_fingerprint, filename, mime_type, expected_size,
        chunk_size, total_chunks, preferred_channel_id, active_channel_id, routing_version,
        status, version, created_at, expires_at, completed_at, created_by_token_id, owner_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.idempotency_key,
    row.request_fingerprint,
    row.filename,
    row.mime_type,
    row.expected_size,
    row.chunk_size,
    row.total_chunks,
    row.preferred_channel_id,
    row.active_channel_id,
    row.routing_version,
    row.status,
    row.version,
    row.created_at,
    row.expires_at,
    row.completed_at,
    row.created_by_token_id ?? null,
    row.owner_id,
  );
}

export async function findUploadSession(
  db: D1Database,
  id: string,
): Promise<UploadSessionRow | null> {
  return first<UploadSessionRow>(db, "SELECT * FROM upload_sessions WHERE id = ?", id);
}

export async function insertUploadCandidates(
  db: D1Database,
  rows: UploadCandidateRow[],
): Promise<void> {
  await batch(
    db,
    rows.map(
      (r) =>
        [
          `INSERT INTO upload_session_candidates
         (upload_id, ordinal, storage_channel_id, state, failure_code, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
          [r.upload_id, r.ordinal, r.storage_channel_id, r.state, r.failure_code, r.updated_at],
        ] as [string, unknown[]],
    ),
  );
}

export async function listUploadCandidates(
  db: D1Database,
  uploadId: string,
): Promise<UploadCandidateRow[]> {
  return all<UploadCandidateRow>(
    db,
    "SELECT * FROM upload_session_candidates WHERE upload_id = ? ORDER BY ordinal ASC",
    uploadId,
  );
}

export async function setCandidateState(
  db: D1Database,
  uploadId: string,
  channelId: string,
  state: UploadCandidateRow["state"],
  failureCode: string | null,
  now: string,
): Promise<void> {
  await run(
    db,
    `UPDATE upload_session_candidates SET state = ?, failure_code = ?, updated_at = ?
     WHERE upload_id = ? AND storage_channel_id = ?`,
    state,
    failureCode,
    now,
    uploadId,
    channelId,
  );
}

export async function setSessionActiveChannel(
  db: D1Database,
  uploadId: string,
  channelId: string,
  version: number,
  now: string,
): Promise<boolean> {
  // Compare-and-swap on the session version (§5.2): concurrent requests
  // must not race the active destination.
  const result = await run(
    db,
    `UPDATE upload_sessions SET active_channel_id = ?, version = version + 1
     WHERE id = ? AND version = ?`,
    channelId,
    uploadId,
    version,
  );
  void now;
  return (result.meta?.changes ?? 0) === 1;
}

export async function setSessionStatus(
  db: D1Database,
  uploadId: string,
  status: UploadSessionRow["status"],
  expectedVersion?: number,
  completedAt?: string | null,
): Promise<boolean> {
  if (expectedVersion !== undefined) {
    const result = await run(
      db,
      `UPDATE upload_sessions SET status = ?, version = version + 1, completed_at = COALESCE(?, completed_at)
       WHERE id = ? AND version = ?`,
      status,
      completedAt ?? null,
      uploadId,
      expectedVersion,
    );
    return (result.meta?.changes ?? 0) === 1;
  }
  const result = await run(
    db,
    `UPDATE upload_sessions SET status = ?, version = version + 1, completed_at = COALESCE(?, completed_at)
     WHERE id = ?`,
    status,
    completedAt ?? null,
    uploadId,
  );
  return (result.meta?.changes ?? 0) === 1;
}

export async function listUploadParts(db: D1Database, uploadId: string): Promise<UploadPartRow[]> {
  return all<UploadPartRow>(
    db,
    "SELECT * FROM upload_parts WHERE upload_id = ? ORDER BY part_number ASC",
    uploadId,
  );
}

export async function findUploadPart(
  db: D1Database,
  uploadId: string,
  partNumber: number,
): Promise<UploadPartRow | null> {
  return first<UploadPartRow>(
    db,
    "SELECT * FROM upload_parts WHERE upload_id = ? AND part_number = ?",
    uploadId,
    partNumber,
  );
}

export async function insertUploadPart(db: D1Database, row: UploadPartRow): Promise<void> {
  await run(
    db,
    `INSERT INTO upload_parts
       (upload_id, part_number, storage_channel_id, credential_version_id,
        telegram_file_id, telegram_message_id, size_bytes, sha256, status, uploaded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.upload_id,
    row.part_number,
    row.storage_channel_id,
    row.credential_version_id,
    row.telegram_file_id,
    row.telegram_message_id,
    row.size_bytes,
    row.sha256,
    row.status,
    row.uploaded_at,
  );
}

export async function setUploadPartsStatus(
  db: D1Database,
  uploadId: string,
  status: UploadPartRow["status"],
): Promise<void> {
  await run(db, "UPDATE upload_parts SET status = ? WHERE upload_id = ?", status, uploadId);
}

/** Remove staging part rows once durable file/chunk rows exist (§8.5 step 7). */
export async function deleteUploadParts(db: D1Database, uploadId: string): Promise<void> {
  await run(db, "DELETE FROM upload_parts WHERE upload_id = ?", uploadId);
}

/** Remove the persisted routing snapshot once the session is terminal. */
export async function deleteUploadCandidates(db: D1Database, uploadId: string): Promise<void> {
  await run(db, "DELETE FROM upload_session_candidates WHERE upload_id = ?", uploadId);
}

export async function listExpiredUploadSessions(
  db: D1Database,
  now: string,
): Promise<UploadSessionRow[]> {
  return all<UploadSessionRow>(
    db,
    `SELECT * FROM upload_sessions
     WHERE status IN ('created', 'uploading') AND expires_at <= ?
     ORDER BY expires_at ASC LIMIT 100`,
    now,
  );
}

// ---------------------------------------------------------------------------
// API tokens + idempotency
// ---------------------------------------------------------------------------

export async function insertApiToken(
  db: D1Database,
  row: Pick<
    ApiTokenRow,
    "id" | "name" | "token_hash" | "scopes_json" | "created_at" | "expires_at" | "owner_id"
  >,
): Promise<void> {
  await run(
    db,
    `INSERT INTO api_tokens (id, name, token_hash, scopes_json, created_at, last_used_at, expires_at, revoked_at, owner_id)
     VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?)`,
    row.id,
    row.name,
    row.token_hash,
    row.scopes_json,
    row.created_at,
    row.expires_at,
    row.owner_id,
  );
}

export async function updateTokenLastUsed(db: D1Database, id: string, now: string): Promise<void> {
  await run(db, "UPDATE api_tokens SET last_used_at = ? WHERE id = ?", now, id);
}

export async function revokeApiToken(db: D1Database, id: string, now: string): Promise<boolean> {
  const result = await run(
    db,
    "UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    now,
    id,
  );
  return (result.meta?.changes ?? 0) === 1;
}

export async function findIdempotencyKey(
  db: D1Database,
  key: string,
): Promise<IdempotencyRow | null> {
  return first<IdempotencyRow>(db, "SELECT * FROM idempotency_keys WHERE key = ?", key);
}

export async function deleteIdempotencyKey(db: D1Database, key: string): Promise<void> {
  await run(db, "DELETE FROM idempotency_keys WHERE key = ?", key);
}

export async function insertIdempotencyKey(db: D1Database, row: IdempotencyRow): Promise<boolean> {
  try {
    await run(
      db,
      `INSERT INTO idempotency_keys (key, operation, request_fingerprint, resource_id, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      row.key,
      row.operation,
      row.request_fingerprint,
      row.resource_id,
      row.created_at,
      row.expires_at,
    );
    return true;
  } catch {
    // Primary-key conflict: another request already holds this key.
    return false;
  }
}

// ---------------------------------------------------------------------------
// Cleanup jobs + items
// ---------------------------------------------------------------------------

export async function insertCleanupJob(db: D1Database, row: CleanupJobRow): Promise<void> {
  await run(
    db,
    `INSERT INTO cleanup_jobs
       (id, file_id, upload_id, status, attempts, available_at, lease_until, last_error_code, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.file_id,
    row.upload_id,
    row.status,
    row.attempts,
    row.available_at,
    row.lease_until,
    row.last_error_code,
    row.created_at,
    row.updated_at,
  );
}

export async function insertCleanupJobItems(
  db: D1Database,
  rows: CleanupJobItemRow[],
): Promise<void> {
  await batch(
    db,
    rows.map(
      (r) =>
        [
          `INSERT INTO cleanup_job_items
         (id, job_id, storage_channel_id, credential_version_id, telegram_message_id,
          status, attempts, available_at, last_error_code, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            r.id,
            r.job_id,
            r.storage_channel_id,
            r.credential_version_id,
            r.telegram_message_id,
            r.status,
            r.attempts,
            r.available_at,
            r.last_error_code,
            r.updated_at,
          ],
        ] as [string, unknown[]],
    ),
  );
}

export async function findCleanupJob(db: D1Database, id: string): Promise<CleanupJobRow | null> {
  return first<CleanupJobRow>(db, "SELECT * FROM cleanup_jobs WHERE id = ?", id);
}

export async function listCleanupJobItems(
  db: D1Database,
  jobId: string,
): Promise<CleanupJobItemRow[]> {
  return all<CleanupJobItemRow>(
    db,
    "SELECT * FROM cleanup_job_items WHERE job_id = ? ORDER BY updated_at ASC",
    jobId,
  );
}

export async function listDueCleanupJobs(
  db: D1Database,
  now: string,
  limit: number,
): Promise<CleanupJobRow[]> {
  // A `running` job whose lease has expired belonged to a worker that
  // died mid-run: it is due again regardless of available_at (its
  // items keep their own statuses/backoff, so finished work is not
  // redone and a retry_wait item is not run early).
  return all<CleanupJobRow>(
    db,
    `SELECT * FROM cleanup_jobs
     WHERE (status IN ('queued', 'retry_wait')
              AND available_at <= ?
              AND (lease_until IS NULL OR lease_until <= ?))
        OR (status = 'running' AND lease_until IS NOT NULL AND lease_until <= ?)
     ORDER BY available_at ASC LIMIT ?`,
    now,
    now,
    now,
    limit,
  );
}

export async function claimCleanupJob(
  db: D1Database,
  id: string,
  now: string,
  leaseUntil: string,
): Promise<boolean> {
  // One conditional UPDATE, so concurrent claimants get one winner. A
  // live lease is never stolen: `running` is claimable only once its
  // lease has expired, and terminal jobs never match.
  const result = await run(
    db,
    `UPDATE cleanup_jobs SET status = 'running', lease_until = ?, updated_at = ?
     WHERE id = ?
       AND ((status IN ('queued', 'retry_wait')
               AND (lease_until IS NULL OR lease_until <= ?))
            OR (status = 'running' AND lease_until IS NOT NULL AND lease_until <= ?))`,
    leaseUntil,
    now,
    id,
    now,
    now,
  );
  return (result.meta?.changes ?? 0) === 1;
}

export async function updateCleanupJob(
  db: D1Database,
  id: string,
  fields: {
    status: CleanupJobRow["status"];
    attempts?: number;
    available_at?: string;
    last_error_code?: string | null;
    updated_at: string;
  },
): Promise<void> {
  const sets: string[] = ["status = ?"];
  const params: unknown[] = [fields.status];
  if (fields.attempts !== undefined) {
    sets.push("attempts = ?");
    params.push(fields.attempts);
  }
  if (fields.available_at !== undefined) {
    sets.push("available_at = ?");
    params.push(fields.available_at);
  }
  if (fields.last_error_code !== undefined) {
    sets.push("last_error_code = ?");
    params.push(fields.last_error_code);
  }
  sets.push("lease_until = NULL");
  sets.push("updated_at = ?");
  params.push(fields.updated_at);
  params.push(id);
  await run(db, `UPDATE cleanup_jobs SET ${sets.join(", ")} WHERE id = ?`, ...params);
}

export async function updateCleanupJobItem(
  db: D1Database,
  id: string,
  fields: {
    status: CleanupJobItemRow["status"];
    attempts?: number;
    available_at?: string;
    last_error_code?: string | null;
    updated_at: string;
  },
): Promise<void> {
  const sets: string[] = ["status = ?"];
  const params: unknown[] = [fields.status];
  if (fields.attempts !== undefined) {
    sets.push("attempts = ?");
    params.push(fields.attempts);
  }
  if (fields.available_at !== undefined) {
    sets.push("available_at = ?");
    params.push(fields.available_at);
  }
  if (fields.last_error_code !== undefined) {
    sets.push("last_error_code = ?");
    params.push(fields.last_error_code);
  }
  sets.push("updated_at = ?");
  params.push(fields.updated_at);
  params.push(id);
  await run(db, `UPDATE cleanup_job_items SET ${sets.join(", ")} WHERE id = ?`, ...params);
}

export async function countCleanupJobsByStatus(
  db: D1Database,
  status: CleanupJobRow["status"],
): Promise<number> {
  const row = await first<{ n: number }>(
    db,
    "SELECT COUNT(*) AS n FROM cleanup_jobs WHERE status = ?",
    status,
  );
  return row?.n ?? 0;
}
