// Session creation and chunk acceptance (TECHNICAL.md §8); completion,
// cancellation, and expiry are in upload-finalize.ts.
//
// Upload lifecycle: create -> PUT parts (signed capability) -> status ->
// complete -> file. Retries are idempotent on identical bytes; a
// different payload for the same part conflicts (409). Telegram side
// effects and D1 writes are not one transaction: a Telegram-accepted
// message whose D1 commit fails is recorded as a cleanup item so it can
// be reconciled instead of silently orphaned (§8.3 step 11).

import { canAccess } from "../auth/ownership";
import { mintUploadCapability } from "../auth/signing";
import type { AppContext } from "../context";
import { newId, nowIso } from "../context";
import { sha256Hex } from "../crypto/utils";
import { insertFreshPartIfActive } from "../db/physical-chunks";
import {
  type UploadPartRow,
  type UploadSessionRow,
  deleteIdempotencyKey,
  findChannelById,
  findChannelByName,
  findFileById,
  findIdempotencyKey,
  findUploadPart,
  findUploadSession,
  insertIdempotencyKey,
  listEnabledChannels,
  listFileChunks,
  listUploadCandidates,
  listUploadParts,
  setCandidateState,
  setSessionStatus,
} from "../db/repositories";
import { insertUploadSession } from "../db/upload-create";
import { MAX_CHUNKS_PER_FILE, MAX_LIVE_SESSIONS_PER_OWNER } from "../db/upload-limits";
import {
  HttpError,
  badRequest,
  conflict,
  notFound,
  rateLimited,
  unprocessable,
  upstreamError,
} from "../http/errors";
import { sanitizeFilename } from "../http/errors";
import { selectCandidates } from "../pool/router";
import { assignParts } from "../pool/striping";
import { expectedChunkSize, totalChunks } from "./chunk-math";
import { createCleanupJobForParts } from "./cleanup-service";
import { acquireChunkContent } from "./dedup";
import {
  type PartAssignmentInfo,
  type UploadedPart,
  currentAssignments,
  uploadPartWithFailover,
} from "./part-placement";
import { findIdempotentSessionRow, scopedUploadKey } from "./upload-idempotency";

export interface CreateUploadInput {
  filename: string;
  mime_type?: string;
  size: number;
  /** Destination name or ID; omitted means striped placement. */
  channel?: string;
  /** Opt in to re-placement when a pinned destination fails (default: false, §5.1). */
  allow_failover?: boolean;
  idempotencyKey?: string | null;
}

export interface UploadSessionInfo {
  upload_id: string;
  chunk_size: number;
  total_chunks: number;
  channel: string;
  expires_at: string;
  status: string;
  uploaded_chunks: number[];
  missing_chunks: number[];
  /** Server-computed digest of each accepted part of THIS session,
   *  so a resuming client can prove its file matches what already
   *  landed (§8.5). Session-scoped: no other session's or file's
   *  digests, nothing about global dedup. */
  accepted_parts: Array<{ part_number: number; size_bytes: number; sha256: string }>;
  /** Per-part assigned bot (striping snapshot); schedule one part in
   * flight per bot from this map. */
  part_assignments: PartAssignmentInfo[];
  /** Signed part-upload capability; null unless the session still
   * accepts parts (`created`/`uploading`). */
  capability: string | null;
  /** The published file (same ID as the upload) once `completed` and
   * its file record exists; null otherwise. */
  file_id: string | null;
}

const MIME_RE = /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,126}\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,126}$/;

export function validateCreateInput(
  ctx: AppContext,
  input: CreateUploadInput,
): {
  filename: string;
  mimeType: string;
  size: number;
} {
  const filename = sanitizeFilename(input.filename ?? "");
  if (!input.filename || typeof input.filename !== "string" || input.filename.trim() === "") {
    throw badRequest("filename must be a non-empty string");
  }
  if (input.filename.length > 1024) throw badRequest("filename is too long");
  const mimeType = input.mime_type ?? "application/octet-stream";
  if (typeof mimeType !== "string" || !MIME_RE.test(mimeType)) {
    throw badRequest("mime_type must be a valid media type");
  }
  if (!Number.isSafeInteger(input.size) || input.size <= 0) {
    throw badRequest("size must be a positive safe integer");
  }
  if (input.size > ctx.config.maxFileSize) {
    throw new HttpError(413, "too_large", "File size exceeds MAX_FILE_SIZE");
  }
  return { filename, mimeType, size: input.size };
}

interface CandidateSelection {
  candidates: Array<{ id: string; name: string; priority: number }>;
  preferredChannelId: string | null;
}

/**
 * Resolve the destination candidates. A pinned channel (by id or name)
 * replaces the hash placement; silent failover needs an explicit opt-in.
 */
async function resolveCandidates(
  ctx: AppContext,
  input: CreateUploadInput,
  candidates: Array<{ id: string; name: string; priority: number }>,
): Promise<CandidateSelection> {
  if (!input.channel) return { candidates, preferredChannelId: null };
  const pinned =
    (await findChannelById(ctx.db, input.channel)) ??
    (await findChannelByName(ctx.db, input.channel));
  if (!pinned) throw notFound("Requested channel does not exist");
  if (pinned.enabled !== 1)
    throw unprocessable("Requested channel is disabled", "channel_disabled");
  return {
    candidates: input.allow_failover
      ? [pinned, ...candidates.filter((c) => c.id !== pinned.id)]
      : [{ id: pinned.id, name: pinned.name, priority: pinned.priority }],
    preferredChannelId: pinned.id,
  };
}

/**
 * Idempotency (§8.1 step 6): same key + same fingerprint returns the
 * original session; same key + different fingerprint conflicts. Keys
 * are scoped by owner (upload-idempotency.ts), so two owners may use
 * the same string independently.
 */
async function findIdempotentSession(
  ctx: AppContext,
  input: CreateUploadInput,
  fingerprint: string,
): Promise<UploadSessionInfo | null> {
  if (!input.idempotencyKey) return null;
  const session = await findIdempotentSessionRow(ctx, input.idempotencyKey, fingerprint);
  return session ? sessionInfo(ctx, session) : null;
}

/** Persist a new session, its routing snapshot, and its idempotency
 *  key in one atomic batch (db/upload-create.ts). */
async function persistSession(
  ctx: AppContext,
  session: UploadSessionRow,
  candidates: Array<{ id: string; name: string; priority: number }>,
  assignments: string[],
  input: CreateUploadInput,
  fingerprint: string,
  nowStr: string,
): Promise<void> {
  const assigned = new Set(assignments);
  const created = await insertUploadSession(
    ctx.db,
    session,
    candidates.map((c, i) => ({
      upload_id: session.id,
      ordinal: i,
      storage_channel_id: c.id,
      state: assigned.has(c.id) ? ("active" as const) : ("pending" as const),
      failure_code: null,
      updated_at: nowStr,
    })),
    assignments.map((channelId, part) => ({
      upload_id: session.id,
      part_number: part,
      storage_channel_id: channelId,
      updated_at: nowStr,
    })),
    input.idempotencyKey
      ? {
          key: scopedUploadKey(ctx, input.idempotencyKey),
          operation: "uploads:create",
          request_fingerprint: fingerprint,
          resource_id: session.id,
          created_at: nowStr,
          expires_at: session.expires_at,
        }
      : null,
    nowStr,
  );
  if (!created) {
    throw rateLimited(
      `Too many live upload sessions (limit ${MAX_LIVE_SESSIONS_PER_OWNER} per owner); finish, cancel, or let some expire first`,
    );
  }
}

/**
 * Server-side creation overrides, never client input: guest redemption
 * (§12.4) has already authorized one predetermined session for the
 * invitation's owner, with no actor token. Routes and MCP pass nothing.
 */
export interface CreateUploadInternal {
  uploadId?: string;
  ownerId?: string;
}

export async function createUpload(
  ctx: AppContext,
  input: CreateUploadInput,
  internal: CreateUploadInternal = {},
): Promise<UploadSessionInfo> {
  const { filename, mimeType, size } = validateCreateInput(ctx, input);
  const now = ctx.now();
  const nowStr = nowIso(ctx);
  const chunkSize = ctx.config.chunkSize;
  const total = totalChunks(size, chunkSize);
  if (total > MAX_CHUNKS_PER_FILE) {
    throw new HttpError(
      413,
      "too_large",
      `File would need ${total} chunks (limit ${MAX_CHUNKS_PER_FILE}); raise CHUNK_SIZE`,
    );
  }
  const fingerprint = await sha256Hex(
    JSON.stringify({ filename, mime_type: mimeType, size, channel: input.channel ?? null }),
  );

  const idempotent = await findIdempotentSession(ctx, input, fingerprint);
  if (idempotent) return idempotent;

  // Routing snapshot (§5.1): persisted candidates plus the per-part
  // striping assignment; pool changes affect new sessions only.
  const enabled = await listEnabledChannels(ctx.db);
  if (enabled.length === 0) {
    throw unprocessable("No enabled storage destination is available", "no_destination");
  }
  const uploadId = internal.uploadId ?? newId("upl_");
  const placed = await selectCandidates(
    uploadId,
    enabled.map((c) => ({ id: c.id, name: c.name, priority: c.priority })),
  );
  const { candidates, preferredChannelId } = await resolveCandidates(ctx, input, placed);
  const primary = candidates[0];
  if (primary === undefined) {
    throw unprocessable("No enabled storage destination is available", "no_destination");
  }
  // Striping: unpinned uploads spread chunks across the enabled bots
  // by weighted round-robin. An explicitly pinned destination keeps
  // every chunk (failover, when opted in, only re-places on failure).
  const assignments = preferredChannelId
    ? Array.from({ length: total }, () => primary.id)
    : assignParts(candidates, total);
  const expiresAt = new Date(now.getTime() + ctx.config.uploadTtlSeconds * 1000).toISOString();
  const session: UploadSessionRow = {
    id: uploadId,
    idempotency_key: input.idempotencyKey ?? null,
    request_fingerprint: fingerprint,
    filename,
    mime_type: mimeType,
    expected_size: size,
    chunk_size: chunkSize,
    total_chunks: total,
    preferred_channel_id: preferredChannelId,
    active_channel_id: assignments[0] ?? primary.id,
    routing_version: "stripe-v1",
    status: "created",
    version: 0,
    created_at: nowStr,
    expires_at: expiresAt,
    completed_at: null,
    created_by_token_id: ctx.actor?.tokenId ?? null,
    // No actor and no override is a system upload (telemetry archive):
    // NULL, root-only. A guest session carries the invitation's owner.
    owner_id: internal.ownerId ?? ctx.actor?.ownerId ?? null,
  };
  await persistSession(ctx, session, candidates, assignments, input, fingerprint, nowStr);
  return sessionInfo(ctx, session);
}

export async function getUploadStatus(
  ctx: AppContext,
  uploadId: string,
): Promise<UploadSessionInfo> {
  const session = await findUploadSession(ctx.db, uploadId);
  if (!session || !canAccess(ctx.actor, session.owner_id)) {
    throw notFound("Upload session not found");
  }
  return sessionInfo(ctx, session);
}

async function sessionInfo(ctx: AppContext, session: UploadSessionRow): Promise<UploadSessionInfo> {
  // Completion deletes the staging parts, so a completed session reads
  // its parts from the published chunk map (the actual rows, never an
  // assumed full set) and reports the file only if its record exists.
  // Every other state reports the staging rows as recorded.
  const completed = session.status === "completed";
  const recorded = completed
    ? await listFileChunks(ctx.db, session.id)
    : await listUploadParts(ctx.db, session.id);
  const uploaded = recorded.map((p) => p.part_number).sort((a, b) => a - b);
  const uploadedSet = new Set(uploaded);
  const missing: number[] = [];
  for (let i = 0; i < session.total_chunks; i++) if (!uploadedSet.has(i)) missing.push(i);
  const channel = await findChannelById(ctx.db, session.active_channel_id);
  // Only a session still accepting parts gets a capability: terminal
  // and in-transition (finalizing/cancelling) sessions must not hand
  // out a fresh part-upload credential. And only to a caller that may
  // write parts: the capability IS a write credential, so a read-only
  // status check (uploads:read without uploads:create) must not mint
  // one. No actor is system work (telemetry archive). Every preset
  // that uploads carries uploads:create, so resume is unaffected.
  const mayWriteParts = ctx.actor === null || ctx.actor.scopes.includes("uploads:create");
  const capability =
    mayWriteParts && (session.status === "created" || session.status === "uploading")
      ? await mintUploadCapability(
          session.id,
          session.chunk_size,
          ctx.config.uploadTtlSeconds,
          ctx.signingSecret,
        )
      : null;
  const file = completed ? await findFileById(ctx.db, session.id) : null;
  return {
    upload_id: session.id,
    chunk_size: session.chunk_size,
    total_chunks: session.total_chunks,
    channel: channel?.name ?? session.active_channel_id,
    expires_at: session.expires_at,
    status: session.status,
    uploaded_chunks: uploaded,
    missing_chunks: missing,
    accepted_parts: recorded
      .map((p) => ({ part_number: p.part_number, size_bytes: p.size_bytes, sha256: p.sha256 }))
      .sort((a, b) => a.part_number - b.part_number),
    part_assignments: await currentAssignments(ctx, session),
    capability,
    file_id: file?.id ?? null,
  };
}

export interface AcceptedPart {
  part_number: number;
  size_bytes: number;
  sha256: string;
  status: string;
  /** Bot that actually stored the part. */
  channel_id: string;
  /** Updated assignment map, present only when this PUT re-placed
   * chunks after a bot failure; clients re-schedule from it. */
  part_assignments?: PartAssignmentInfo[];
  /** True when an identical stored chunk was reused (issue #7). */
  deduplicated?: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A completed session's parts live in file_chunks (staging rows were
 * removed at completion); a repeated part with identical bytes is still
 * idempotent, anything else conflicts.
 */
async function handleCompletedSessionPart(
  ctx: AppContext,
  session: UploadSessionRow,
  partNumber: number,
  bytes: Uint8Array,
): Promise<AcceptedPart> {
  const chunks = await listFileChunks(ctx.db, session.id);
  const existing = chunks.find((c) => c.part_number === partNumber);
  if (existing && existing.size_bytes === bytes.length) {
    const digest = await sha256Hex(bytes);
    if (existing.sha256 === digest) {
      return {
        part_number: partNumber,
        size_bytes: existing.size_bytes,
        sha256: existing.sha256,
        status: session.status,
        channel_id: existing.storage_channel_id,
      };
    }
  }
  throw conflict("Upload session is already completed", "session_completed");
}

/** Validate an active session and part; returns the part's SHA-256. */
async function validateActivePart(
  ctx: AppContext,
  session: UploadSessionRow,
  partNumber: number,
  bytes: Uint8Array,
  serverDigest?: string,
): Promise<string> {
  if (session.status !== "created" && session.status !== "uploading") {
    throw conflict(`Upload session is ${session.status}`, "session_state");
  }
  if (new Date(session.expires_at).getTime() <= ctx.now().getTime()) {
    throw conflict("Upload session has expired", "session_expired");
  }
  if (!Number.isSafeInteger(partNumber) || partNumber < 0 || partNumber >= session.total_chunks) {
    throw badRequest("The requested chunk is outside this upload.");
  }
  const expected = expectedChunkSize(partNumber, session.expected_size, session.chunk_size);
  if (bytes.length !== expected) {
    throw badRequest(`Chunk ${partNumber} must be exactly ${expected} bytes, got ${bytes.length}`);
  }
  return serverDigest ?? sha256Hex(bytes);
}

/**
 * Return the already-committed part when it matches, else null to
 * proceed. A committed part with different content conflicts.
 */
async function checkExistingPart(
  ctx: AppContext,
  uploadId: string,
  partNumber: number,
  bytes: Uint8Array,
  digest: string,
  status: string,
): Promise<AcceptedPart | null> {
  const existing = await findUploadPart(ctx.db, uploadId, partNumber);
  if (!existing) return null;
  if (existing.sha256 === digest && existing.size_bytes === bytes.length) {
    return {
      part_number: partNumber,
      size_bytes: existing.size_bytes,
      sha256: existing.sha256,
      status,
      channel_id: existing.storage_channel_id,
    };
  }
  throw conflict("This part was already uploaded with different content.");
}

/**
 * Reserve the part so concurrent duplicate sends cannot both upload to
 * Telegram (§8.3 step 8). Returns the committed part when another
 * request won the race, else null meaning this caller holds the
 * reservation and must proceed with the upload.
 */
async function reservePart(
  ctx: AppContext,
  uploadId: string,
  partNumber: number,
  digest: string,
  status: string,
): Promise<AcceptedPart | null> {
  const reservationKey = `part:${uploadId}:${partNumber}`;
  const prior = await findIdempotencyKey(ctx.db, reservationKey);
  if (prior && new Date(prior.expires_at).getTime() <= ctx.now().getTime()) {
    // A crashed/failed attempt's reservation must not block resume.
    await deleteIdempotencyKey(ctx.db, reservationKey);
  }
  const reserved = await insertIdempotencyKey(ctx.db, {
    key: reservationKey,
    operation: "upload:part",
    request_fingerprint: digest,
    resource_id: uploadId,
    created_at: nowIso(ctx),
    expires_at: new Date(ctx.now().getTime() + 5 * 60_000).toISOString(),
  });
  if (reserved) return null;
  // A conflicting reservation is polled briefly for the committed part
  // before reporting a conflict.
  for (let attempt = 0; attempt < 5; attempt++) {
    await sleep(200);
    const committed = await findUploadPart(ctx.db, uploadId, partNumber);
    if (!committed) continue;
    if (committed.sha256 === digest) {
      return {
        part_number: partNumber,
        size_bytes: committed.size_bytes,
        sha256: committed.sha256,
        status,
        channel_id: committed.storage_channel_id,
      };
    }
    throw conflict("This part was already uploaded with different content.");
  }
  throw conflict("This part is already being uploaded by another request", "part_in_progress");
}

/**
 * Record the accepted part. A D1 failure after Telegram accepted the
 * message records the orphan for reconciliation, then fails so the
 * client retries (§8.3 step 11).
 */
async function recordAcceptedPart(
  ctx: AppContext,
  session: UploadSessionRow,
  partNumber: number,
  bytes: Uint8Array,
  digest: string,
  uploaded: UploadedPart,
): Promise<AcceptedPart> {
  const partRow: UploadPartRow = {
    upload_id: session.id,
    part_number: partNumber,
    storage_channel_id: uploaded.channel.id,
    credential_version_id: uploaded.credential.id,
    telegram_file_id: uploaded.fileId,
    telegram_message_id: uploaded.messageId,
    size_bytes: bytes.length,
    sha256: digest,
    status: "accepted",
    uploaded_at: nowIso(ctx),
  };
  let recorded: boolean;
  try {
    recorded = await insertFreshPartIfActive(ctx.db, newId("phys_"), partRow);
  } catch {
    await createCleanupJobForParts(ctx, null, session.id, [
      {
        storage_channel_id: uploaded.channel.id,
        credential_version_id: uploaded.credential.id,
        telegram_message_id: uploaded.messageId,
      },
    ]);
    throw upstreamError(
      "Upload was accepted by Telegram but could not be recorded; retry the part",
    );
  }
  if (!recorded) {
    // The session stopped accepting writes while Telegram stored this
    // part (cancelled, expired, or claimed by completion). Queue the
    // one message for cleanup; never revive the session (§8.6).
    await createCleanupJobForParts(ctx, null, session.id, [
      {
        storage_channel_id: uploaded.channel.id,
        credential_version_id: uploaded.credential.id,
        telegram_message_id: uploaded.messageId,
      },
    ]);
    const current = await findUploadSession(ctx.db, session.id);
    throw conflict(`Upload session is ${current?.status ?? "closed"}`, "session_state");
  }
  if (session.status === "created") {
    await setSessionStatus(ctx.db, session.id, "uploading", session.version);
  }
  return {
    part_number: partNumber,
    size_bytes: bytes.length,
    sha256: digest,
    status: "uploading",
    channel_id: uploaded.channel.id,
    ...(uploaded.reassigned ? { part_assignments: await currentAssignments(ctx, session) } : {}),
  };
}

/**
 * Accept one chunk (§8.3). The caller (router) has already verified the
 * signed capability. Reads at most one bounded chunk; never buffers the
 * whole file. Idempotent on identical bytes, 409 on different bytes.
 */
export async function acceptPart(
  ctx: AppContext,
  uploadId: string,
  partNumber: number,
  bytes: Uint8Array,
  // Server-computed SHA-256 of these exact bytes, when the caller
  // already hashed them (single-request idempotency, §8.8). Never a
  // client-supplied digest: dedup trusts this value (§6.3).
  serverDigest?: string,
): Promise<AcceptedPart> {
  const session = await findUploadSession(ctx.db, uploadId);
  // Signed parts arrive with no actor (the capability authorizes the
  // one session); an authenticated caller would need owner-or-root.
  if (!session || !canAccess(ctx.actor, session.owner_id)) {
    throw notFound("Upload session not found");
  }
  if (session.status === "completed") {
    return handleCompletedSessionPart(ctx, session, partNumber, bytes);
  }
  const digest = await validateActivePart(ctx, session, partNumber, bytes, serverDigest);
  const existing = await checkExistingPart(
    ctx,
    uploadId,
    partNumber,
    bytes,
    digest,
    session.status,
  );
  if (existing) return existing;
  const raced = await reservePart(ctx, uploadId, partNumber, digest, session.status);
  if (raced) return raced;
  let releaseClaim = async (): Promise<void> => {};
  try {
    // Dedup (§8.7): the digest is ours, computed from the received
    // bytes. A pinned destination always sends fresh, by definition.
    if (!session.preferred_channel_id) {
      const outcome = await acquireChunkContent(ctx, uploadId, partNumber, digest, bytes.length);
      releaseClaim = outcome.release;
      if (outcome.reused) {
        if (session.status === "created") {
          await setSessionStatus(ctx.db, session.id, "uploading", session.version);
        }
        return {
          part_number: partNumber,
          size_bytes: bytes.length,
          sha256: digest,
          status: "uploading",
          channel_id: outcome.reused.storage_channel_id,
          deduplicated: true,
        };
      }
    }
    const uploaded = await uploadPartWithFailover(ctx, session, partNumber, bytes);
    return await recordAcceptedPart(ctx, session, partNumber, bytes, digest, uploaded);
  } catch (error) {
    // Release the reservation so the client can retry/resume this part.
    await deleteIdempotencyKey(ctx.db, `part:${uploadId}:${partNumber}`);
    throw error;
  } finally {
    await releaseClaim();
  }
}

// Completion, cancellation, and expiry live in upload-finalize.ts: they
// share one claim-the-session state machine (§8.5, §8.6).
export {
  type CompletedFile,
  cancelUpload,
  completeUpload,
  reclaimExpiredUploads,
} from "./upload-finalize";

/** Mark a candidate failed for a session (§5.2); used by re-placement. */
export async function markCandidateFailed(
  ctx: AppContext,
  uploadId: string,
  channelId: string,
  failureCode: string,
): Promise<void> {
  await setCandidateState(ctx.db, uploadId, channelId, "failed", failureCode, nowIso(ctx));
}

export function listSessionCandidates(ctx: AppContext, uploadId: string) {
  return listUploadCandidates(ctx.db, uploadId);
}
