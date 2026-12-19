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
import { processCleanupItem } from "./cleanup-item";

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
  outcome: { status: CleanupJobItemRow["status"]; errorCode: string | null },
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
    available_at: new Date(ctx.now().getTime() + retryDelayMs(attempts)).toISOString(),
    last_error_code: outcome.errorCode,
    updated_at: nowStr,
  });
  return { deleted: false, retained: false, failed: false, lastError: outcome.errorCode };
}

/** Shared across one cron run so jobs cannot each spend the full budget. */
export interface RunBudget {
  itemsLeft: number;
  deadline: number;
}

export function budgetSpent(budget: RunBudget): boolean {
  return budget.itemsLeft <= 0 || Date.now() >= budget.deadline;
}

function actionable(item: CleanupJobItemRow, nowStr: string): boolean {
  return (item.status === "pending" || item.status === "retry_wait") && item.available_at <= nowStr;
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
}> {
  const items = await listCleanupJobItems(ctx.db, job.id);
  let itemsDeleted = 0;
  let itemsRetained = 0;
  let itemsFailed = 0;
  let lastError: string | null = null;
  for (const item of items) {
    if (!actionable(item, nowStr)) continue;
    // Out of budget: leave the rest pending. The job derives to
    // retry_wait and the next cron run picks it up where this stopped.
    if (budgetSpent(budget)) break;
    budget.itemsLeft -= 1;
    const outcome = await processCleanupItem(ctx, item);
    const result = await persistItemOutcome(ctx, item, outcome, item.attempts + 1, nowStr);
    if (result.deleted) itemsDeleted++;
    if (result.retained) itemsRetained++;
    if (result.failed) itemsFailed++;
    if (result.lastError) lastError = result.lastError;
  }
  return { itemsDeleted, itemsRetained, itemsFailed, lastError };
}
