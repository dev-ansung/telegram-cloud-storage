// Chunk math (TECHNICAL.md §6.2). Pure functions — the one implemented
// module in this scaffold, covered by test/chunk-math.test.ts.
//
// total_chunks = ceil(S / C)
// expected_size(part) = C when part < total_chunks - 1,
//                      S - C * (total_chunks - 1) for the final part.

export function totalChunks(size: number, chunkSize: number): number {
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new RangeError("size must be a positive safe integer");
  }
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError("chunkSize must be a positive safe integer");
  }
  return Math.ceil(size / chunkSize);
}

export function expectedChunkSize(part: number, size: number, chunkSize: number): number {
  const total = totalChunks(size, chunkSize);
  if (!Number.isSafeInteger(part) || part < 0 || part >= total) {
    throw new RangeError("part is outside this file");
  }
  return part < total - 1 ? chunkSize : size - chunkSize * (total - 1);
}
