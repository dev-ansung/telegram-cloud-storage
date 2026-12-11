// Listing, metadata, logical deletion (TECHNICAL.md §10.1, §11).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

export async function listFiles(_db: D1Database): Promise<unknown[]> {
  throw new Error("not implemented: file listing (TECHNICAL.md §11)");
}

export async function deleteFile(_db: D1Database, _fileId: string): Promise<string> {
  throw new Error("not implemented: logical file deletion (TECHNICAL.md §10.1)");
}
