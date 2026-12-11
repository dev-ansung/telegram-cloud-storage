// Worker entry point and request dispatch (TECHNICAL.md §3).
// REST handlers and the MCP transport (Phase 3) call the same application
// services. No UI is served from the Worker in Phase 1: the admin
// dashboard lives in the Muse Space and is built on the management APIs.

import { type Env, buildContext } from "./context";
import { handleRequest } from "./http/router";
import { processDueCleanupJobs } from "./storage/cleanup-service";
import { reclaimExpiredUploads } from "./storage/upload-service";

export type { Env };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },

  /** Cron trigger (§10.2, §8.6): dispatch/retire cleanup work and reclaim
   *  expired upload sessions. Runs every 5 minutes (wrangler.jsonc). */
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const appCtx = await buildContext(env);
    ctx.waitUntil(
      (async () => {
        await processDueCleanupJobs(appCtx);
        await reclaimExpiredUploads(appCtx);
      })(),
    );
  },
};
