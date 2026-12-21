// Single-request upload (TECHNICAL.md §8.8): one raw body, at most
// one chunk, driven through the existing session lifecycle —
// createUpload -> acceptPart(0) -> completeUpload — in one request.
// No parallel engine: placement, dedup, owner limits, atomic
// publication, expiry, and cleanup are the multipart ones by
// construction. The session is real, just never handed out; its
// signed capability is minted internally by sessionInfo and dropped.
//
// Idempotency is where this differs from multipart create. The key is
// claimed BEFORE the session exists, in its own operation namespace
// (`files:single-upload:<owner>:<client key>` in the shared
// idempotency_keys table, so it cannot collide with
// `uploads:create:...`, part reservations, or dedup claims), and the
// claim names a predetermined session ID. That ordering is the
// concurrency fix multipart create does not need as badly: two
// concurrent retries cannot each create a session and race an
// INSERT OR IGNORE for the key — the primary key picks one claim,
// and both callers then drive the one session it names (creating it
// under that ID if the claimant died first; a duplicate-ID batch
// rolls back and the loser re-reads the winner's row). The
// fingerprint binds normalized metadata AND the server-computed
// SHA-256 of the bytes, so the same name, type, and length with
// different bytes is a 409, including after completion — multipart's
// metadata-only fingerprint is untouched.
//
// Key lifetime matches multipart create keys: the row is never
// expired or purged (its expires_at carries the session TTL stamp,
// as that table's convention, and replay does not consult it), so a
// key names one logical upload for good. Terminal handling: a
// completed, still-active file replays as itself; a deleted file is
// 409 file_deleted, never revived; a cancelled, expired, or failed
// session is 409 session_state (session_expired past expires_at,
// before cron reclaims it). All three say: use a new key for a
// new upload. Without a key there is nothing to replay — repeats can
// create distinct logical files, and a failed attempt is cancelled
// best-effort so it leaves no live session behind.

import type { AppContext } from "../context";
import { newId, nowIso } from "../context";
import { sha256Hex } from "../crypto/utils";
import {
  findFileById,
  findIdempotencyKey,
  findUploadPart,
  findUploadSession,
  insertIdempotencyKey,
} from "../db/repositories";
import { badRequest, conflict, tooLarge, unauthorized } from "../http/errors";
import {
  type CompletedFile,
  acceptPart,
  cancelUpload,
  completeUpload,
  createUpload,
  validateCreateInput,
} from "./upload-service";

const OPERATION = "files:single-upload";
/** Same cap MCP puts on idempotency_key; a UUID is 36. */
const MAX_KEY_LENGTH = 256;

export interface SingleUploadInput {
  filename: string;
  mime_type?: string;
  bytes: Uint8Array;
  idempotencyKey?: string | null;
}

/** The 413 both the route's bounded read and this service answer. */
export function singleUploadTooLarge(chunkSize: number): Error {
  return tooLarge(
    `File exceeds the single-request limit of ${chunkSize} bytes (one chunk); use POST /api/uploads for larger or resumable uploads`,
  );
}

function clientKey(raw: string | null | undefined): string | null {
  const key = raw?.trim() ?? "";
  if (key === "") return null;
  if (key.length > MAX_KEY_LENGTH) {
    throw badRequest(`Idempotency-Key must be at most ${MAX_KEY_LENGTH} characters`);
  }
  return key;
}

/**
 * Claim the key, or read the claim another request already made.
 * Returns the one session ID this key will ever name. A fingerprint
 * mismatch conflicts before any session is touched, so changed bytes
 * or metadata can never reach storage under a spent key.
 */
async function claimSessionId(
  ctx: AppContext,
  ownerId: string,
  key: string,
  fingerprint: string,
): Promise<string> {
  const storedKey = `${OPERATION}:${ownerId}:${key}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const sessionId = newId("upl_");
    const claimed = await insertIdempotencyKey(ctx.db, {
      key: storedKey,
      operation: OPERATION,
      request_fingerprint: fingerprint,
      resource_id: sessionId,
      created_at: nowIso(ctx),
      expires_at: new Date(ctx.now().getTime() + ctx.config.uploadTtlSeconds * 1000).toISOString(),
    });
    if (claimed) return sessionId;
    const row = await findIdempotencyKey(ctx.db, storedKey);
    if (!row) continue; // Vanished between insert and read; claim again.
    if (row.operation !== OPERATION || row.request_fingerprint !== fingerprint) {
      throw conflict(
        "Idempotency-Key was already used with a different request",
        "idempotency_conflict",
      );
    }
    return row.resource_id;
  }
  throw conflict("Idempotency-Key is being claimed concurrently; retry", "session_conflict");
}

/** Create the claimed session if nobody has yet. A capped owner
 *  (429) or a missing destination (422) leaves the claim in place,
 *  so the same key resumes cleanly once the block clears. */
async function ensureSession(
  ctx: AppContext,
  sessionId: string,
  filename: string,
  mimeType: string,
  size: number,
): Promise<void> {
  if (await findUploadSession(ctx.db, sessionId)) return;
  try {
    await createUpload(ctx, { filename, mime_type: mimeType, size }, { uploadId: sessionId });
  } catch (error) {
    // A concurrent retry created the predetermined ID first: its
    // batch won, ours rolled back whole. Anything else is real.
    if (await findUploadSession(ctx.db, sessionId)) return;
    throw error;
  }
}

/**
 * Drive one session to publication from wherever a previous attempt
 * left it. A recorded part is never resent to Telegram (the client
 * resent the body to us; its digest is checked against the row and
 * completion proceeds — even past expires_at, as long as cron has
 * not reclaimed the session). `finalizing` belongs to completion,
 * which re-claims it. Concurrent drivers converge on the one file
 * or surface the lifecycle's own retryable 409s (part_in_progress,
 * session_conflict): retry with the same key.
 */
/** A completed session replays only while its file is active:
 *  completeUpload alone would report a deleting file, and a retry
 *  must never revive one. */
async function replayCompleted(ctx: AppContext, sessionId: string): Promise<CompletedFile> {
  const file = await findFileById(ctx.db, sessionId);
  if (!file) {
    throw conflict("Upload session is completed but the file record is missing", "session_state");
  }
  if (file.status !== "active") {
    throw conflict(
      "This Idempotency-Key published a file that has been deleted; use a new key for a new upload",
      "file_deleted",
    );
  }
  return completeUpload(ctx, sessionId);
}

async function driveSession(
  ctx: AppContext,
  sessionId: string,
  bytes: Uint8Array,
  digest: string | undefined,
): Promise<CompletedFile> {
  const session = await findUploadSession(ctx.db, sessionId);
  if (!session) throw conflict("Upload session is missing; retry", "session_conflict");
  if (session.owner_id !== (ctx.actor?.ownerId ?? null)) {
    throw conflict(
      "Idempotency-Key was already used with a different request",
      "idempotency_conflict",
    );
  }
  if (session.status === "completed") return replayCompleted(ctx, sessionId);
  if (!["created", "uploading", "finalizing"].includes(session.status)) {
    throw conflict(
      `Upload session is ${session.status}; use a new Idempotency-Key for a new upload`,
      "session_state",
    );
  }
  if (session.status !== "finalizing") {
    const recorded = await findUploadPart(ctx.db, sessionId, 0);
    if (recorded) {
      // The fingerprint already bound these bytes to this session;
      // this guards the row itself, never trusts it blind.
      if (digest !== undefined && recorded.sha256 !== digest) {
        throw conflict("This part was already uploaded with different content.");
      }
    } else {
      await acceptPart(ctx, sessionId, 0, bytes, digest);
    }
  }
  return completeUpload(ctx, sessionId);
}

/**
 * Upload one file of 1..chunkSize bytes and publish it (§8.8). The
 * route has authenticated both upload scopes and read the body
 * bounded by the chunk size; the checks here repeat the limit so no
 * caller can hand this an unbounded buffer. One SHA-256 pass serves
 * the fingerprint and part acceptance; without a key, acceptPart
 * hashes as it always does.
 */
export async function uploadSingleFile(
  ctx: AppContext,
  input: SingleUploadInput,
): Promise<CompletedFile> {
  if (!ctx.actor) throw unauthorized();
  if (input.bytes.length === 0) throw badRequest("Request body must not be empty");
  if (input.bytes.length > ctx.config.chunkSize) throw singleUploadTooLarge(ctx.config.chunkSize);
  const key = clientKey(input.idempotencyKey);
  const { filename, mimeType, size } = validateCreateInput(ctx, {
    filename: input.filename,
    mime_type: input.mime_type,
    size: input.bytes.length,
  });

  if (key === null) {
    const created = await createUpload(ctx, { filename, mime_type: mimeType, size });
    try {
      return await driveSession(ctx, created.upload_id, input.bytes, undefined);
    } catch (error) {
      // No key, no resume: cancel best-effort (a completed session
      // no-ops, a finalizing one refuses) so a failure leaves no
      // live session or reservation behind, then report the failure.
      await cancelUpload(ctx, created.upload_id).catch(() => {});
      throw error;
    }
  }

  const digest = await sha256Hex(input.bytes);
  const fingerprint = await sha256Hex(
    JSON.stringify({
      operation: OPERATION,
      filename,
      mime_type: mimeType,
      size,
      sha256: digest,
    }),
  );
  const sessionId = await claimSessionId(ctx, ctx.actor.ownerId, key, fingerprint);
  await ensureSession(ctx, sessionId, filename, mimeType, size);
  // A failure from here leaves the session resumable under the key:
  // ambiguous Telegram outcomes keep the multipart handling (§8.3),
  // and the retry re-drives the same session.
  return driveSession(ctx, sessionId, input.bytes, digest);
}
