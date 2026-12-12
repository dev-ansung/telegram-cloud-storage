// Durable cleanup and reconciliation jobs (TECHNICAL.md §10).
// Logical deletion is immediate; Telegram message deletion is a
// retryable background job. Jobs are claimed with leases, processed in
// bounded batches, and re-running a job is safe (idempotent). Per-item
// outcomes: deleted, unavailable, retry_wait, failed.

import type { AppContext } from "../context";
import { newId, nowIso } from "../context";
import { deletePartAssignments } from "../db/assignments";
import {
  type CleanupJobItemRow,
  type CleanupJobRow,
  claimCleanupJob,
  deleteUploadCandidates,
  deleteUploadParts,
  findChannelById,
  findCleanupJob,
  insertCleanupJob,
  insertCleanupJobItems,
  listCleanupJobItems,
  listDueCleanupJobs,
  setFileStatus,
  updateCleanupJob,
  updateCleanupJobItem,
} from "../db/repositories";
import { type HttpError, notFound } from "../http/errors";
import { decryptCredentialById } from "../pool/credentials";
import { type TelegramApi, TelegramError } from "../telegram/client";
import { deleteMessage } from "../telegram/delete";

export interface CleanupPartRef {
  storage_channel_id: string;
  credential_version_id: string;
  telegram_message_id: number;
}

export interface CleanupJobInfo {
  job_id: string;
  file_id: string | null;
  upload_id: string | null;
  status: string;
  attempts: number;
  items: Array<{
    id: string;
    storage_channel_id: string;
    telegram_message_id: number;
    status: string;
    attempts: number;
    last_error_code: string | null;
  }>;
  created_at: string;
  updated_at: string;
}

const MAX_ITEM_ATTEMPTS = 10;
const LEASE_SECONDS = 60;

/** Create a durable cleanup job with one item per Telegram message. */
export async function createCleanupJobForParts(
  ctx: AppContext,
  fileId: string | null,
  uploadId: string | null,
  parts: CleanupPartRef[],
): Promise<string> {
  const now = nowIso(ctx);
  const jobId = newId("job_");
  await insertCleanupJob(ctx.db, {
    id: jobId,
    file_id: fileId,
    upload_id: uploadId,
    status: "queued",
    attempts: 0,
    available_at: now,
    lease_until: null,
    last_error_code: null,
    created_at: now,
    updated_at: now,
  });
  if (parts.length > 0) {
    await insertCleanupJobItems(
      ctx.db,
      parts.map((p) => ({
        id: newId("itm_"),
        job_id: jobId,
        storage_channel_id: p.storage_channel_id,
        credential_version_id: p.credential_version_id,
        telegram_message_id: p.telegram_message_id,
        status: "pending" as const,
        attempts: 0,
        available_at: now,
        last_error_code: null,
        updated_at: now,
      })),
    );
  }
  return jobId;
}

export async function getCleanupJobStatus(ctx: AppContext, jobId: string): Promise<CleanupJobInfo> {
  const job = await findCleanupJob(ctx.db, jobId);
  if (!job) throw notFound("Cleanup job not found");
  const items = await listCleanupJobItems(ctx.db, jobId);
  return {
    job_id: job.id,
    file_id: job.file_id,
    upload_id: job.upload_id,
    status: job.status,
    attempts: job.attempts,
    items: items.map((i) => ({
      id: i.id,
      storage_channel_id: i.storage_channel_id,
      telegram_message_id: i.telegram_message_id,
      status: i.status,
      attempts: i.attempts,
      last_error_code: i.last_error_code,
    })),
    created_at: job.created_at,
    updated_at: job.updated_at,
  };
}

function retryDelayMs(attempts: number): number {
  // Bounded exponential backoff with a 5-minute cap (§10.2).
  return Math.min(5_000 * 2 ** attempts, 300_000);
}

/** Process one cleanup item. Returns the terminal/transient outcome. */
async function processItem(
  ctx: AppContext,
  item: CleanupJobItemRow,
): Promise<{ status: CleanupJobItemRow["status"]; errorCode: string | null }> {
  const now = nowIso(ctx);
  const channel = await findChannelById(ctx.db, item.storage_channel_id);
  if (!channel) return { status: "unavailable", errorCode: "channel_missing" };
  let client: TelegramApi;
  try {
    const { token } = await decryptCredentialById(ctx, item.credential_version_id);
    client = ctx.telegramFactory(token, ctx.config.maxConcurrentTelegramOperations, {
      channelId: item.storage_channel_id,
    });
  } catch {
    return { status: "unavailable", errorCode: "credential_unavailable" };
  }
  try {
    await deleteMessage(client, channel.chat_id, item.telegram_message_id);
    // deleteMessage returns false when Telegram says the message is
    // already gone: the goal (message absent) is achieved either way.
    return { status: "deleted", errorCode: null };
  } catch (error) {
    if (error instanceof TelegramError) {
      if (
        error.kind === "authentication" ||
        error.kind === "permission" ||
        error.kind === "invalid_resource"
      ) {
        // "message to delete not found" arrives as invalid_resource from
        // some clients; treat a missing message as already deleted.
        if (error.kind === "invalid_resource") return { status: "deleted", errorCode: null };
        return { status: "unavailable", errorCode: error.kind };
      }
      return { status: "retry_wait", errorCode: error.kind };
    }
    return { status: "retry_wait", errorCode: "transient" };
  } finally {
    void now;
  }
}

interface ItemOutcomeResult {
  deleted: boolean;
  failed: boolean;
  /** Last error code, only for retry_wait outcomes. */
  lastError: string | null;
}

/**
 * Persist one item's outcome. Returns whether it was deleted or failed,
 * and the error code when it must be retried.
 */
async function persistItemOutcome(
  ctx: AppContext,
  item: CleanupJobItemRow,
  outcome: { status: CleanupJobItemRow["status"]; errorCode: string | null },
  attempts: number,
  nowStr: string,
): Promise<ItemOutcomeResult> {
  if (outcome.status === "deleted") {
    await updateCleanupJobItem(ctx.db, item.id, {
      status: "deleted",
      attempts,
      last_error_code: null,
      updated_at: nowStr,
    });
    return { deleted: true, failed: false, lastError: null };
  }
  if (outcome.status === "unavailable") {
    // Unavailable items do not block the job: the message cannot be
    // removed, but logical deletion already holds (§10.2).
    await updateCleanupJobItem(ctx.db, item.id, {
      status: "unavailable",
      attempts,
      last_error_code: outcome.errorCode,
      updated_at: nowStr,
    });
    return { deleted: false, failed: false, lastError: null };
  }
  if (attempts >= MAX_ITEM_ATTEMPTS) {
    await updateCleanupJobItem(ctx.db, item.id, {
      status: "failed",
      attempts,
      last_error_code: outcome.errorCode,
      updated_at: nowStr,
    });
    return { deleted: false, failed: true, lastError: outcome.errorCode };
  }
  await updateCleanupJobItem(ctx.db, item.id, {
    status: "retry_wait",
    attempts,
    available_at: new Date(ctx.now().getTime() + retryDelayMs(attempts)).toISOString(),
    last_error_code: outcome.errorCode,
    updated_at: nowStr,
  });
  return { deleted: false, failed: false, lastError: outcome.errorCode };
}

/** Process one job's actionable items; returns counts and last error. */
async function processJobItems(
  ctx: AppContext,
  job: CleanupJobRow,
  nowStr: string,
): Promise<{ itemsDeleted: number; itemsFailed: number; lastError: string | null }> {
  const items = await listCleanupJobItems(ctx.db, job.id);
  let itemsDeleted = 0;
  let itemsFailed = 0;
  let lastError: string | null = null;
  for (const item of items) {
    const actionable =
      (item.status === "pending" || item.status === "retry_wait") && item.available_at <= nowStr;
    if (!actionable) continue;
    const outcome = await processItem(ctx, item);
    const result = await persistItemOutcome(ctx, item, outcome, item.attempts + 1, nowStr);
    if (result.deleted) itemsDeleted++;
    if (result.failed) itemsFailed++;
    if (result.lastError) lastError = result.lastError;
  }
  return { itemsDeleted, itemsFailed, lastError };
}

/** Derive the job status from its items' final states. */
function deriveJobStatus(items: CleanupJobItemRow[]): CleanupJobRow["status"] {
  if (items.some((i) => i.status === "failed")) return "failed";
  if (items.some((i) => i.status === "retry_wait" || i.status === "pending")) return "retry_wait";
  if (items.some((i) => i.status === "unavailable")) return "partial";
  return "completed";
}

/**
 * Finalize one claimed job: derive its status, persist it, and release
 * what it was cleaning up on terminal outcomes (§10.1).
 */
async function finalizeJob(
  ctx: AppContext,
  job: CleanupJobRow,
  lastError: string | null,
  nowStr: string,
): Promise<void> {
  const refreshed = await listCleanupJobItems(ctx.db, job.id);
  const jobStatus = deriveJobStatus(refreshed);
  await updateCleanupJob(ctx.db, job.id, {
    status: jobStatus,
    attempts: job.attempts + 1,
    available_at:
      jobStatus === "retry_wait"
        ? new Date(ctx.now().getTime() + retryDelayMs(job.attempts + 1)).toISOString()
        : nowStr,
    last_error_code: lastError,
    updated_at: nowIso(ctx),
  });
  // Terminal job outcomes release what they were cleaning up (§10.1):
  // a file whose messages are deleted (or provably unremovable) moves
  // deleting -> deleted; a cancelled/expired upload's staging rows go
  // once its messages are gone.
  if ((jobStatus === "completed" || jobStatus === "partial") && job.file_id) {
    await setFileStatus(ctx.db, job.file_id, "deleted", nowIso(ctx));
  }
  if (jobStatus === "completed" && job.upload_id) {
    await deleteUploadParts(ctx.db, job.upload_id);
    await deleteUploadCandidates(ctx.db, job.upload_id);
    await deletePartAssignments(ctx.db, job.upload_id);
  }
}

/**
 * Claim due jobs with leases and process them in bounded batches (§10.2).
 * Safe to run more than once; a crashed run's lease expires and the job
 * is claimed again.
 */
export async function processDueCleanupJobs(ctx: AppContext): Promise<{
  jobsProcessed: number;
  itemsDeleted: number;
  itemsFailed: number;
}> {
  const now = ctx.now();
  const nowStr = nowIso(ctx);
  const due = await listDueCleanupJobs(ctx.db, nowStr, ctx.config.cleanupBatchSize);
  let jobsProcessed = 0;
  let itemsDeleted = 0;
  let itemsFailed = 0;

  for (const job of due) {
    const leaseUntil = new Date(now.getTime() + LEASE_SECONDS * 1000).toISOString();
    const claimed = await claimCleanupJob(ctx.db, job.id, nowStr, leaseUntil);
    if (!claimed) continue; // another worker claimed it
    jobsProcessed++;
    const result = await processJobItems(ctx, job, nowStr);
    itemsDeleted += result.itemsDeleted;
    itemsFailed += result.itemsFailed;
    await finalizeJob(ctx, job, result.lastError, nowStr);
  }
  return { jobsProcessed, itemsDeleted, itemsFailed };
}

/** Backwards-compatible name from the scaffold. */
export const processCleanupJobs = processDueCleanupJobs;

export function jobNotFound(): HttpError {
  return notFound("Cleanup job not found");
}
