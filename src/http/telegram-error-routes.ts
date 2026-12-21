// Recent Telegram failures (TECHNICAL.md §11, §17). Root-only: bot
// and channel health is operator data, not a scoped client's.
// GET /api/stats stays stats:read — it is bare aggregates. When the
// table does not exist yet (migration pending) this returns an empty
// list with available: false, never a 500.

import { listTelegramErrors } from "../observability";
import { badRequest } from "./errors";
import { type HandlerArgs, jsonResponse, requireRoot } from "./route-helpers";

export async function telegramErrorsRoute({ request, ctx, url }: HandlerArgs): Promise<Response> {
  await requireRoot(request, ctx);
  const raw = url.searchParams.get("limit");
  const limit = raw === null ? 50 : Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw badRequest("limit must be an integer between 1 and 200");
  }
  return jsonResponse(await listTelegramErrors(ctx.db, limit));
}
