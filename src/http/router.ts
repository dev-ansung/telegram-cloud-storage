// Request dispatch (TECHNICAL.md §11.1). The tables live in
// route-table.ts, exact-path public handlers in public-routes.ts, and
// domain handlers in transfer-routes, file-routes, channel-routes,
// telemetry/routes, and mcp/server; they validate, authenticate, and
// call services. Management endpoints require a scoped bearer token;
// transfer endpoints require a signed capability.

import { type AppContext, type Env, buildContext } from "../context";
import { type WaitUntil, withHttpTelemetry } from "../telemetry/http";
import { withCors } from "./cors";
import { errorResponseFor, notFound } from "./errors";
import { publicRoute } from "./public-routes";
import { ROUTES } from "./route-table";

export interface RouterDeps {
  telegramFactory?: AppContext["telegramFactory"];
  now?: () => Date;
  waitUntil?: WaitUntil;
}

/**
 * Match a pattern against path segments. Returns captured `:param`
 * values, or null when the lengths differ or a literal mismatches.
 */
function matchPattern(pattern: string[], parts: string[]): Record<string, string> | null {
  if (pattern.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const segment = pattern[i] as string;
    const part = parts[i] as string;
    if (segment.startsWith(":")) {
      params[segment.slice(1)] = part;
    } else if (segment !== part) {
      return null;
    }
  }
  return params;
}

export async function handleRequest(
  request: Request,
  env: Env,
  deps?: RouterDeps,
): Promise<Response> {
  const requestId = crypto.randomUUID();
  let ctx: AppContext;
  try {
    ctx = await buildContext(env, { ...deps, requestId });
  } catch (error) {
    return withCors(errorResponseFor(error, requestId));
  }
  const response = await withHttpTelemetry(
    ctx,
    request,
    requestId,
    () => route(request, ctx, requestId),
    deps?.waitUntil,
  );
  return withCors(response);
}

async function route(request: Request, ctx: AppContext, requestId: string): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter((p) => p.length > 0);
  const method = request.method;

  const publicResponse = await publicRoute(request, ctx, requestId, parts, url);
  if (publicResponse) return publicResponse;
  for (const entry of ROUTES) {
    if (!entry.methods.includes(method)) continue;
    const params = matchPattern(entry.pattern, parts);
    if (!params) continue;
    ctx.telemetry.routeName = `${method} /${entry.pattern.join("/")}`;
    ctx.telemetry.resourceId = params.id ?? params.uploadId ?? params.fileId ?? params.day ?? null;
    return entry.handler({ request, ctx, requestId, url, params });
  }
  throw notFound();
}
