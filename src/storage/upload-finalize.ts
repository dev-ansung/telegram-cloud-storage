// Upload completion, cancellation, and expiry (TECHNICAL.md §8.5, §8.6).
//
// All three race for the same session, so the state machine has one rule:
// exactly one caller claims a session, via a status+version
// compare-and-swap, and only the winner's side effects happen — in the
// same atomic D1 batch as the transition (src/db/upload-transitions.ts).
// `finalizing` is re-claimable by completion alone: cancellation and
// expiry cannot steal it, which is what makes retrying a crashed or
// stranded completion safe without leases.

import { canAccess } from "../auth/ownership";
import type { AppContext } from "../context";
import { newId, nowIso } from "../context";
import { deletePartAssignments } from "../db/assignments";
import {
  type UploadPartRow,
  type UploadSessionRow,
  deleteUploadCandidates,
  deleteUploadParts,
  findFileById,
  findUploadSession,
  listExpiredUploadSessions,
  listUploadParts,
} from "../db/repositories";
import { claimSession, publishUpload, terminateUploadWithCleanup } from "../db/upload-transitions";
import { type HttpError, conflict, notFound } from "../http/errors";
import { expectedChunkSize } from "./chunk-math";

export interface CompletedFile {
  file_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  chunk_count: number;
  status: string;
  created_at: string;
}

/**
 * The file record of a completed session (file id equals upload id).
 * Also removes any staging rows a pre-atomic completion left behind;
 * the session is terminal, so this is safe to repeat.
 */
async function completedFile(ctx: AppContext, uploadId: string): Promise<CompletedFile> {
  const file = await findFileById(ctx.db, uploadId);
  if (!file)
    throw conflict("Upload session is completed but the file record is missing", "session_state");
  await deleteUploadParts(ctx.db, uploadId);
  await deleteUploadCandidates(ctx.db, uploadId);
  await deletePartAssignments(ctx.db, uploadId);
  return {
    file_id: file.id,
    filename: file.filename,
    mime_type: file.mime_type,
    size_bytes: file.size_bytes,
    chunk_count: file.chunk_count,
    status: file.status,
    created_at: file.created_at,
  };
}

interface ValidationFailure {
  /** State the claimed session returns to: retryable or terminal. */
  restore: "uploading" | "failed";
  error: HttpError;
}

/** All parts present exactly once, each its expected size, total exact. */
function validateParts(
  session: UploadSessionRow,
  parts: UploadPartRow[],
): ValidationFailure | null {
  const byPart = new Map(parts.map((p) => [p.part_number, p]));
  if (parts.length !== session.total_chunks) {
    return {
      restore: "uploading",
      error: conflict(
        "Upload is incomplete: not all parts have been uploaded",
        "incomplete_upload",
      ),
    };
  }
  let total = 0;
  for (let i = 0; i < session.total_chunks; i++) {
    const part = byPart.get(i);
    if (!part) {
      return {
        restore: "uploading",
        error: conflict(`Upload is incomplete: part ${i} is missing`, "incomplete_upload"),
      };
    }
    if (part.size_bytes !== expectedChunkSize(i, session.expected_size, session.chunk_size)) {
      return {
        restore: "failed",
        error: conflict(`Part ${i} has an unexpected size`, "invalid_part"),
      };
    }
    total += part.size_bytes;
  }
  if (total !== session.expected_size) {
    return {
      restore: "failed",
      error: conflict("Uploaded parts do not add up to the declared file size", "invalid_size"),
    };
  }
  return null;
}

/**
 * Complete an upload (§8.5). Idempotent: repeating it returns the same
 * file. A session stranded in `finalizing` — crashed mid-completion, or
 * left with a partial file by the old non-atomic code — is re-claimed
 * and reconciled by the atomic publish batch.
 */
export async function completeUpload(ctx: AppContext, uploadId: string): Promise<CompletedFile> {
  const session = await findUploadSession(ctx.db, uploadId);
  if (!session || !canAccess(ctx.actor, session.owner_id)) {
    throw notFound("Upload session not found");
  }
  if (session.status === "completed") return completedFile(ctx, uploadId);
  if (!["created", "uploading", "finalizing"].includes(session.status)) {
    throw conflict(`Upload session is ${session.status}`, "session_state");
  }
  const claimed = await claimSession(
    ctx.db,
    uploadId,
    "finalizing",
    ["created", "uploading", "finalizing"],
    session.version,
  );
  if (!claimed)
    throw conflict("Upload session changed concurrently; retry completion", "session_conflict");
  const claimedVersion = session.version + 1;

  const failure = validateParts(session, await listUploadParts(ctx.db, uploadId));
  if (failure) {
    // Hand the claim back (or fail the session) before reporting; if a
    // concurrent completion already re-claimed it, that caller decides.
    await claimSession(ctx.db, uploadId, failure.restore, ["finalizing"], claimedVersion);
    throw failure.error;
  }

  const now = nowIso(ctx);
  if (!(await publishUpload(ctx.db, session, claimedVersion, now))) {
    // Another completion re-claimed the session while we validated. It
    // publishes identical data, so return its file if it already landed.
    const current = await findUploadSession(ctx.db, uploadId);
    if (current?.status === "completed") return completedFile(ctx, uploadId);
    throw conflict("Upload session changed concurrently; retry completion", "session_conflict");
  }
  return {
    file_id: uploadId,
    filename: session.filename,
    mime_type: session.mime_type,
    size_bytes: session.expected_size,
    chunk_count: session.total_chunks,
    status: "active",
    created_at: now,
  };
}

/**
 * Cancel an upload (§8.6): no further part writes; cleanup for accepted
 * parts, queued atomically with the transition. Only a session that
 * still accepts writes can be cancelled — `finalizing` belongs to
 * completion and conflicts, so cleanup can never delete a published
 * file's messages. `cancelling` is accepted only to finish a session
 * the old non-atomic cancellation stranded; new cancellations never
 * pass through it. Already cancelled/completed is a no-op, as before.
 */
export async function cancelUpload(ctx: AppContext, uploadId: string): Promise<void> {
  // A lost claim can just be a version bump from a part landing; reload
  // and retry a few times before giving up.
  for (let attempt = 0; attempt < 3; attempt++) {
    const session = await findUploadSession(ctx.db, uploadId);
    if (!session || !canAccess(ctx.actor, session.owner_id)) {
      throw notFound("Upload session not found");
    }
    if (session.status === "cancelled" || session.status === "completed") return;
    if (!["created", "uploading", "cancelling"].includes(session.status)) {
      throw conflict(`Upload session is ${session.status}`, "session_state");
    }
    const won = await terminateUploadWithCleanup(
      ctx.db,
      session,
      "cancelled",
      ["created", "uploading", "cancelling"],
      newId("job_"),
      nowIso(ctx),
    );
    if (won) return;
  }
  throw conflict("Upload session changed concurrently; retry cancellation", "session_conflict");
}

/**
 * Reclaim expired sessions (§8.6): mark expired and create cleanup work,
 * atomically, only for sessions still accepting writes at the version
 * read. A session completion claimed in the meantime is left alone.
 * Returns how many sessions were actually reclaimed.
 */
export async function reclaimExpiredUploads(ctx: AppContext, tailReserveD1 = 0): Promise<number> {
  const expired = await listExpiredUploadSessions(ctx.db, nowIso(ctx));
  let reclaimed = 0;
  for (const session of expired) {
    // One batch() per session, and the list holds up to 100: stop
    // while the invocation budget still covers the cron tail. The
    // rest stay expired and listed again next run.
    if (ctx.invocationBudget && !ctx.invocationBudget.canAffordD1(1 + tailReserveD1)) break;
    const won = await terminateUploadWithCleanup(
      ctx.db,
      session,
      "expired",
      ["created", "uploading"],
      newId("job_"),
      nowIso(ctx),
    );
    if (won) reclaimed++;
  }
  return reclaimed;
}
