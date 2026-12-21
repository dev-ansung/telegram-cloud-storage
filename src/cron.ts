// The 5-minute cron run (§10.2, §8.6, §12.4, §17): cleanup work,
// expired upload reclaim, redemption and alias retention, and telemetry
// cold archive/prune.
//
// Telemetry is work-or-error only. 288 runs a day, nearly all no-ops,
// and a row each — plus the per-query rows the run used to make — was
// a standing tax on D1's free-tier write budget for the information
// "nothing happened". A run that did something writes one row naming
// what, a failed run one error row, a no-op nothing. There is no
// heartbeat: the daily telemetry archive (yesterday always gets a
// manifest, empty or not) means a live cron still leaves about a row
// a day, and a dead one shows up as a missing archive, not a missing
// pulse nobody alerts on (§17.3).

import type { AppContext } from "./context";
import { deleteExpiredRedemptions } from "./db/guest-redemptions";
import { clearExpiredAliases } from "./db/share-aliases";
import { processDueCleanupJobs } from "./storage/cleanup-service";
import { reclaimExpiredUploads } from "./storage/upload-service";
import { archiveAndPruneTelemetry } from "./telemetry/archive-service";
import { flushTelemetry } from "./telemetry/db";
import type { TelemetryDetail } from "./telemetry/events";

/** One cron run. Throws what its steps throw, after recording the
 *  error row; the flush is best-effort either way. */
export async function runCron(ctx: AppContext): Promise<void> {
  const started = Date.now();
  // Filled in as steps complete, so an error row still names the work
  // that landed before the failure. Zero counts are left out.
  const work: TelemetryDetail = {};
  const count = (key: string, n: number) => {
    if (n > 0) work[key] = n;
  };
  try {
    const cleanup = await processDueCleanupJobs(ctx);
    count("cleanup_jobs", cleanup.jobsProcessed);
    count("cleanup_deleted", cleanup.itemsDeleted);
    count("cleanup_retained", cleanup.itemsRetained);
    count("cleanup_failed", cleanup.itemsFailed);
    count("expired_uploads", await reclaimExpiredUploads(ctx));
    count("expired_redemptions", await deleteExpiredRedemptions(ctx.db, ctx.now().toISOString()));
    count("expired_aliases", await clearExpiredAliases(ctx.db, ctx.now().toISOString()));
    const archive = await archiveAndPruneTelemetry(ctx);
    if (archive.archivedDay) work.archived_day = archive.archivedDay;
    count("pruned_telemetry_rows", archive.prunedRows);
    if (Object.keys(work).length > 0) {
      ctx.telemetry.finish({
        category: "system",
        name: "cron",
        outcome: "ok",
        durationMs: Date.now() - started,
        detail: work,
      });
    }
  } catch (error) {
    ctx.telemetry.finish({
      category: "system",
      name: "cron",
      outcome: "error",
      durationMs: Date.now() - started,
      errorCode: error instanceof Error ? error.name : "cron_failed",
      detail: work,
    });
    throw error;
  } finally {
    await flushTelemetry(ctx.rawDb, ctx.telemetry);
  }
}
