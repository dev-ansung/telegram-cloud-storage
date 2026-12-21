// Exact-path public dispatch (TECHNICAL.md §11.1): CORS preflight,
// then PUBLIC_ROUTES from route-table.ts, handlers keyed by name so
// the table stays importable by the docs it describes. Adding a table
// entry without a handler is a type error; adding one without docs
// metadata fails the docs builder.

import type { AppContext } from "../context";
import { handleMcpRequest } from "../mcp/server";
import { adminPageResponse, guestPageResponse, rootPageResponse } from "./admin-ui";
import { preflightResponse } from "./cors";
import {
  docsLinkHeaders,
  docsMarkdownRoute,
  docsRoute,
  llmsRoute,
  openApiRoute,
  swaggerRoute,
} from "./docs/routes";
import { notFound } from "./errors";
import type { Handler, HandlerArgs } from "./route-helpers";
import { CORS_PREFLIGHT, PUBLIC_ROUTES, type PublicRouteName } from "./route-table";

function withHeaders(response: Response, extra: Record<string, string>): Response {
  if (!Object.keys(extra).length) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(response.body, { status: response.status, headers });
}

const HANDLERS: Record<PublicRouteName, Handler> = {
  healthz: async ({ ctx }: HandlerArgs) =>
    Response.json({ ok: true }, { headers: docsLinkHeaders(ctx) }),
  // The homepage's machine-readable pointer to the API: Link headers,
  // so discovery needs no page change and no token.
  root: async ({ ctx }: HandlerArgs) => withHeaders(rootPageResponse(), docsLinkHeaders(ctx)),
  dashboard: async () => adminPageResponse(),
  request: async () => guestPageResponse(),
  admin: async () => new Response(null, { status: 302, headers: { Location: "/dashboard" } }),
  openapi: openApiRoute,
  llms: llmsRoute,
  docs: docsRoute,
  docsMarkdown: docsMarkdownRoute,
  swagger: swaggerRoute,
  mcp: async ({ request, ctx, requestId }: HandlerArgs) =>
    handleMcpRequest(request, ctx, requestId),
};

export async function publicRoute(
  request: Request,
  ctx: AppContext,
  requestId: string,
  parts: string[],
  url: URL,
): Promise<Response | null> {
  const method = request.method;
  if (method === "OPTIONS") {
    ctx.telemetry.routeName = "OPTIONS preflight";
    const prefix = parts[0] ?? "";
    if (
      (CORS_PREFLIGHT.prefixes as readonly string[]).includes(prefix) ||
      (CORS_PREFLIGHT.paths as readonly string[]).includes(url.pathname)
    ) {
      return preflightResponse();
    }
    throw notFound();
  }
  for (const entry of PUBLIC_ROUTES) {
    if (entry.path !== url.pathname) continue;
    if (!(entry.methods as readonly string[]).includes(method) && entry.methods[0] !== "*") {
      continue;
    }
    // MCP re-attributes itself (tool name, scope); everyone else keeps
    // the pattern, never a raw path or query.
    ctx.telemetry.routeName = `${method} ${entry.path}`;
    return HANDLERS[entry.name]({ request, ctx, requestId, url, params: {} });
  }
  return null;
}
