// Docs handlers (TECHNICAL.md §11.4): public, static, unauthenticated.
// One flag turns them all off (ENABLE_API_DOCS); off is a plain 404,
// the same as a route that never existed. No-store everywhere, like
// the pages: rendering is memoized and cheap, and a deploy or a flag
// flip takes effect immediately instead of after a cache lifetime.
// These routes write no telemetry rows (telemetry/http.ts) — a stranger
// reading static docs must not be able to write D1 rows at will.

import type { AppContext } from "../../context";
import { notFound } from "../errors";
import type { HandlerArgs } from "../route-helpers";
import { docsHtml } from "./html";
import { LLMS_TXT } from "./llms";
import { docsMarkdown } from "./markdown";
import { openApiDocument } from "./openapi";

/** RFC 8631 discovery, while the docs are on: root, health, and the
 *  docs themselves point machines at the spec and people at /docs. */
export function docsLinkHeaders(ctx: AppContext): Record<string, string> {
  if (!ctx.config.apiDocsEnabled) return {};
  return {
    Link:
      '</openapi.json>; rel="service-desc"; type="application/json", ' +
      '</docs>; rel="service-doc"; type="text/html"',
  };
}

function docsResponse(
  ctx: AppContext,
  body: string,
  contentType: string,
  extra: Record<string, string> = {},
): Response {
  if (!ctx.config.apiDocsEnabled) throw notFound();
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...docsLinkHeaders(ctx),
      ...extra,
    },
  });
}

export async function openApiRoute({ ctx }: HandlerArgs): Promise<Response> {
  if (!ctx.config.apiDocsEnabled) throw notFound();
  return docsResponse(ctx, JSON.stringify(openApiDocument(), null, 2), "application/json");
}

export async function llmsRoute({ ctx }: HandlerArgs): Promise<Response> {
  return docsResponse(ctx, LLMS_TXT, "text/plain; charset=utf-8");
}

export async function docsRoute({ ctx }: HandlerArgs): Promise<Response> {
  if (!ctx.config.apiDocsEnabled) throw notFound();
  return docsResponse(ctx, docsHtml(), "text/html; charset=utf-8", {
    // One inline style block, nothing else loads: no script exists to allow.
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; " +
      "form-action 'none'; frame-ancestors 'none'",
  });
}

export async function docsMarkdownRoute({ ctx }: HandlerArgs): Promise<Response> {
  if (!ctx.config.apiDocsEnabled) throw notFound();
  return docsResponse(ctx, docsMarkdown(), "text/markdown; charset=utf-8");
}

export async function swaggerRoute({ ctx }: HandlerArgs): Promise<Response> {
  if (!ctx.config.apiDocsEnabled) throw notFound();
  return new Response(null, {
    status: 302,
    headers: { Location: "/docs", "Cache-Control": "no-store", ...docsLinkHeaders(ctx) },
  });
}
