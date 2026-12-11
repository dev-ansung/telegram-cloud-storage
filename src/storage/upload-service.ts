// Session creation, chunk acceptance, completion, cancellation (TECHNICAL.md §8).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

export async function createUpload(_db: D1Database, _input: unknown): Promise<unknown> {
  throw new Error("not implemented: upload session creation (TECHNICAL.md §8.1)");
}

export async function completeUpload(_db: D1Database, _uploadId: string): Promise<unknown> {
  throw new Error("not implemented: upload completion (TECHNICAL.md §8.5)");
}

export async function cancelUpload(_db: D1Database, _uploadId: string): Promise<void> {
  throw new Error("not implemented: upload cancellation (TECHNICAL.md §8.6)");
}
