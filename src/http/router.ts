// REST route registration (TECHNICAL.md §11.1).
// Management endpoints require a scoped bearer token; transfer endpoints
// require a signed capability. Handlers contain no storage, routing, or
// credential logic — they validate, authenticate, and call services.
// The admin dashboard (Muse Space) is built on exactly these endpoints;
// no UI code lives in the Worker in Phase 1.

import { type AuthContext, authenticate, requireScope } from "../auth/middleware";
import { DOWNLOAD_SCOPE, UPLOAD_SCOPE, verifyCapability } from "../auth/signing";
import { type AppContext, type Env, buildContext } from "../context";
import { retireCredential, rotateCredential } from "../pool/credentials";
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
import { HttpError, badRequest, errorResponseFor, notFound, tooLarge } from "./errors";

export interface RouterDeps {
  telegramFactory?: AppContext["telegramFactory"];
  now?: () => Date;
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

/** Read a transfer body with a hard byte cap; rejects oversized bodies (413). */
async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null) {
    const length = Number(contentLength);
    if (!Number.isSafeInteger(length) || length < 0) throw badRequest("Invalid Content-Length");
    if (length > maxBytes) throw tooLarge("Chunk exceeds the maximum part size");
  }
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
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

function absoluteUrl(request: Request, path: string): string {
  return `${new URL(request.url).origin}${path}`;
}

/**
 * Read a required path segment. The route shape was already matched
 * (length checks above), so a missing segment is a 404, not a crash:
 * with noUncheckedIndexedAccess the index type is string | undefined.
 */
function pathParam(parts: string[], index: number): string {
  const value = parts[index];
  if (value === undefined || value === "") throw notFound();
  return value;
}

export async function handleRequest(
  request: Request,
  env: Env,
  deps?: RouterDeps,
): Promise<Response> {
  const requestId = crypto.randomUUID();
  try {
    const ctx = await buildContext(env, deps);
    return await route(request, ctx, requestId);
  } catch (error) {
    return errorResponseFor(error, requestId);
  }
}

async function route(request: Request, ctx: AppContext, requestId: string): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter((p) => p.length > 0);
  const method = request.method;

  if (method === "GET" && url.pathname === "/healthz") {
    return jsonResponse({ ok: true });
  }
  if (parts[0] === "mcp") {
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
  if (parts[0] === "transfer" && parts[1] === "uploads" && parts.length === 4 && method === "PUT") {
    const uploadId = pathParam(parts, 2);
    const partNumber = Number(parts[3]);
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
    });
  }

  if (
    parts[0] === "transfer" &&
    parts[1] === "downloads" &&
    parts.length === 3 &&
    (method === "GET" || method === "HEAD")
  ) {
    const fileId = pathParam(parts, 2);
    const token = url.searchParams.get("token") ?? "";
    const capability = await verifyCapability(token, ctx.signingSecret);
    if (
      capability.scope !== DOWNLOAD_SCOPE ||
      capability.sub !== fileId ||
      !capability.methods.includes(method)
    ) {
      throw new HttpError(401, "invalid_capability", "Capability does not authorize this download");
    }
    return serveDownload(ctx, fileId, request.headers.get("Range"), method);
  }

  // --- Management routes (scoped bearer token) ---------------------------
  if (parts[0] !== "api") throw notFound();

  const auth = async (scope: string): Promise<AuthContext> => {
    const context = await authenticate(request, ctx.db, ctx.now().toISOString());
    requireScope(context, scope);
    return context;
  };

  // Uploads
  if (parts[1] === "uploads" && parts.length === 2 && method === "POST") {
    await auth("uploads:create");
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
        expires_at: info.expires_at,
      },
      201,
    );
  }
  if (parts[1] === "uploads" && parts.length === 3 && method === "GET") {
    await auth("uploads:read");
    const info = await getUploadStatus(ctx, pathParam(parts, 2));
    return jsonResponse({
      ...info,
      upload_url: absoluteUrl(
        request,
        `/transfer/uploads/${info.upload_id}?token=${info.capability}`,
      ),
    });
  }
  if (
    parts[1] === "uploads" &&
    parts.length === 4 &&
    parts[3] === "complete" &&
    method === "POST"
  ) {
    await auth("uploads:complete");
    const file = await completeUpload(ctx, pathParam(parts, 2));
    return jsonResponse(file);
  }
  if (parts[1] === "uploads" && parts.length === 3 && method === "DELETE") {
    await auth("uploads:cancel");
    const uploadId = pathParam(parts, 2);
    await cancelUpload(ctx, uploadId);
    return jsonResponse({ upload_id: uploadId, status: "cancelled" });
  }

  // Files
  if (parts[1] === "files" && parts.length === 2 && method === "GET") {
    await auth("files:read");
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam === null ? undefined : Number(limitParam);
    if (limitParam !== null && (!Number.isSafeInteger(limit) || limit === undefined)) {
      throw badRequest("limit must be an integer");
    }
    return jsonResponse(await listFiles(ctx, { cursor: url.searchParams.get("cursor"), limit }));
  }
  if (parts[1] === "files" && parts.length === 3 && method === "GET") {
    await auth("files:read");
    return jsonResponse(await getFileInfo(ctx, pathParam(parts, 2)));
  }
  if (
    parts[1] === "files" &&
    parts.length === 4 &&
    parts[3] === "content" &&
    (method === "GET" || method === "HEAD")
  ) {
    await auth("files:read");
    return serveDownload(ctx, pathParam(parts, 2), request.headers.get("Range"), method);
  }
  if (
    parts[1] === "files" &&
    parts.length === 4 &&
    parts[3] === "download-url" &&
    method === "POST"
  ) {
    await auth("files:download");
    const { download_url, expires_at } = await createDownloadUrl(ctx, pathParam(parts, 2));
    return jsonResponse({
      download_url: absoluteUrl(request, download_url),
      expires_at,
    });
  }
  if (parts[1] === "files" && parts.length === 3 && method === "DELETE") {
    await auth("files:delete");
    const result = await deleteFile(ctx, pathParam(parts, 2));
    return jsonResponse(result, 202);
  }

  // Cleanup jobs
  if (parts[1] === "cleanup-jobs" && parts.length === 3 && method === "GET") {
    await auth("files:read");
    return jsonResponse(await getCleanupJobStatus(ctx, pathParam(parts, 2)));
  }

  // Stats
  if (parts[1] === "stats" && parts.length === 2 && method === "GET") {
    await auth("stats:read");
    return jsonResponse(await getStorageStats(ctx));
  }

  // Channels
  if (parts[1] === "channels" && parts.length === 2 && method === "GET") {
    await auth("channels:read");
    return jsonResponse({ channels: await listChannels(ctx) });
  }
  if (parts[1] === "channels" && parts.length === 2 && method === "POST") {
    await auth("channels:write");
    const body = await readJsonBody(request);
    const channel = await createChannel(ctx, {
      name: body.name as string,
      chat_id: body.chat_id as string,
      bot_token: body.bot_token as string,
      priority: body.priority as number | undefined,
      enabled: body.enabled as boolean | undefined,
    });
    return jsonResponse(channel, 201);
  }
  if (parts[1] === "channels" && parts.length === 3 && method === "GET") {
    await auth("channels:read");
    return jsonResponse(await getChannel(ctx, pathParam(parts, 2)));
  }
  if (parts[1] === "channels" && parts.length === 3 && method === "PATCH") {
    await auth("channels:write");
    const body = await readJsonBody(request);
    return jsonResponse(
      await updateChannel(ctx, pathParam(parts, 2), {
        priority: body.priority as number | undefined,
        enabled: body.enabled as boolean | undefined,
      }),
    );
  }
  if (parts[1] === "channels" && parts.length === 3 && method === "DELETE") {
    await auth("channels:delete");
    return jsonResponse(await disableChannel(ctx, pathParam(parts, 2)));
  }
  if (
    parts[1] === "channels" &&
    parts.length === 4 &&
    parts[3] === "credentials" &&
    method === "POST"
  ) {
    await auth("credentials:write");
    const body = await readJsonBody(request);
    if (typeof body.bot_token !== "string" || !body.bot_token) {
      throw badRequest("bot_token is required");
    }
    const credential = await rotateCredential(ctx, pathParam(parts, 2), body.bot_token);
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
  if (
    parts[1] === "channels" &&
    parts.length === 6 &&
    parts[3] === "credentials" &&
    parts[5] === "retire" &&
    method === "POST"
  ) {
    await auth("credentials:write");
    const credentialId = pathParam(parts, 4);
    await retireCredential(ctx, credentialId);
    return jsonResponse({ credential_id: credentialId, status: "retired" });
  }

  throw notFound();
}
