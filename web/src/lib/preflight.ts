// Source-side deduplication in the browser (TECHNICAL.md §8.7): hash
// the file's chunks locally, one at a time, and let the server adopt
// the parts this owner's storage already holds. Signed-in pages only
// — a guest must not learn what the owner stores, so the guest page
// never preflights. Pinned uploads skip it too, like server dedup.
//
// Hashing reads the whole file before any byte is sent. Web Crypto
// SHA-256 is fast, but a 10 GiB file still takes a while on a slow
// disk, so progress is reported per chunk and the caller can cancel.
// Any failure falls back to uploading everything: preflight is an
// optimization, never a gate.

import { api } from "./api";
import { sha256Hex } from "./resume-verify";

export interface PreflightPlan {
  /** Parts still to send. */
  parts: number[];
  adopted: number;
}

export async function preflightParts(
  token: string,
  file: File,
  session: { upload_id: string; chunk_size: number; total_chunks: number },
  signal: AbortSignal,
  onHashing: (percent: number) => void,
): Promise<PreflightPlan> {
  const all = Array.from({ length: session.total_chunks }, (_, i) => i);
  if (!crypto?.subtle) return { parts: all, adopted: 0 };
  const claims: Array<{ part_number: number; sha256: string }> = [];
  for (const part of all) {
    if (signal.aborted) throw new Error("Upload cancelled.");
    const start = part * session.chunk_size;
    const slice = file.slice(start, Math.min(start + session.chunk_size, file.size));
    claims.push({ part_number: part, sha256: await sha256Hex(await slice.arrayBuffer()) });
    onHashing(Math.round(((part + 1) / session.total_chunks) * 100));
  }
  const result = await api<{ adopted_chunks: number[]; missing_chunks: number[] }>(
    token,
    `/api/uploads/${encodeURIComponent(session.upload_id)}/preflight`,
    { method: "POST", body: { parts: claims }, signal },
  );
  return { parts: result.missing_chunks, adopted: result.adopted_chunks.length };
}

/** Hook-facing wrapper: progress and phase notes, fallback to sending
 *  everything, null only when the user cancelled. */
export async function planParts(
  token: string,
  file: File,
  session: { upload_id: string; chunk_size: number; total_chunks: number },
  signal: AbortSignal,
  update: (progress: number | null, note: string | null) => void,
): Promise<number[] | null> {
  try {
    const plan = await preflightParts(token, file, session, signal, (percent) =>
      update(percent, "Checking what's already stored…"),
    );
    update(
      null,
      plan.adopted
        ? `${plan.adopted} of ${session.total_chunks} parts already stored — sending the rest`
        : null,
    );
    return plan.parts;
  } catch {
    if (signal.aborted) return null;
    update(null, null);
    return Array.from({ length: session.total_chunks }, (_, i) => i);
  }
}
