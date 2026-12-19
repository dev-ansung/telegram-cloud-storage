// Source-side deduplication preflight (issue #7 Phase 2, §8.7).
//
// The client hashes its chunks locally and offers the digests for one
// open session; parts the caller's OWN storage already holds are
// adopted without transmitting bytes, the rest upload normally.
// Session-scoped adoption rather than a hash-lookup endpoint, on
// purpose: there is no global existence oracle to query, no window
// between "exists" and "adopt" for deletion to race, and the chunk
// size and part sizes are the session's own, never client claims.
// Cross-owner reuse stays where it was safe — server-side, from
// bytes the uploader actually sent (§8.7 Phase 1).

import type { AppContext } from "../context";
import { nowIso } from "../context";
import { adoptOwnParts } from "../db/physical-chunks";
import { findUploadSession, listUploadParts, setSessionStatus } from "../db/repositories";
import { MAX_CHUNKS_PER_FILE } from "../db/upload-limits";
import { badRequest, conflict, notFound } from "../http/errors";
import { expectedChunkSize } from "./chunk-math";

export interface PreflightPart {
  part_number: number;
  sha256: string;
}

export interface PreflightResult {
  upload_id: string;
  /** Parts satisfied from the owner's stored chunks, no bytes sent. */
  adopted_chunks: number[];
  /** Parts still to upload (the whole session, not just this call). */
  missing_chunks: number[];
}

export async function preflightUpload(
  ctx: AppContext,
  uploadId: string,
  parts: PreflightPart[],
): Promise<PreflightResult> {
  const session = await findUploadSession(ctx.db, uploadId);
  // Own owner only, root included: preflight answers existence
  // questions, so it answers them about the caller's files alone.
  // Root keeps every other door; this one is uniform.
  if (!session || !ctx.actor || session.owner_id !== ctx.actor.ownerId) {
    throw notFound("Upload session not found");
  }
  if (session.status !== "created" && session.status !== "uploading") {
    throw conflict(`Upload session is ${session.status}`, "session_state");
  }
  if (new Date(session.expires_at).getTime() <= ctx.now().getTime()) {
    throw conflict("Upload session has expired", "session_expired");
  }
  if (!Array.isArray(parts) || parts.length > MAX_CHUNKS_PER_FILE) {
    throw badRequest(`parts must be an array of at most ${MAX_CHUNKS_PER_FILE} claims`);
  }
  const seen = new Set<number>();
  for (const part of parts) {
    if (
      !Number.isSafeInteger(part?.part_number) ||
      part.part_number < 0 ||
      part.part_number >= session.total_chunks ||
      seen.has(part.part_number) ||
      typeof part.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(part.sha256)
    ) {
      throw badRequest("each part needs a unique in-range part_number and a SHA-256 hex digest");
    }
    seen.add(part.part_number);
  }

  const existing = new Map(
    (await listUploadParts(ctx.db, uploadId)).map((p) => [p.part_number, p]),
  );
  for (const part of parts) {
    const landed = existing.get(part.part_number);
    if (landed && landed.sha256 !== part.sha256) {
      throw conflict("This part was already uploaded with different content.");
    }
  }
  // Pinned uploads send fresh, like server-side dedup (§5.1): the
  // caller chose a bot, and an adopted chunk may live on another.
  const claims = session.preferred_channel_id
    ? []
    : parts
        .filter((p) => !existing.has(p.part_number))
        .map((p) => ({
          partNumber: p.part_number,
          sha256: p.sha256,
          sizeBytes: expectedChunkSize(p.part_number, session.expected_size, session.chunk_size),
        }));
  const flags = await adoptOwnParts(ctx.db, uploadId, ctx.actor.ownerId, claims, nowIso(ctx));
  const adopted = claims.filter((_, i) => flags[i]).map((c) => c.partNumber);
  if (adopted.length > 0 && session.status === "created") {
    await setSessionStatus(ctx.db, uploadId, "uploading", session.version);
  }
  const landed = new Set([...existing.keys(), ...adopted]);
  // A concurrent PUT may have landed a claimed part the adoption
  // ignored; read the truth back rather than reporting it missing.
  if (claims.some((c) => !landed.has(c.partNumber))) {
    for (const p of await listUploadParts(ctx.db, uploadId)) landed.add(p.part_number);
  }
  return {
    upload_id: uploadId,
    adopted_chunks: adopted.sort((a, b) => a - b),
    missing_chunks: Array.from({ length: session.total_chunks }, (_, i) => i).filter(
      (i) => !landed.has(i),
    ),
  };
}
