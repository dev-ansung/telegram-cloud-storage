// Signed transfer routes (TECHNICAL.md §11.1): no bearer token; the
// signed capability authorizes exactly one upload part or download.

import { DOWNLOAD_SCOPE, UPLOAD_SCOPE, verifyCapability } from "../auth/signing";
import { serveDownload } from "../storage/download-service";
import { acceptPart } from "../storage/upload-service";
import { HttpError, badRequest } from "./errors";
import { type HandlerArgs, jsonResponse, readBoundedBody, routeParam } from "./route-helpers";

export async function putUploadPart({ request, ctx, params, url }: HandlerArgs): Promise<Response> {
  ctx.log.authType = "signed";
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
    ...(accepted.deduplicated ? { deduplicated: true } : {}),
    ...(accepted.part_assignments ? { part_assignments: accepted.part_assignments } : {}),
  });
}

export async function getTransferDownload({
  request,
  ctx,
  params,
  url,
}: HandlerArgs): Promise<Response> {
  ctx.log.authType = "signed";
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
  // Private browser caching bounded by the capability itself (§9.2):
  // max-age is what is left of this link, never a fresh TTL.
  const cacheMaxAgeSeconds = Math.max(
    0,
    Math.floor((capability.exp * 1000 - ctx.now().getTime()) / 1000),
  );
  return serveDownload(
    ctx,
    fileId,
    request.headers.get("Range"),
    request.method,
    forceDownload,
    request.headers.get("If-Range"),
    { ifNoneMatch: request.headers.get("If-None-Match"), cacheMaxAgeSeconds, origin: url.origin },
  );
}
