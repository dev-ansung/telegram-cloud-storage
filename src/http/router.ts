// REST route registration (TECHNICAL.md §11.1).
// Management endpoints require a scoped bearer token; transfer endpoints
// require a signed capability. Domain handlers live in transfer-routes,
// file-routes, channel-routes, telemetry/routes, and mcp/server; they
// validate, authenticate, and call services. The admin dashboard is
// Worker-served at GET /dashboard, the simple page at GET / (admin-ui.ts).
//
// Routing is a table, not a dispatch chain: each entry declares its
// methods and path pattern (literals or `:param` segments), and the
// matcher picks the first entry whose method and pattern both match.
// A path that matches a pattern but not a method is a 404, never a 405
// — the same behaviour the old if/else chain had.

import { type AppContext, type Env, buildContext } from "../context";
import { handleMcpRequest } from "../mcp/server";
import { type WaitUntil, withHttpTelemetry } from "../telemetry/http";
import {
  telemetryArchiveDownloadRoute,
  telemetryArchivesRoute,
  telemetryEventsRoute,
  telemetrySummaryRoute,
} from "../telemetry/routes";
import { adminFilesRoute, fileMetadataRoute } from "./admin-file-routes";
import { adminPageResponse, guestPageResponse, rootPageResponse } from "./admin-ui";
import {
  createDownloadAliasRoute,
  createGuestAliasRoute,
  resolveDownloadAliasRoute,
  resolveGuestAliasRoute,
  revokeAliasRoute,
} from "./alias-routes";
import {
  createChannelRoute,
  disableChannelRoute,
  getChannelHealthRoute,
  getChannelRoute,
  listChannelsRoute,
  retireCredentialRoute,
  rotateCredentialRoute,
  updateChannelRoute,
} from "./channel-routes";
import { preflightResponse, withCors } from "./cors";
import { errorResponseFor, notFound } from "./errors";
import {
  cancelUploadRoute,
  completeUploadRoute,
  createDownloadUrlRoute,
  createUploadRoute,
  deleteFileRoute,
  fileContentRoute,
  getCleanupJobRoute,
  getFileRoute,
  getStatsRoute,
  getUploadRoute,
  listFilesRoute,
  preflightUploadRoute,
} from "./file-routes";
import {
  createInvitationRoute,
  guestCancelRoute,
  guestCompleteRoute,
  guestStatusRoute,
  redeemInvitationRoute,
} from "./guest-routes";
import { type RouteEntry, jsonResponse } from "./route-helpers";
import { createTokenRoute, listTokensRoute, meRoute, revokeTokenRoute } from "./token-routes";
import { getTransferDownload, putUploadPart } from "./transfer-routes";

export interface RouterDeps {
  telegramFactory?: AppContext["telegramFactory"];
  now?: () => Date;
  waitUntil?: WaitUntil;
}

const ROUTES: RouteEntry[] = [
  {
    methods: ["PUT"],
    pattern: ["transfer", "uploads", ":uploadId", ":part"],
    handler: putUploadPart,
  },
  {
    methods: ["GET", "HEAD"],
    pattern: ["transfer", "downloads", ":fileId"],
    handler: getTransferDownload,
  },
  { methods: ["POST"], pattern: ["api", "uploads"], handler: createUploadRoute },
  // File requests (§12.4): authenticated mint, capability-only guest
  // calls. Capabilities ride in bodies and a header, never the path,
  // so route names and resource IDs stay clean in telemetry.
  { methods: ["POST"], pattern: ["api", "upload-invitations"], handler: createInvitationRoute },
  {
    methods: ["POST"],
    pattern: ["api", "upload-invitations", "alias"],
    handler: createGuestAliasRoute,
  },
  { methods: ["POST"], pattern: ["api", "guest", "redeem"], handler: redeemInvitationRoute },
  { methods: ["GET"], pattern: ["api", "guest", "uploads", ":id"], handler: guestStatusRoute },
  {
    methods: ["POST"],
    pattern: ["api", "guest", "uploads", ":id", "complete"],
    handler: guestCompleteRoute,
  },
  { methods: ["DELETE"], pattern: ["api", "guest", "uploads", ":id"], handler: guestCancelRoute },
  { methods: ["GET"], pattern: ["api", "uploads", ":id"], handler: getUploadRoute },
  {
    methods: ["POST"],
    pattern: ["api", "uploads", ":id", "preflight"],
    handler: preflightUploadRoute,
  },
  {
    methods: ["POST"],
    pattern: ["api", "uploads", ":id", "complete"],
    handler: completeUploadRoute,
  },
  { methods: ["DELETE"], pattern: ["api", "uploads", ":id"], handler: cancelUploadRoute },
  { methods: ["GET"], pattern: ["api", "files"], handler: listFilesRoute },
  { methods: ["GET"], pattern: ["api", "files", ":id"], handler: getFileRoute },
  {
    methods: ["GET", "HEAD"],
    pattern: ["api", "files", ":id", "content"],
    handler: fileContentRoute,
  },
  {
    methods: ["POST"],
    pattern: ["api", "files", ":id", "download-url"],
    handler: createDownloadUrlRoute,
  },
  {
    methods: ["POST"],
    pattern: ["api", "files", ":id", "share-alias"],
    handler: createDownloadAliasRoute,
  },
  { methods: ["POST"], pattern: ["api", "aliases", "revoke"], handler: revokeAliasRoute },
  // Memorable links (§12.5): :alias, never :id, so telemetry records
  // the pattern and no bearer name ever becomes a resource ID.
  { methods: ["GET"], pattern: ["s", ":alias"], handler: resolveDownloadAliasRoute },
  { methods: ["GET"], pattern: ["u", ":alias"], handler: resolveGuestAliasRoute },
  { methods: ["DELETE"], pattern: ["api", "files", ":id"], handler: deleteFileRoute },
  { methods: ["GET"], pattern: ["api", "files", ":id", "metadata"], handler: fileMetadataRoute },
  { methods: ["GET"], pattern: ["api", "admin", "files"], handler: adminFilesRoute },
  { methods: ["GET"], pattern: ["api", "cleanup-jobs", ":id"], handler: getCleanupJobRoute },
  { methods: ["GET"], pattern: ["api", "stats"], handler: getStatsRoute },
  { methods: ["GET"], pattern: ["api", "me"], handler: meRoute },
  { methods: ["GET"], pattern: ["api", "tokens"], handler: listTokensRoute },
  { methods: ["POST"], pattern: ["api", "tokens"], handler: createTokenRoute },
  { methods: ["DELETE"], pattern: ["api", "tokens", ":id"], handler: revokeTokenRoute },
  { methods: ["GET"], pattern: ["api", "telemetry", "events"], handler: telemetryEventsRoute },
  { methods: ["GET"], pattern: ["api", "telemetry", "summary"], handler: telemetrySummaryRoute },
  { methods: ["GET"], pattern: ["api", "telemetry", "archives"], handler: telemetryArchivesRoute },
  {
    methods: ["GET"],
    pattern: ["api", "telemetry", "archives", ":day", "download"],
    handler: telemetryArchiveDownloadRoute,
  },
  { methods: ["GET"], pattern: ["api", "channels"], handler: listChannelsRoute },
  { methods: ["POST"], pattern: ["api", "channels"], handler: createChannelRoute },
  { methods: ["GET"], pattern: ["api", "channels", ":id"], handler: getChannelRoute },
  {
    methods: ["GET"],
    pattern: ["api", "channels", ":id", "health"],
    handler: getChannelHealthRoute,
  },
  { methods: ["PATCH"], pattern: ["api", "channels", ":id"], handler: updateChannelRoute },
  { methods: ["DELETE"], pattern: ["api", "channels", ":id"], handler: disableChannelRoute },
  {
    methods: ["POST"],
    pattern: ["api", "channels", ":id", "credentials"],
    handler: rotateCredentialRoute,
  },
  {
    methods: ["POST"],
    pattern: ["api", "channels", ":id", "credentials", ":credentialId", "retire"],
    handler: retireCredentialRoute,
  },
];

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

async function publicRoute(
  request: Request,
  ctx: AppContext,
  requestId: string,
  parts: string[],
  url: URL,
): Promise<Response | null> {
  const method = request.method;
  if (method === "OPTIONS") {
    ctx.telemetry.routeName = "OPTIONS preflight";
    if (
      parts[0] === "api" ||
      parts[0] === "transfer" ||
      url.pathname === "/healthz" ||
      url.pathname === "/mcp"
    ) {
      return preflightResponse();
    }
    throw notFound();
  }
  if (method === "GET" && url.pathname === "/healthz") {
    ctx.telemetry.routeName = "GET /healthz";
    return jsonResponse({ ok: true });
  }
  if (method === "GET" && url.pathname === "/") {
    ctx.telemetry.routeName = "GET /";
    return rootPageResponse();
  }
  if (method === "GET" && url.pathname === "/dashboard") {
    ctx.telemetry.routeName = "GET /dashboard";
    return adminPageResponse();
  }
  if (method === "GET" && url.pathname === "/request") {
    ctx.telemetry.routeName = "GET /request";
    return guestPageResponse();
  }
  if (method === "GET" && url.pathname === "/admin") {
    ctx.telemetry.routeName = "GET /admin";
    return new Response(null, { status: 302, headers: { Location: "/dashboard" } });
  }
  if (url.pathname === "/mcp") {
    return handleMcpRequest(request, ctx, requestId);
  }
  return null;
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
