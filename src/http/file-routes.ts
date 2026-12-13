// Upload, file, cleanup, and stats routes (TECHNICAL.md §11.1).
// Scoped bearer token required; handlers call storage services only.

import { getCleanupJobStatus } from "../storage/cleanup-service";
import { createDownloadUrl, serveDownload } from "../storage/download-service";
import { deleteFile, getFileInfo, getStorageStats, listFiles } from "../storage/file-service";
import {
  cancelUpload,
  completeUpload,
  createUpload,
  getUploadStatus,
} from "../storage/upload-service";
import { badRequest } from "./errors";
import {
  type HandlerArgs,
  absoluteUrl,
  jsonResponse,
  readJsonBody,
  requireAuth,
  routeParam,
} from "./route-helpers";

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

export async function getUploadRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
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

export async function fileContentRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "files:read");
  return serveDownload(ctx, routeParam(params, "id"), request.headers.get("Range"), request.method);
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
  const result = await deleteFile(ctx, routeParam(params, "id"));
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
