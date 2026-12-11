// HTTP range parsing and chunk intersection (TECHNICAL.md §9.2).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

export interface ByteRange {
  start: number;
  end: number;
}

export function parseRange(_header: string, _fileSize: number): ByteRange {
  throw new Error("not implemented: HTTP range parsing (TECHNICAL.md §9.2)");
}

export function chunkRangeForPart(_range: ByteRange, _part: number, _chunkSize: number): ByteRange {
  throw new Error("not implemented: range/chunk intersection (TECHNICAL.md §9.2)");
}
