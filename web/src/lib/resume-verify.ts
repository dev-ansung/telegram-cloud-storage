// Resume integrity (TECHNICAL.md §8.5): a session remembers parts by
// number, and file metadata (name, type, size, mtime) cannot prove
// the file picked after an interruption is the file that started the
// upload. Before sending any missing part, the bundled pages hash the
// selected file's already-accepted parts and compare them with the
// server-computed digests for that session alone. A mismatch stops
// the resume instead of publishing a mix of two files.
//
// The guarantee is exactly that: accepted parts match the selected
// file. Parts never uploaded have no server digest, so whatever the
// selected file holds there is what gets sent. This prevents the
// accidental wrong file; a malicious client can always PUT any bytes
// its capability allows, and the server still only trusts its own
// digests of what it received.

/** One accepted part as the server recorded it (session-scoped). */
export interface AcceptedPartDigest {
  part_number: number;
  size_bytes: number;
  sha256: string;
}

/** The slice of session status verification needs. */
export interface ResumableStatus {
  chunk_size: number;
  uploaded_chunks: number[];
  accepted_parts?: AcceptedPartDigest[];
}

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Verify every accepted part of `status` against `file`, one chunk at
 * a time — memory is bounded by one part, never the whole file.
 * Returns a user-facing error, or null when the file matches (a
 * session with no accepted parts always matches). Missing digest
 * data for an accepted part is a refusal, not a skip: unverifiable
 * is not verified.
 */
export async function resumeMismatch(
  file: Blob,
  status: ResumableStatus,
  onPart?: (checked: number, total: number) => void,
): Promise<string | null> {
  const accepted = status.accepted_parts ?? [];
  const byPart = new Map(accepted.map((p) => [p.part_number, p]));
  if (status.uploaded_chunks.some((part) => !byPart.has(part))) {
    return "This interrupted upload cannot be verified against the selected file, so it will not be resumed.";
  }
  if (accepted.length > 0 && !crypto?.subtle) {
    return "This browser cannot verify the interrupted upload (no Web Crypto), so it will not be resumed.";
  }
  let checked = 0;
  for (const part of [...accepted].sort((a, b) => a.part_number - b.part_number)) {
    const start = part.part_number * status.chunk_size;
    const slice = file.slice(start, Math.min(start + status.chunk_size, file.size));
    if (
      slice.size !== part.size_bytes ||
      (await sha256Hex(await slice.arrayBuffer())) !== part.sha256
    ) {
      return "That is not the file this upload started with — a part already uploaded does not match it. Pick the original file to continue.";
    }
    checked += 1;
    onPart?.(checked, accepted.length);
  }
  return null;
}
