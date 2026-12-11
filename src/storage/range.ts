// HTTP range parsing and chunk intersection (TECHNICAL.md §9.2).
// Single range only. Malformed, multiple, or unsatisfiable ranges return
// null; the caller maps that to `416 Range Not Satisfiable` with
// `Content-Range: bytes */{file_size}`.

export interface ByteRange {
  start: number;
  end: number; // inclusive
}

const RANGE_RE = /^bytes=(\d*)-(\d*)$/;

/** Suffix range `bytes=-N`: the last N bytes of the file. */
function suffixRange(suffixStr: string, fileSize: number): ByteRange | null {
  const suffix = Number(suffixStr);
  if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
  return { start: suffix >= fileSize ? 0 : fileSize - suffix, end: fileSize - 1 };
}

/** Open or closed range `bytes=A-` / `bytes=A-B`, before clamping. */
function boundedRange(startStr: string, endStr: string, fileSize: number): ByteRange | null {
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0) return null;
  if (endStr === "") return { start, end: fileSize - 1 };
  const end = Number(endStr);
  if (!Number.isSafeInteger(end) || end < 0) return null;
  return { start, end };
}

/** Clamp to the file and reject unsatisfiable ranges. */
function clampRange(range: ByteRange, fileSize: number): ByteRange | null {
  if (range.start >= fileSize) return null; // unsatisfiable
  const end = Math.min(range.end, fileSize - 1);
  if (range.start > end) return null;
  return { start: range.start, end };
}

export function parseRange(header: string, fileSize: number): ByteRange | null {
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0) return null;
  const trimmed = header.trim();
  if (trimmed.includes(",")) return null; // multi-range: not supported
  const match = RANGE_RE.exec(trimmed);
  if (!match) return null;
  const [, startStr, endStr] = match;
  if (startStr === "" && endStr === "") return null;
  const parsed =
    startStr === ""
      ? suffixRange(endStr as string, fileSize)
      : boundedRange(startStr as string, endStr as string, fileSize);
  if (!parsed) return null;
  return clampRange(parsed, fileSize);
}

/**
 * Intersection of a byte range with one chunk, in chunk-local coordinates
 * (start/end inclusive, relative to the chunk). Returns null when the
 * range does not touch this chunk.
 */
export function chunkRangeForPart(
  range: ByteRange,
  part: number,
  chunkSize: number,
): ByteRange | null {
  const partStart = part * chunkSize;
  const partEnd = partStart + chunkSize - 1;
  const start = Math.max(range.start, partStart);
  const end = Math.min(range.end, partEnd);
  if (start > end) return null;
  return { start: start - partStart, end: end - partStart };
}

/** Parts touched by a range, inclusive. */
export function partsForRange(
  range: ByteRange,
  chunkSize: number,
): { first: number; last: number } {
  return {
    first: Math.floor(range.start / chunkSize),
    last: Math.floor(range.end / chunkSize),
  };
}
