// Bounded chunk-map query for range downloads (TECHNICAL.md §9.2).
// Kept out of the already over-cap repositories.ts: a small read or a
// video seek materializes only the chunk rows it touches.

import { all } from "./index";
import type { FileChunkRow } from "./repositories";

/** Chunk rows for parts `first`..`last` inclusive, in part order. */
export async function listFileChunksInRange(
  db: D1Database,
  fileId: string,
  first: number,
  last: number,
): Promise<FileChunkRow[]> {
  return all<FileChunkRow>(
    db,
    `SELECT * FROM file_chunks
     WHERE file_id = ? AND part_number BETWEEN ? AND ?
     ORDER BY part_number ASC`,
    fileId,
    first,
    last,
  );
}
