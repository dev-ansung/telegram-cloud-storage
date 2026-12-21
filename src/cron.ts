// The 5-minute cron run (§10.2, §8.6, §12.4, §17): cleanup work,
// expired upload reclaim, redemption and alias retention, and the
// Telegram error table's retention prune.
//
// Observability is one structured console line per run (Workers
// Logs, §17) plus durable rows for Telegram failures that exhausted
// their retries. Cloudflare records the trigger itself, so a dead
// cron shows up there, not as a missing pulse in D1.

import type { AppContext } from "./context";
import { deleteExpiredRedemptions } from "./db/guest-redemptions";
import { clearExpiredAliases } from "./db/share-aliases";
import { ensureInvocationBudget } from "./invocation-budget";
import { errorCodeOf, flushTelegramErrors, pruneTelegramErrors } from "./observability";
import { processDueCleanupJobs } from "./storage/cleanup-service";
import { reclaimExpiredUploads } from "./storage/upload-service";

/** One cron run. Throws what its steps throw, after logging the
 *  error; Telegram error rows flush best-effort either way. */
/** D1 queries after cleanup that must always fit: the expired-session
 *  list, redemption and alias retention, the error prune, and the
 *  Telegram-error flush — one query each. Reclaiming sessions beyond
 *  the list spends only what cleanup left over. */
const TAIL_D1_QUERIES = 5;

export async function runCron(rawCtx: AppContext): Promise<void> {
  // The whole run shares one counted per-invocation budget, so no
  // step can discover Cloudflare's limit by hitting it.
  const ctx = ensureInvocationBudget(rawCtx);
  const started = Date.now();
  // Filled in as steps complete, so an error line still names the
  // work that landed before the failure. Zero counts are left out.
  const work: Record<string, number> = {};
  const count = (key: string, n: number) => {
    if (n > 0) work[key] = n;
  };
  const log = (outcome: "ok" | "error", errorCode: string | null) =>
    console.log(
      JSON.stringify({
        event: "cron",
        request_id: ctx.log.requestId,
        outcome,
        duration_ms: Date.now() - started,
        error_code: errorCode,
        telegram_calls: ctx.log.telegramCalls,
        telegram_failures: ctx.log.telegramFailures,
        d1_queries: ctx.invocationBudget.d1Used,
        ...work,
      }),
    );
  try {
    const cleanup = await processDueCleanupJobs(ctx, TAIL_D1_QUERIES);
    count("cleanup_jobs", cleanup.jobsProcessed);
    count("cleanup_deleted", cleanup.itemsDeleted);
    count("cleanup_retained", cleanup.itemsRetained);
    count("cleanup_failed", cleanup.itemsFailed);
    count("expired_uploads", await reclaimExpiredUploads(ctx, TAIL_D1_QUERIES - 1));
    count("expired_redemptions", await deleteExpiredRedemptions(ctx.db, ctx.now().toISOString()));
    count("expired_aliases", await clearExpiredAliases(ctx.db, ctx.now().toISOString()));
    count("pruned_telegram_errors", await pruneTelegramErrors(ctx));
    log("ok", null);
  } catch (error) {
    log("error", errorCodeOf(error));
    // Generic rethrow: Cloudflare records the exception, and a raw
    // D1 or upstream message must not ride into that record. The
    // stable code is in the log line above.
    throw new Error("cron run failed");
  } finally {
    await flushTelegramErrors(ctx);
  }
}
