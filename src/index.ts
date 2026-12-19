// Worker entry point and request dispatch (TECHNICAL.md §3).
// REST handlers and the MCP transport (Phase 3) call the same application
// services. The simple page is at GET / and the admin dashboard at
// GET /dashboard, both built on the management APIs.

import { type Env, buildContext } from "./context";
import { deleteExpiredRedemptions } from "./db/guest-redemptions";
import { clearExpiredAliases } from "./db/share-aliases";
import { handleRequest } from "./http/router";
import { processDueCleanupJobs } from "./storage/cleanup-service";
import { reclaimExpiredUploads } from "./storage/upload-service";
import { archiveAndPruneTelemetry } from "./telemetry/archive-service";
import { flushTelemetry } from "./telemetry/db";

export type { Env };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, { waitUntil: (p) => ctx.waitUntil(p) });
  },

  /** Cron trigger (§10.2, §8.6, §12.4, §17): cleanup work, expired
   *  upload reclaim, redemption and alias retention, and telemetry cold
   *  archive/prune. Every 5 minutes. */
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const appCtx = await buildContext(env);
    ctx.waitUntil(
      (async () => {
        const started = Date.now();
        try {
          await processDueCleanupJobs(appCtx);
          await reclaimExpiredUploads(appCtx);
          await deleteExpiredRedemptions(appCtx.db, appCtx.now().toISOString());
          await clearExpiredAliases(appCtx.db, appCtx.now().toISOString());
          await archiveAndPruneTelemetry(appCtx);
          appCtx.telemetry.record({
            category: "system",
            name: "cron",
            outcome: "ok",
            durationMs: Date.now() - started,
          });
        } catch (error) {
          appCtx.telemetry.record({
            category: "system",
            name: "cron",
            outcome: "error",
            durationMs: Date.now() - started,
            errorCode: error instanceof Error ? error.name : "cron_failed",
          });
          throw error;
        } finally {
          await flushTelemetry(appCtx.rawDb, appCtx.telemetry);
        }
      })(),
    );
  },
};
