// Worker entry point and request dispatch (TECHNICAL.md §3).
// REST handlers and the MCP transport (Phase 3) call the same application
// services. The simple page is at GET / and the admin dashboard at
// GET /dashboard, both built on the management APIs.

import { type Env, buildContext } from "./context";
import { runCron } from "./cron";
import { handleRequest } from "./http/router";

export type { Env };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, { waitUntil: (p) => ctx.waitUntil(p) });
  },

  /** Cron trigger, every 5 minutes; the run itself is cron.ts. */
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    let appCtx: Awaited<ReturnType<typeof buildContext>>;
    try {
      appCtx = await buildContext(env);
    } catch {
      // Config failures name variables, never values, but the
      // platform exception still gets a generic message (§17).
      throw new Error("worker configuration invalid");
    }
    ctx.waitUntil(runCron(appCtx));
  },
};
