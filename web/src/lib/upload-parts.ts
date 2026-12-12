import type { UploadStatusResponse } from "@/lib/types";

/** The parts still to send for one session, fresh or resumed. */
export interface PartPlan {
  uploadId: string;
  chunkSize: number;
  totalParts: number;
  /** Part numbers still to send; progress starts at total - parts.length. */
  parts: number[];
  capability: string;
}

/**
 * A session can be resumed only while it is still open and unexpired,
 * and only for the file it was created for. The status response has no
 * expected-size field, so the size check is via total_chunks (the
 * localStorage fingerprint already pins name + size + lastModified).
 */
export function isResumable(status: UploadStatusResponse, file: File): boolean {
  if (status.status !== "created" && status.status !== "uploading") return false;
  if (new Date(status.expires_at).getTime() <= Date.now()) return false;
  if (!status.chunk_size || status.chunk_size <= 0) return false;
  if (status.total_chunks !== Math.ceil(file.size / status.chunk_size)) return false;
  return status.uploaded_chunks.length + status.missing_chunks.length === status.total_chunks;
}

/** Parts sent at once. Telegram rate limits are the ceiling; 4 is modest. */
const MAX_PARALLEL_PARTS = 4;

async function putPart(
  file: File,
  plan: PartPlan,
  part: number,
  signal: AbortSignal,
): Promise<void> {
  const startByte = part * plan.chunkSize;
  const endByte = Math.min(startByte + plan.chunkSize, file.size);
  const put = await fetch(
    `/transfer/uploads/${encodeURIComponent(plan.uploadId)}/${part}?token=${encodeURIComponent(plan.capability)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: file.slice(startByte, endByte),
      signal,
    },
  );
  if (!put.ok) {
    const t = await put.text();
    throw new Error(`HTTP ${put.status}: ${t}`);
  }
}

/**
 * PUT the planned parts, up to MAX_PARALLEL_PARTS at a time, reporting
 * progress as parts complete. On the first hard failure, stop launching
 * new parts and abort the in-flight PUTs; parts already accepted stay
 * accepted server-side, so resume works from server state. Failures
 * abort only the internal controller, never the caller's: the hook
 * tells user cancel from hard failure by checking its own signal, and
 * only a real cancel may trip it.
 */
export async function uploadParts(
  file: File,
  plan: PartPlan,
  abort: AbortController,
  onProgress: (doneCount: number, total: number) => void,
): Promise<void> {
  let doneCount = plan.totalParts - plan.parts.length;
  onProgress(doneCount, plan.totalParts);
  const inner = new AbortController();
  const onExternalAbort = () => inner.abort();
  if (abort.signal.aborted) inner.abort();
  else abort.signal.addEventListener("abort", onExternalAbort, { once: true });
  let firstError: unknown = null;
  const queue = plan.parts[Symbol.iterator]();
  const worker = async (): Promise<void> => {
    while (!inner.signal.aborted) {
      const item = queue.next();
      if (item.done) return;
      try {
        await putPart(file, plan, item.value, inner.signal);
      } catch (e) {
        if (!abort.signal.aborted) firstError ??= e;
        inner.abort();
        return;
      }
      doneCount += 1;
      onProgress(doneCount, plan.totalParts);
    }
  };
  try {
    const workers = Math.min(MAX_PARALLEL_PARTS, plan.parts.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
  } finally {
    abort.signal.removeEventListener("abort", onExternalAbort);
  }
  if (firstError !== null) throw firstError;
  if (abort.signal.aborted) throw new Error("Upload cancelled.");
}
