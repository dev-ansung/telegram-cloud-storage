// Upload, file, cleanup, and stats routes (TECHNICAL.md §11.1).
// Scoped bearer token required; handlers call storage services only.

import { listCustomAliasesForFile } from "../db/share-aliases";
import { getCleanupJobStatus } from "../storage/cleanup-service";
import { createDownloadUrl, serveDownload } from "../storage/download-service";
import { purgePublicAlias } from "../storage/edge-cache";
import { deleteFile, getFileInfo, getStorageStats, listFiles } from "../storage/file-service";
import { type PreflightPart, preflightUpload } from "../storage/preflight";
import { singleUploadTooLarge, uploadSingleFile } from "../storage/single-upload";
import {
  type UploadSessionInfo,
  cancelUpload,
  completeUpload,
  createUpload,
  getUploadStatus,
  validateCreateInput,
} from "../storage/upload-service";
import { HttpError, badRequest } from "./errors";
import {
  type HandlerArgs,
  absoluteUrl,
  jsonResponse,
  readBoundedBody,
  readJsonBody,
  requireAuth,
  requireScopes,
  routeParam,
} from "./route-helpers";

/** Signed part-upload URL, or null when the session accepts no parts. */
function uploadUrl(request: Request, info: UploadSessionInfo): string | null {
  return info.capability === null
    ? null
    : absoluteUrl(request, `/transfer/uploads/${info.upload_id}?token=${info.capability}`);
}

export async function createUploadRoute({ request, ctx }: HandlerArgs): Promise<Response> {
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
  // An idempotent replay can return a completed/terminal session:
  // upload_url is then null, and status/file_id say what it became.
  return jsonResponse(
    {
      upload_id: info.upload_id,
      upload_url: uploadUrl(request, info),
      status: info.status,
      file_id: info.file_id,
      chunk_size: info.chunk_size,
      total_chunks: info.total_chunks,
      channel: info.channel,
      part_assignments: info.part_assignments,
      expires_at: info.expires_at,
    },
    201,
  );
}

export async function getUploadRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "uploads:read");
  const info = await getUploadStatus(ctx, routeParam(params, "id"));
  return jsonResponse({ ...info, upload_url: uploadUrl(request, info) });
}

/** POST /api/uploads/:id/preflight — source-side dedup (§8.7): the
 *  client offers chunk digests, parts its own storage holds are
 *  adopted, the rest stay missing. Body cap fits 4096 digests. */
export async function preflightUploadRoute({
  request,
  ctx,
  params,
}: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "uploads:create");
  const body = await readJsonBody(request, 1_048_576);
  if (!Array.isArray(body.parts)) throw badRequest("parts must be an array");
  return jsonResponse(
    await preflightUpload(ctx, routeParam(params, "id"), body.parts as PreflightPart[]),
  );
}

export async function completeUploadRoute({
  request,
  ctx,
  params,
}: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "uploads:complete");
  const file = await completeUpload(ctx, routeParam(params, "id"));
  return jsonResponse(file);
}

export async function cancelUploadRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "uploads:cancel");
  const uploadId = routeParam(params, "id");
  await cancelUpload(ctx, uploadId);
  return jsonResponse({ upload_id: uploadId, status: "cancelled" });
}

export async function listFilesRoute({ request, ctx, url }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "files:read");
  const limitParam = url.searchParams.get("limit");
  const limit = limitParam === null ? undefined : Number(limitParam);
  if (limitParam !== null && (!Number.isSafeInteger(limit) || limit === undefined)) {
    throw badRequest("limit must be an integer");
  }
  return jsonResponse(await listFiles(ctx, { cursor: url.searchParams.get("cursor"), limit }));
}

export async function getFileRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "files:read");
  return jsonResponse(await getFileInfo(ctx, routeParam(params, "id")));
}

export async function fileContentRoute({
  request,
  ctx,
  params,
  url,
}: HandlerArgs): Promise<Response> {
  // Content is a download: files:read alone sees metadata, never bytes.
  // Every preset that can download carries files:download, and MCP
  // get_download_url already required it.
  await requireAuth(request, ctx, "files:download");
  // Bearer bytes stay uncacheable (no Cache-Control); If-None-Match
  // revalidation still answers 304 after the access check (§9.2).
  return serveDownload(
    ctx,
    routeParam(params, "id"),
    request.headers.get("Range"),
    request.method,
    false,
    request.headers.get("If-Range"),
    { ifNoneMatch: request.headers.get("If-None-Match"), origin: url.origin },
  );
}

export async function createDownloadUrlRoute({
  request,
  ctx,
  params,
}: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "files:download");
  const { download_url, expires_at } = await createDownloadUrl(ctx, routeParam(params, "id"));
  return jsonResponse({
    download_url: absoluteUrl(request, download_url),
    expires_at,
  });
}

export async function deleteFileRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "files:delete");
  const fileId = routeParam(params, "id");
  // Published names first: after deletion the rows no longer point
  // at the file, and this colo's edge copies should go with it.
  const published = await listCustomAliasesForFile(ctx.db, fileId).catch(() => []);
  const result = await deleteFile(ctx, fileId);
  const origin = new URL(request.url).origin;
  await Promise.all(published.map((alias) => purgePublicAlias(ctx.edgeCache, origin, alias)));
  return jsonResponse(result, 202);
}

export async function getCleanupJobRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "files:read");
  return jsonResponse(await getCleanupJobStatus(ctx, routeParam(params, "id")));
}

export async function getStatsRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "stats:read");
  return jsonResponse(await getStorageStats(ctx));
}

/**
 * POST /api/files?filename= — single-request upload (§8.8). Both
 * upload scopes are enforced before the body is touched; metadata is
 * validated before it is read; the read itself is bounded by the
 * chunk size, declared Content-Length first, actual bytes always.
 * `url.searchParams` decodes the filename exactly once — decoding
 * again would turn a literal `%20` in a name into a space.
 * Content-Type parameters (`; charset=...`) are dropped and the
 * media type lowercased, then the multipart MIME validation applies;
 * omitted means application/octet-stream. The log line holds only
 * the route template (router.ts) and invocation logs are off (§17),
 * so the filename in the query reaches no log this app controls.
 */
export async function singleUploadRoute({ request, ctx, url }: HandlerArgs): Promise<Response> {
  await requireScopes(request, ctx, ["uploads:create", "uploads:complete"]);
  const filename = url.searchParams.get("filename");
  if (filename === null) throw badRequest("filename query parameter is required");
  const mimeType =
    request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() || undefined;
  // Name and type first, at a placeholder size: an invalid request
  // is refused without reading up to a chunk of body.
  validateCreateInput(ctx, { filename, mime_type: mimeType, size: 1 });
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBody(request, ctx.config.chunkSize);
  } catch (error) {
    if (error instanceof HttpError && error.status === 413) {
      throw singleUploadTooLarge(ctx.config.chunkSize);
    }
    throw error;
  }
  const file = await uploadSingleFile(ctx, {
    filename,
    mime_type: mimeType,
    bytes,
    idempotencyKey: request.headers.get("Idempotency-Key"),
  });
  return jsonResponse(file, 201);
}
