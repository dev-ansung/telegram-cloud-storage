// End-to-end smoke test through the real transfer API.
//
// Contract (src/http/file-routes.ts, transfer-routes.ts):
//   POST /api/uploads { filename, mime_type, size, channel,
//        allow_failover } + Idempotency-Key header
//        → 201 { upload_id, upload_url, status, file_id, chunk_size,
//                total_chunks, … }  (upload_url null on a terminal replay)
//   PUT  /transfer/uploads/:uploadId/:part?token=<capability>
//        raw bytes, NO bearer token — the capability is the credential
//   POST /api/uploads/:id/complete → { file_id, … } (file id = upload id)
//   GET  /api/files/:id/content    → bytes (files:download)
//   DELETE /api/files/:id          → 202 { cleanup_job_id, status: "deleting" }
//
// The payload is random but not secret, so it and the idempotency key
// are kept in state: a resumed run replays the same upload instead of
// orphaning a new one. The signed URL is used only on the deployment's
// own origin and never logged. Deletion is logical plus asynchronous
// physical cleanup — the success copy says exactly that.

import { createHash } from "node:crypto";
import { ApiError } from "./api.mjs";
import { SetupError, redact } from "./redact.mjs";

const PAYLOAD_BYTES = 8192;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function testRecord(ctx) {
  if (!ctx.state.smoke?.payloadBase64) {
    ctx.state.smoke = {
      idempotencyKey: `tcs-setup-smoke-${ctx.random(12).toString("hex")}`,
      filename: `tcs-setup-test-${ctx.random(6).toString("hex")}.bin`,
      payloadBase64: ctx.random(PAYLOAD_BYTES).toString("base64"),
    };
    await ctx.save();
  }
  return ctx.state.smoke;
}

/** Capability from the signed URL, only if it stays on our origin. */
export function capabilityFrom(ctx, uploadUrl, origin) {
  let url;
  try {
    url = new URL(uploadUrl);
  } catch {
    throw new SetupError("The Worker returned an unparseable upload URL.");
  }
  if (url.origin !== origin || url.protocol !== "https:") {
    throw new SetupError(
      "The Worker returned a signed upload URL on a different origin. " +
        "Refusing to send data or credentials there.",
    );
  }
  const capability = url.searchParams.get("token");
  if (!capability) throw new SetupError("The upload session returned no transfer capability.");
  ctx.secrets.add(capability);
  ctx.secrets.add(uploadUrl);
  return capability;
}

async function putPart(ctx, api, uploadId, part, bytes, capability) {
  const path = `/transfer/uploads/${uploadId}/${part}`;
  let response;
  try {
    response = await ctx.fetch(`${api.origin}${path}?token=${encodeURIComponent(capability)}`, {
      method: "PUT",
      redirect: "error",
      headers: { "content-type": "application/octet-stream" },
      body: bytes,
    });
  } catch (error) {
    throw new SetupError(`PUT ${path} failed: ${redact(error.message, ctx.secrets)}`);
  }
  if (!response.ok) {
    const parsed = await response.json().catch(() => null);
    const detail = redact(parsed?.error?.message ?? "", ctx.secrets);
    throw new ApiError(`PUT ${path} returned HTTP ${response.status}: ${detail}`, response.status);
  }
  return response.json().catch(() => ({}));
}

/**
 * Upload, download, compare, delete — only ever the wizard's own test
 * file. On failure the test IDs stay in state for resume/cleanup and
 * no success banner is printed by the caller.
 */
export async function smokeTest(ctx, api, channel) {
  if (ctx.state.smoke?.passed && ctx.state.smoke.channelId === channel.id) {
    ctx.ui.log("Test transfer already passed for this channel; skipping.");
    return ctx.state.smoke;
  }
  const test = await testRecord(ctx);
  const payload = Buffer.from(test.payloadBase64, "base64");
  ctx.ui.log("Verifying a real upload and download through Telegram…");

  const created = await api.request("POST", "/api/uploads", {
    body: {
      filename: test.filename,
      mime_type: "application/octet-stream",
      size: payload.length,
      channel: channel.id,
      allow_failover: false,
    },
    headers: { "idempotency-key": test.idempotencyKey },
  });
  test.uploadId = created.upload_id;
  test.channelId = channel.id;
  await ctx.save();

  let fileId = created.file_id ?? null;
  if (created.status !== "completed") {
    if (!created.upload_url) {
      throw new SetupError(
        `Test upload ${created.upload_id} is ${created.status} and accepts no parts. Delete .setup/state.json's smoke entry to start a fresh test.`,
      );
    }
    const capability = capabilityFrom(ctx, created.upload_url, api.origin);
    const chunkSize = created.chunk_size || payload.length;
    for (let part = 0; part < created.total_chunks; part++) {
      const bytes = payload.subarray(part * chunkSize, (part + 1) * chunkSize);
      const accepted = await putPart(ctx, api, created.upload_id, part, bytes, capability);
      if (accepted.sha256 && accepted.sha256 !== sha256(bytes)) {
        throw new SetupError(`Part ${part} hash mismatch between wizard and Worker.`);
      }
    }
    const completed = await api.request("POST", `/api/uploads/${created.upload_id}/complete`);
    fileId = completed.file_id ?? created.upload_id;
  }
  test.fileId = fileId;
  await ctx.save();

  const download = await api.request("GET", `/api/files/${fileId}/content`, { raw: true });
  const received = Buffer.from(await download.arrayBuffer());
  if (sha256(received) !== sha256(payload)) {
    throw new SetupError(
      `Downloaded test file does not match what was uploaded (file ${fileId} kept for inspection). Storage is NOT verified.`,
    );
  }

  try {
    const deleted = await api.request("DELETE", `/api/files/${fileId}`);
    test.cleanupJobId = deleted.cleanup_job_id;
  } catch (error) {
    // 409 = already deleting/deleted, e.g. a resumed run after the delete.
    if (!(error instanceof ApiError && error.status === 409)) throw error;
  }
  test.passed = true;
  ctx.state.phase = "complete";
  await ctx.save();
  return test;
}
