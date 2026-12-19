// File-request routes (TECHNICAL.md §12.4): an authenticated mint, then
// guest calls authorized by capability alone. The invitation travels in
// a URL fragment and a POST body, the guest credential in a header —
// neither in a path or query string, so neither lands in server logs,
// telemetry route names, or browser history as a request URL.

import { authorizeGuestSession, mintInvitation, redeemInvitation } from "../storage/guest-upload";
import {
  type UploadSessionInfo,
  cancelUpload,
  completeUpload,
  getUploadStatus,
} from "../storage/upload-service";
import { badRequest } from "./errors";
import {
  type HandlerArgs,
  absoluteUrl,
  authRequest,
  jsonResponse,
  readJsonBody,
  routeParam,
} from "./route-helpers";

/**
 * What a guest may see of its session: progress, placement IDs the part
 * scheduler needs, and the signed part URL. No bot names, no owner.
 */
function guestView(request: Request, info: UploadSessionInfo) {
  return {
    upload_id: info.upload_id,
    upload_url:
      info.capability === null
        ? null
        : absoluteUrl(request, `/transfer/uploads/${info.upload_id}?token=${info.capability}`),
    status: info.status,
    file_id: info.file_id,
    chunk_size: info.chunk_size,
    total_chunks: info.total_chunks,
    uploaded_chunks: info.uploaded_chunks,
    missing_chunks: info.missing_chunks,
    accepted_parts: info.accepted_parts,
    part_assignments: info.part_assignments.map((a) => ({
      part_number: a.part_number,
      channel_id: a.channel_id,
    })),
    expires_at: info.expires_at,
  };
}

/** POST /api/upload-invitations — one link, one file, the caller's owner. */
export async function createInvitationRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  const auth = await authRequest(request, ctx);
  ctx.telemetry.scope = "uploads:create";
  const minted = await mintInvitation(ctx, auth);
  return jsonResponse(
    {
      // Fragment, not query: fragments are never sent to the server, so
      // the capability stays out of request logs until the guest page
      // POSTs it in a body.
      request_url: absoluteUrl(request, `/request#${minted.capability}`),
      expires_at: minted.expires_at,
      max_size_bytes: minted.max_size_bytes,
    },
    201,
  );
}

/** POST /api/guest/redeem — claim the invitation, get the session. */
export async function redeemInvitationRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  ctx.telemetry.authType = "signed";
  ctx.telemetry.scope = "upload:invite";
  const body = await readJsonBody(request);
  if (typeof body.invitation !== "string" || typeof body.guest_secret !== "string") {
    throw badRequest("invitation and guest_secret are required");
  }
  if (typeof body.size !== "number") throw badRequest("size must be a number");
  const { info, guestCapability } = await redeemInvitation(ctx, {
    invitation: body.invitation,
    guestSecret: body.guest_secret,
    filename: body.filename as string,
    mime_type: body.mime_type as string | undefined,
    size: body.size,
  });
  ctx.telemetry.resourceId = info.upload_id;
  return jsonResponse({ ...guestView(request, info), guest_capability: guestCapability }, 201);
}

async function guestSession({ request, ctx, params }: HandlerArgs): Promise<string> {
  ctx.telemetry.authType = "signed";
  ctx.telemetry.scope = "upload:guest";
  const uploadId = routeParam(params, "id");
  await authorizeGuestSession(
    ctx,
    request.headers.get("X-Guest-Capability") ?? "",
    uploadId,
    request.method,
  );
  return uploadId;
}

export async function guestStatusRoute(args: HandlerArgs): Promise<Response> {
  const uploadId = await guestSession(args);
  return jsonResponse(guestView(args.request, await getUploadStatus(args.ctx, uploadId)));
}

export async function guestCompleteRoute(args: HandlerArgs): Promise<Response> {
  const uploadId = await guestSession(args);
  const file = await completeUpload(args.ctx, uploadId);
  // The guest learns the upload landed, not the file's address in the
  // owner's storage.
  return jsonResponse({
    upload_id: uploadId,
    status: "completed",
    filename: file.filename,
    size_bytes: file.size_bytes,
  });
}

export async function guestCancelRoute(args: HandlerArgs): Promise<Response> {
  const uploadId = await guestSession(args);
  await cancelUpload(args.ctx, uploadId);
  return jsonResponse({ upload_id: uploadId, status: "cancelled" });
}
