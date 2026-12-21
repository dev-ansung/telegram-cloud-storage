// Running one cleanup job's items under a cron budget
// (TECHNICAL.md §10.2, issue #8). Job claiming and finalization live
// in cleanup-service.ts; one item's Telegram work in cleanup-item.ts.

import type { AppContext } from "../context";
import {
  type CleanupJobItemRow,
  type CleanupJobRow,
  listCleanupJobItems,
  updateCleanupJobItem,
} from "../db/repositories";
import { type CleanupClientCache, type ItemOutcome, processCleanupItem } from "./cleanup-item";

const MAX_ITEM_ATTEMPTS = 10;

export function retryDelayMs(attempts: number): number {
  // Bounded exponential backoff with a 5-minute cap (§10.2).
  return Math.min(5_000 * 2 ** attempts, 300_000);
}

interface ItemOutcomeResult {
  deleted: boolean;
  /** Shared chunk kept because something else still references it. */
  retained: boolean;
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
  outcome: ItemOutcome,
  attempts: number,
  nowStr: string,
): Promise<ItemOutcomeResult> {
  if (outcome.status === "deleted") {
    const retained = outcome.errorCode === "still_referenced";
    await updateCleanupJobItem(ctx.db, item.id, {
      status: "deleted",
      attempts,
      last_error_code: outcome.errorCode,
      updated_at: nowStr,
    });
    return { deleted: !retained, retained, failed: false, lastError: null };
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
    return { deleted: false, retained: false, failed: false, lastError: null };
  }
  if (attempts >= MAX_ITEM_ATTEMPTS) {
    await updateCleanupJobItem(ctx.db, item.id, {
      status: "failed",
      attempts,
      last_error_code: outcome.errorCode,
      updated_at: nowStr,
    });
    return { deleted: false, retained: false, failed: true, lastError: outcome.errorCode };
  }
  await updateCleanupJobItem(ctx.db, item.id, {
    status: "retry_wait",
    attempts,
    // Never sooner than Telegram's retry_after, however small the
    // local backoff is: the cron is a retry too.
    available_at: new Date(
      ctx.now().getTime() +
        Math.max(retryDelayMs(attempts), (outcome.retryAfterSeconds ?? 0) * 1000),
    ).toISOString(),
    last_error_code: outcome.errorCode,
    updated_at: nowStr,
  });
  return { deleted: false, retained: false, failed: false, lastError: outcome.errorCode };
}

/** Worst-case D1 queries one item can spend: retirement claim
 *  (one batch), channel and credential reads on a cache miss,
 *  mark-retired, and persisting the outcome. A cached bot's item
 *  is 3; the reservation stays 5 so a miss cannot overshoot. */
export const ITEM_D1_QUERIES = 5;
/** Worst-case finalization: re-list items, update the job, and the
 *  three staging deletes of a completed upload job. */
export const FINALIZE_D1_QUERIES = 5;
/** One deleteMessage with the client's retries: 1 attempt + 3. */
export const ITEM_TELEGRAM_ATTEMPTS = 4;

/** Shared across one cron run so jobs cannot each spend the full budget. */
export interface RunBudget {
  deadline: number;
  /** D1 queries the steps after cleanup must still get (cron tail). */
  tailReserveD1: number;
  clients: CleanupClientCache;
}

export function budgetSpent(ctx: AppContext, budget: RunBudget): boolean {
  return Date.now() >= budget.deadline || !canStartItem(ctx, budget);
}

/** One more item fits, with finalization and the cron tail reserved. */
export function canStartItem(ctx: AppContext, budget: RunBudget, extraD1 = 0): boolean {
  const invocation = ctx.invocationBudget;
  if (!invocation) return true;
  return (
    invocation.canAffordD1(
      extraD1 + ITEM_D1_QUERIES + FINALIZE_D1_QUERIES + budget.tailReserveD1,
    ) && invocation.canAffordExternal(ctx.log.telegramCalls, ITEM_TELEGRAM_ATTEMPTS)
  );
}

function actionable(item: CleanupJobItemRow, nowStr: string): boolean {
  return (item.status === "pending" || item.status === "retry_wait") && item.available_at <= nowStr;
}

export interface JobRunOutcome {
  lastError: string | null;
  stoppedForBudget: boolean;
  hadFailure: boolean;
}

/**
 * Attempts + next due time for a finalized job. A job stopped only
 * by the invocation budget is not a failed attempt: it stays due
 * for the next cron run with its attempt count untouched, or every
 * backlog run would back off (up to the 5-minute cron interval)
 * and halve the drain rate. A real failure keeps the bounded
 * backoff, never sooner than the earliest waiting item when no
 * pending item could run sooner (Telegram's retry_after lives on
 * the item). Waiting on future retry_wait items alone is not a
 * failure either: wake when the first is due, attempts untouched.
 */
export function scheduleFinalizedJob(
  job: CleanupJobRow,
  items: CleanupJobItemRow[],
  jobStatus: CleanupJobRow["status"],
  run: JobRunOutcome,
  nowStr: string,
  nowMs: number,
): { attempts: number; availableAt: string } {
  if (jobStatus !== "retry_wait") return { attempts: job.attempts + 1, availableAt: nowStr };
  const pending = items.some((i) => i.status === "pending");
  const waiting = items
    .filter((i) => i.status === "retry_wait")
    .map((i) => i.available_at)
    .sort();
  if (run.hadFailure) {
    const attempts = job.attempts + 1;
    const backoff = new Date(nowMs + retryDelayMs(attempts)).toISOString();
    const availableAt =
      !pending && waiting[0] !== undefined && waiting[0] > backoff ? waiting[0] : backoff;
    return { attempts, availableAt };
  }
  const availableAt =
    !run.stoppedForBudget && !pending && waiting[0] !== undefined && waiting[0] > nowStr
      ? waiting[0]
      : nowStr;
  return { attempts: job.attempts, availableAt };
}

/** Process one job's actionable items; returns counts and last error. */
export async function processJobItems(
  ctx: AppContext,
  job: CleanupJobRow,
  nowStr: string,
  budget: RunBudget,
): Promise<{
  itemsDeleted: number;
  itemsRetained: number;
  itemsFailed: number;
  lastError: string | null;
  /** Actionable items were left pending only because the run's
   *  budget (invocation queries/subrequests, or the deadline) ran
   *  out — not a failure, so finalization must not back off. */
  stoppedForBudget: boolean;
  /** An item entered retry_wait or failed this run: a real failure,
   *  which keeps the job-level backoff. */
  hadFailure: boolean;
}> {
  const items = await listCleanupJobItems(ctx.db, job.id);
  let itemsDeleted = 0;
  let itemsRetained = 0;
  let itemsFailed = 0;
  let lastError: string | null = null;
  let stoppedForBudget = false;
  let hadFailure = false;
  for (const item of items) {
    if (!actionable(item, nowStr)) continue;
    // Out of budget: leave the rest pending. The job derives to
    // retry_wait and the next cron run picks it up where this stopped.
    if (budgetSpent(ctx, budget)) {
      stoppedForBudget = true;
      break;
    }
    const outcome = await processCleanupItem(ctx, item, budget.clients);
    const result = await persistItemOutcome(ctx, item, outcome, item.attempts + 1, nowStr);
    if (result.deleted) itemsDeleted++;
    if (result.retained) itemsRetained++;
    if (result.failed) itemsFailed++;
    if (result.lastError) {
      lastError = result.lastError;
      hadFailure = true;
    }
  }
  return { itemsDeleted, itemsRetained, itemsFailed, lastError, stoppedForBudget, hadFailure };
}
