// Durable cleanup and reconciliation jobs (TECHNICAL.md §10).
// Logical deletion is immediate; Telegram message deletion is a
// retryable background job. Jobs are claimed with leases, processed in
// bounded batches, and re-running a job is safe (idempotent). Per-item
// outcomes: deleted, unavailable, retry_wait, failed.

import { canAccess } from "../auth/ownership";
import type { AppContext } from "../context";
import { newId, nowIso } from "../context";
import { deletePartAssignments } from "../db/assignments";
import { requeueStrandedCleanupJobs } from "../db/cleanup-queue";
import { cleanupJobOwnerId } from "../db/owners";
import {
  type CleanupJobItemRow,
  type CleanupJobRow,
  claimCleanupJob,
  deleteUploadCandidates,
  deleteUploadParts,
  findCleanupJob,
  insertCleanupJob,
  insertCleanupJobItems,
  listCleanupJobItems,
  listDueCleanupJobs,
  setFileStatus,
  updateCleanupJob,
} from "../db/repositories";
import { type HttpError, notFound } from "../http/errors";
import { ensureInvocationBudget } from "../invocation-budget";
import {
  type JobRunOutcome,
  type RunBudget,
  canStartItem,
  processJobItems,
  scheduleFinalizedJob,
} from "./cleanup-run";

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

const LEASE_SECONDS = 60;
/** Wall-clock ceiling on top of the invocation budget
 *  (invocation-budget.ts): the query and subrequest reservations are
 *  what normally stop a run, but slow Telegram calls must not hold a
 *  cron invocation open either. Whatever is left stays pending for
 *  the next run five minutes later. */
const RUN_BUDGET_MS = 25_000;
/** Claim + list items, before a job's first item. */
const JOB_START_D1_QUERIES = 2;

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
  // Owner-or-root, through the file or session being cleaned up; a
  // system job (or one naming neither) is root-only.
  if (!job || !canAccess(ctx.actor, await cleanupJobOwnerId(ctx.db, jobId))) {
    throw notFound("Cleanup job not found");
  }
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

/** Derive the job status from its items' final states. */
function deriveJobStatus(items: CleanupJobItemRow[]): CleanupJobRow["status"] {
  // Unfinished work first: one exhausted item must not terminal-fail a
  // job whose other items are still pending or waiting out a backoff —
  // a failed job is never claimed again, so they would be stranded.
  if (items.some((i) => i.status === "retry_wait" || i.status === "pending")) return "retry_wait";
  if (items.some((i) => i.status === "failed")) return "failed";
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
  run: JobRunOutcome,
  nowStr: string,
): Promise<void> {
  const refreshed = await listCleanupJobItems(ctx.db, job.id);
  const jobStatus = deriveJobStatus(refreshed);
  const { attempts, availableAt } = scheduleFinalizedJob(
    job,
    refreshed,
    jobStatus,
    run,
    nowStr,
    ctx.now().getTime(),
  );
  await updateCleanupJob(ctx.db, job.id, {
    status: jobStatus,
    attempts,
    available_at: availableAt,
    // A budget/waiting reschedule records no new error and keeps
    // the previous one; terminal outcomes report this run's.
    last_error_code:
      jobStatus === "retry_wait" && !run.hadFailure
        ? (run.lastError ?? job.last_error_code)
        : run.lastError,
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
export async function processDueCleanupJobs(
  rawCtx: AppContext,
  tailReserveD1 = 0,
): Promise<{
  jobsProcessed: number;
  itemsDeleted: number;
  itemsRetained: number;
  itemsFailed: number;
}> {
  // One counted budget per invocation; cron passes its own in, with
  // a reserve for the steps that run after cleanup.
  const ctx = ensureInvocationBudget(rawCtx);
  const now = ctx.now();
  const nowStr = nowIso(ctx);
  await requeueStrandedCleanupJobs(ctx.db, nowStr);
  const due = await listDueCleanupJobs(ctx.db, nowStr, ctx.config.cleanupBatchSize);
  const budget: RunBudget = {
    deadline: Date.now() + RUN_BUDGET_MS,
    tailReserveD1,
    clients: new Map(),
  };
  let jobsProcessed = 0;
  let itemsDeleted = 0;
  let itemsRetained = 0;
  let itemsFailed = 0;

  for (const job of due) {
    // Claim only when the job's start, one whole item, finalization,
    // and the cron tail all fit: claiming a job this run cannot work
    // would just push it into retry backoff.
    if (Date.now() >= budget.deadline || !canStartItem(ctx, budget, JOB_START_D1_QUERIES)) break;
    const leaseUntil = new Date(now.getTime() + LEASE_SECONDS * 1000).toISOString();
    const claimed = await claimCleanupJob(ctx.db, job.id, nowStr, leaseUntil);
    if (!claimed) continue; // another worker claimed it
    jobsProcessed++;
    const result = await processJobItems(ctx, job, nowStr, budget);
    itemsDeleted += result.itemsDeleted;
    itemsRetained += result.itemsRetained;
    itemsFailed += result.itemsFailed;
    await finalizeJob(ctx, job, result, nowStr);
  }
  return { jobsProcessed, itemsDeleted, itemsRetained, itemsFailed };
}

/** Backwards-compatible name from the scaffold. */
export const processCleanupJobs = processDueCleanupJobs;

export function jobNotFound(): HttpError {
  return notFound("Cleanup job not found");
}
