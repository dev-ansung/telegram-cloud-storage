// REST route registration (TECHNICAL.md §11.1).
// Management endpoints require a scoped bearer token; transfer endpoints
// require a signed capability. Handlers contain no storage, routing, or
// credential logic — they validate, authenticate, and call services.
// The admin dashboard is Worker-served at GET / and GET /admin
// (src/http/admin-ui.ts) and built on exactly these endpoints.
//
// Routing is a table, not a dispatch chain: each entry declares its
// methods and path pattern (literals or `:param` segments), and the
// matcher picks the first entry whose method and pattern both match.
// A path that matches a pattern but not a method is a 404, never a 405
// — the same behaviour the old if/else chain had.

import { type AuthContext, authenticate, requireScope } from "../auth/middleware";
import { DOWNLOAD_SCOPE, UPLOAD_SCOPE, verifyCapability } from "../auth/signing";
import { type AppContext, type Env, buildContext } from "../context";
import { retireCredential, rotateCredential } from "../pool/credentials";
import { checkChannelHealth } from "../pool/health";
import {
  createChannel,
  disableChannel,
  getChannel,
  listChannels,
  updateChannel,
} from "../pool/service";
import { getCleanupJobStatus } from "../storage/cleanup-service";
import { createDownloadUrl, serveDownload } from "../storage/download-service";
import { deleteFile, getFileInfo, getStorageStats, listFiles } from "../storage/file-service";
import {
  acceptPart,
  cancelUpload,
  completeUpload,
  createUpload,
  getUploadStatus,
} from "../storage/upload-service";
import { type WaitUntil, withHttpTelemetry } from "../telemetry/http";
import {
  telemetryArchiveDownloadRoute,
  telemetryArchivesRoute,
  telemetryEventsRoute,
  telemetrySummaryRoute,
} from "../telemetry/routes";
import { adminPageResponse } from "./admin-ui";
import { preflightResponse, withCors } from "./cors";
import { HttpError, badRequest, errorResponseFor, notFound, tooLarge } from "./errors";

export interface RouterDeps {
  telegramFactory?: AppContext["telegramFactory"];
  now?: () => Date;
  waitUntil?: WaitUntil;
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

async function readJsonBody(request: Request, maxBytes = 65_536): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > maxBytes) throw tooLarge("Request body is too large");
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw badRequest("Request body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw badRequest("Request body is not valid JSON");
  }
}

/** Validate the Content-Length header against the byte cap, if present. */
function checkContentLength(request: Request, maxBytes: number): void {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength === null) return;
  const length = Number(contentLength);
  if (!Number.isSafeInteger(length) || length < 0) throw badRequest("Invalid Content-Length");
  if (length > maxBytes) throw tooLarge("Chunk exceeds the maximum part size");
}

/** Drain a body reader with a hard byte cap; rejects oversized bodies (413). */
async function drainReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.length;
      if (total > maxBytes) throw tooLarge("Chunk exceeds the maximum part size");
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Read a transfer body with a hard byte cap; rejects oversized bodies (413). */
async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  checkContentLength(request, maxBytes);
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  return drainReader(reader, maxBytes);
}

function absoluteUrl(request: Request, path: string): string {
  return `${new URL(request.url).origin}${path}`;
}

/** Read a required route parameter; a missing one is a 404, not a crash. */
function routeParam(params: Record<string, string>, name: string): string {
  const value = params[name];
  if (value === undefined || value === "") throw notFound();
  return value;
}

/** Authenticate the bearer token and require one scope. */
async function requireAuth(request: Request, ctx: AppContext, scope: string): Promise<AuthContext> {
  const context = await authenticate(request, ctx.db, ctx.now().toISOString());
  ctx.telemetry.actorTokenId = context.tokenId;
  ctx.telemetry.authType = "bearer";
  ctx.telemetry.scope = scope;
  requireScope(context, scope);
  return context;
}

interface HandlerArgs {
  request: Request;
  ctx: AppContext;
  requestId: string;
  url: URL;
  params: Record<string, string>;
}

type Handler = (args: HandlerArgs) => Promise<Response>;

interface RouteEntry {
  methods: string[];
  /** Path segments; literals must match, `:name` captures one segment. */
  pattern: string[];
  handler: Handler;
}

function mcpNotImplemented(requestId: string): Response {
  // MCP transport is Phase 3 (TECHNICAL.md §15).
  return Response.json(
    {
      error: {
        code: "not_implemented",
        message: "MCP endpoint is not implemented yet (Phase 3)",
        request_id: requestId,
      },
    },
    { status: 501 },
  );
}

// --- Signed transfer routes (no bearer token) -------------------------

async function putUploadPart({ request, ctx, params, url }: HandlerArgs): Promise<Response> {
  ctx.telemetry.authType = "signed";
  const uploadId = routeParam(params, "uploadId");
  const partNumber = Number(routeParam(params, "part"));
  if (!Number.isSafeInteger(partNumber) || partNumber < 0) {
    throw badRequest("Invalid part number");
  }
  const token = url.searchParams.get("token") ?? "";
  const capability = await verifyCapability(token, ctx.signingSecret);
  if (
    capability.scope !== UPLOAD_SCOPE ||
    capability.sub !== uploadId ||
    !capability.methods.includes("PUT")
  ) {
    throw new HttpError(
      401,
      "invalid_capability",
      "Capability does not authorize this upload part",
    );
  }
  const maxPart = capability.max_part_size ?? ctx.config.chunkSize;
  const bytes = await readBoundedBody(request, maxPart);
  const accepted = await acceptPart(ctx, uploadId, partNumber, bytes);
  return jsonResponse({
    upload_id: uploadId,
    part_number: accepted.part_number,
    size_bytes: accepted.size_bytes,
    sha256: accepted.sha256,
    status: accepted.status,
    channel_id: accepted.channel_id,
    ...(accepted.part_assignments ? { part_assignments: accepted.part_assignments } : {}),
  });
}

async function getTransferDownload({ request, ctx, params, url }: HandlerArgs): Promise<Response> {
  ctx.telemetry.authType = "signed";
  const fileId = routeParam(params, "fileId");
  const token = url.searchParams.get("token") ?? "";
  const capability = await verifyCapability(token, ctx.signingSecret);
  if (
    capability.scope !== DOWNLOAD_SCOPE ||
    capability.sub !== fileId ||
    !capability.methods.includes(request.method)
  ) {
    throw new HttpError(401, "invalid_capability", "Capability does not authorize this download");
  }
  // `?download=1` forces an attachment disposition; the capability token
  // is the separate `token` param and is verified above, unaffected.
  const forceDownload = url.searchParams.get("download") === "1";
  return serveDownload(ctx, fileId, request.headers.get("Range"), request.method, forceDownload);
}

// --- Management routes (scoped bearer token) ---------------------------

async function createUploadRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "uploads:create");
  const body = await readJsonBody(request);
  const size = body.size;
  if (typeof size !== "number") throw badRequest("size must be a number");
  const info = await createUpload(ctx, {
    filename: body.filename as string,
    mime_type: body.mime_type as string | undefined,
    size,
    channel: body.channel as string | undefined,
    allow_failover: body.allow_failover as boolean | undefined,
    idempotencyKey: request.headers.get("Idempotency-Key"),
  });
  return jsonResponse(
    {
      upload_id: info.upload_id,
      upload_url: absoluteUrl(
        request,
        `/transfer/uploads/${info.upload_id}?token=${info.capability}`,
      ),
      chunk_size: info.chunk_size,
      total_chunks: info.total_chunks,
      channel: info.channel,
      part_assignments: info.part_assignments,
      expires_at: info.expires_at,
    },
    201,
  );
}

async function getUploadRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "uploads:read");
  const info = await getUploadStatus(ctx, routeParam(params, "id"));
  return jsonResponse({
    ...info,
    upload_url: absoluteUrl(
      request,
      `/transfer/uploads/${info.upload_id}?token=${info.capability}`,
    ),
  });
}

async function completeUploadRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "uploads:complete");
  const file = await completeUpload(ctx, routeParam(params, "id"));
  return jsonResponse(file);
}

async function cancelUploadRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "uploads:cancel");
  const uploadId = routeParam(params, "id");
  await cancelUpload(ctx, uploadId);
  return jsonResponse({ upload_id: uploadId, status: "cancelled" });
}

async function listFilesRoute({ request, ctx, url }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "files:read");
  const limitParam = url.searchParams.get("limit");
  const limit = limitParam === null ? undefined : Number(limitParam);
  if (limitParam !== null && (!Number.isSafeInteger(limit) || limit === undefined)) {
    throw badRequest("limit must be an integer");
  }
  return jsonResponse(await listFiles(ctx, { cursor: url.searchParams.get("cursor"), limit }));
}

async function getFileRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "files:read");
  return jsonResponse(await getFileInfo(ctx, routeParam(params, "id")));
}

async function fileContentRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "files:read");
  return serveDownload(ctx, routeParam(params, "id"), request.headers.get("Range"), request.method);
}

async function createDownloadUrlRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "files:download");
  const { download_url, expires_at } = await createDownloadUrl(ctx, routeParam(params, "id"));
  return jsonResponse({
    download_url: absoluteUrl(request, download_url),
    expires_at,
  });
}

async function deleteFileRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "files:delete");
  const result = await deleteFile(ctx, routeParam(params, "id"));
  return jsonResponse(result, 202);
}

async function getCleanupJobRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "files:read");
  return jsonResponse(await getCleanupJobStatus(ctx, routeParam(params, "id")));
}

async function getStatsRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "stats:read");
  return jsonResponse(await getStorageStats(ctx));
}

async function listChannelsRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "channels:read");
  return jsonResponse({ channels: await listChannels(ctx) });
}

async function createChannelRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "channels:write");
  const body = await readJsonBody(request);
  const channel = await createChannel(ctx, {
    name: body.name as string | undefined,
    chat_id: body.chat_id as string,
    bot_token: body.bot_token as string,
    priority: body.priority as number | undefined,
    enabled: body.enabled as boolean | undefined,
  });
  return jsonResponse(channel, 201);
}

async function getChannelRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "channels:read");
  return jsonResponse(await getChannel(ctx, routeParam(params, "id")));
}

async function getChannelHealthRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "channels:read");
  return jsonResponse(await checkChannelHealth(ctx, routeParam(params, "id")));
}

async function updateChannelRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "channels:write");
  const body = await readJsonBody(request);
  return jsonResponse(
    await updateChannel(ctx, routeParam(params, "id"), {
      name: body.name as string | undefined,
      chat_id: body.chat_id as string | undefined,
      priority: body.priority as number | undefined,
      enabled: body.enabled as boolean | undefined,
    }),
  );
}

async function disableChannelRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "channels:delete");
  return jsonResponse(await disableChannel(ctx, routeParam(params, "id")));
}

async function rotateCredentialRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "credentials:write");
  const body = await readJsonBody(request);
  if (typeof body.bot_token !== "string" || !body.bot_token) {
    throw badRequest("bot_token is required");
  }
  const credential = await rotateCredential(ctx, routeParam(params, "id"), body.bot_token);
  return jsonResponse(
    {
      credential_id: credential.id,
      bot_identity_id: credential.bot_identity_id,
      version: credential.version,
      status: credential.status,
      created_at: credential.created_at,
    },
    201,
  );
}

async function retireCredentialRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "credentials:write");
  const credentialId = routeParam(params, "credentialId");
  await retireCredential(ctx, credentialId);
  return jsonResponse({ credential_id: credentialId, status: "retired" });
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
  { methods: ["GET"], pattern: ["api", "uploads", ":id"], handler: getUploadRoute },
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
  { methods: ["DELETE"], pattern: ["api", "files", ":id"], handler: deleteFileRoute },
  { methods: ["GET"], pattern: ["api", "cleanup-jobs", ":id"], handler: getCleanupJobRoute },
  { methods: ["GET"], pattern: ["api", "stats"], handler: getStatsRoute },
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

function publicRoute(
  request: Request,
  ctx: AppContext,
  requestId: string,
  parts: string[],
  url: URL,
): Response | null {
  const method = request.method;
  if (method === "OPTIONS") {
    ctx.telemetry.routeName = `OPTIONS /${parts[0] ?? ""}`;
    if (parts[0] === "api" || parts[0] === "transfer" || url.pathname === "/healthz") {
      return preflightResponse();
    }
    throw notFound();
  }
  if (method === "GET" && url.pathname === "/healthz") {
    ctx.telemetry.routeName = "GET /healthz";
    return jsonResponse({ ok: true });
  }
  if (method === "GET" && (url.pathname === "/" || url.pathname === "/admin")) {
    ctx.telemetry.routeName = `GET ${url.pathname}`;
    return adminPageResponse();
  }
  if (parts[0] === "mcp") {
    ctx.telemetry.routeName = `${method} /mcp`;
    return mcpNotImplemented(requestId);
  }
  return null;
}

async function route(request: Request, ctx: AppContext, requestId: string): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter((p) => p.length > 0);
  const method = request.method;

  const publicResponse = publicRoute(request, ctx, requestId, parts, url);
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
