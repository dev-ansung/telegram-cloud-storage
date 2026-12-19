// Strict MCP tool input/output schemas (TECHNICAL.md §15).
// Inputs are bounded and reject unknown keys. Outputs are structured,
// bounded metadata only: file bytes and Telegram file URLs never appear;
// signed transfer URLs appear only in the exact upload/download result
// that requested them.

import { z } from "zod";

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, "must be an opaque ID");
const isoDateTime = z.string().min(1).max(64);
const botToken = z.string().min(1).max(512);
const chatId = z.string().min(1).max(64);
const channelName = z.string().min(1).max(128);
const priority = z.number().int().min(1).max(1000);

export const createUploadInput = z
  .object({
    filename: z.string().min(1).max(1024),
    mime_type: z.string().min(1).max(255).optional(),
    size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    channel: z.string().min(1).max(128).optional(),
    allow_failover: z.boolean().optional(),
    idempotency_key: z.string().min(1).max(256).optional(),
  })
  .strict();
export const uploadIdInput = z.object({ upload_id: id }).strict();
// 256 digests a call keeps the MCP body bounded; call again for more.
export const preflightInput = z
  .object({
    upload_id: id,
    parts: z
      .array(
        z
          .object({
            part_number: z.number().int().min(0).max(100_000),
            sha256: z.string().regex(/^[0-9a-f]{64}$/),
          })
          .strict(),
      )
      .max(256),
  })
  .strict();
export const listFilesInput = z
  .object({
    cursor: z.string().min(1).max(1024).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export const fileIdInput = z.object({ file_id: id }).strict();
export const cleanupJobIdInput = z.object({ cleanup_job_id: id }).strict();
export const emptyInput = z.object({}).strict();
export const createChannelInput = z
  .object({
    name: channelName.optional(),
    chat_id: chatId,
    bot_token: botToken,
    priority: priority.optional(),
    enabled: z.boolean().optional(),
  })
  .strict();
export const updateChannelInput = z
  .object({
    channel_id: id,
    name: channelName.optional(),
    chat_id: chatId.optional(),
    priority: priority.optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.name !== undefined ||
      value.chat_id !== undefined ||
      value.priority !== undefined ||
      value.enabled !== undefined,
    { message: "at least one channel field must be provided" },
  );
export const channelIdInput = z.object({ channel_id: id }).strict();
export const rotateCredentialInput = z.object({ channel_id: id, bot_token: botToken }).strict();
export const retireCredentialInput = z.object({ channel_id: id, credential_id: id }).strict();

const partAssignment = z
  .object({
    part_number: z.number().int().min(0),
    channel_id: id,
    channel: z.string().max(128),
  })
  .strict();

export const uploadOutput = z
  .object({
    upload_id: id,
    status: z.string().max(64),
    // Set only for a completed upload whose file record exists.
    file_id: id.nullable(),
    // Null unless the session still accepts parts (created/uploading).
    upload_url: z.string().url().max(4096).nullable(),
    part_url_template: z.string().max(4096).nullable(),
    part_upload_method: z.literal("PUT"),
    chunk_size: z.number().int().positive(),
    total_chunks: z.number().int().min(0),
    channel: z.string().max(128),
    uploaded_chunks: z.array(z.number().int().min(0)).max(100_000),
    missing_chunks: z.array(z.number().int().min(0)).max(100_000),
    part_assignments: z.array(partAssignment).max(100_000),
    expires_at: isoDateTime,
    instruction: z.string().max(512),
  })
  .strict();

export const fileInfoOutput = z
  .object({
    file_id: id,
    filename: z.string().max(1024),
    mime_type: z.string().max(255),
    size_bytes: z.number().int().min(0),
    chunk_size: z.number().int().positive(),
    chunk_count: z.number().int().min(0),
    status: z.string().max(64),
    created_at: isoDateTime,
  })
  .strict();

export const completedFileOutput = z
  .object({
    file_id: id,
    filename: z.string().max(1024),
    mime_type: z.string().max(255),
    size_bytes: z.number().int().min(0),
    chunk_count: z.number().int().min(0),
    status: z.string().max(64),
    created_at: isoDateTime,
  })
  .strict();

export const preflightOutput = z
  .object({
    upload_id: id,
    adopted_chunks: z.array(z.number().int().min(0)).max(100_000),
    missing_chunks: z.array(z.number().int().min(0)).max(100_000),
  })
  .strict();

export const cancelUploadOutput = z
  .object({ upload_id: id, status: z.literal("cancelled") })
  .strict();

export const listFilesOutput = z
  .object({
    files: z.array(fileInfoOutput).max(100),
    next_cursor: z.string().max(1024).nullable(),
  })
  .strict();

export const downloadUrlOutput = z
  .object({
    download_url: z.string().url().max(4096),
    expires_at: isoDateTime,
  })
  .strict();

export const deleteFileOutput = z
  .object({
    file_id: id,
    cleanup_job_id: id,
    status: z.string().max(64),
  })
  .strict();

export const cleanupStatusOutput = z
  .object({
    job_id: id,
    file_id: id.nullable(),
    upload_id: id.nullable(),
    status: z.string().max(64),
    attempts: z.number().int().min(0),
    items: z
      .array(
        z
          .object({
            id,
            storage_channel_id: id,
            telegram_message_id: z.number().int(),
            status: z.string().max(64),
            attempts: z.number().int().min(0),
            last_error_code: z.string().max(128).nullable(),
          })
          .strict(),
      )
      .max(100_000),
    created_at: isoDateTime,
    updated_at: isoDateTime,
  })
  .strict();

export const storageStatsOutput = z
  .object({
    files: z
      .object({
        count: z.number().int().min(0),
        bytes: z.number().int().min(0),
      })
      .strict(),
    channels: z
      .object({
        total: z.number().int().min(0),
        enabled: z.number().int().min(0),
      })
      .strict(),
    cleanup_jobs_queued: z.number().int().min(0),
    cleanup_jobs_retry_wait: z.number().int().min(0),
  })
  .strict();

export const channelInfoOutput = z
  .object({
    id,
    name: channelName,
    chat_id: chatId,
    bot_identity_id: id,
    telegram_bot_id: z.string().max(64),
    bot_username: z.string().max(128).nullable(),
    current_credential_id: id,
    credential_configured: z.boolean(),
    enabled: z.boolean(),
    priority,
    created_at: isoDateTime,
    updated_at: isoDateTime,
  })
  .strict();

export const listChannelsOutput = z
  .object({ channels: z.array(channelInfoOutput).max(10_000) })
  .strict();

export const rotateCredentialOutput = z
  .object({
    channel_id: id,
    credential_id: id,
    bot_identity_id: id,
    version: z.number().int().positive(),
    status: z.string().max(64),
    created_at: isoDateTime,
  })
  .strict();

export const retireCredentialOutput = z
  .object({
    channel_id: id,
    credential_id: id,
    status: z.literal("retired"),
  })
  .strict();
