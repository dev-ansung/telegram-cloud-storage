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
import { errorCodeOf, flushTelegramErrors, pruneTelegramErrors } from "./observability";
import { processDueCleanupJobs } from "./storage/cleanup-service";
import { reclaimExpiredUploads } from "./storage/upload-service";

/** One cron run. Throws what its steps throw, after logging the
 *  error; Telegram error rows flush best-effort either way. */
export async function runCron(ctx: AppContext): Promise<void> {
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
        ...work,
      }),
    );
  try {
    const cleanup = await processDueCleanupJobs(ctx);
    count("cleanup_jobs", cleanup.jobsProcessed);
    count("cleanup_deleted", cleanup.itemsDeleted);
    count("cleanup_retained", cleanup.itemsRetained);
    count("cleanup_failed", cleanup.itemsFailed);
    count("expired_uploads", await reclaimExpiredUploads(ctx));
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
