// File reconstruction and range reads (TECHNICAL.md §9). Chunks stream in order, each
// verified (byte count + SHA-256) before emission; only the ≤10 MiB byte-cache fill
// buffers a whole file (§9.2). Telegram's file URL and chunk boundaries stay invisible.

import { canAccess } from "../auth/ownership";
import { mintDownloadCapability } from "../auth/signing";
import { isCancelled } from "../cancellation";
import type { AppContext } from "../context";
import { listFileChunksInRange } from "../db/file-chunks";
import { type FileChunkRow, findFileById, listFileChunks } from "../db/repositories";
import { HttpError, notFound, upstreamError } from "../http/errors";
import { fetchChunkWithFailover, newDownloadBotCache } from "./download-failover";
import { collectBytes, serveByteCached } from "./edge-cache";
import { downloadResponseHeaders, ifNoneMatchMatches, notModifiedHeaders } from "./file-headers";

export { downloadResponseHeaders };
import { type ByteRange, chunkRangeForPart, parseRange, partsForRange } from "./range";

export interface DownloadPlan {
  fileId: string;
  filename: string;
  mimeType: string;
  fileSize: number;
  chunkSize: number;
  range: ByteRange | null;
  status: 200 | 206 | 304;
  contentLength: number;
  /** Strong ETag for this file's immutable content. */
  etag: string;
  /** True when `?download=1`: force an attachment disposition. */
  forceDownload: boolean;
  /** Cache lifetime seconds (§9.2 signed, §12.5 published). */
  cacheMaxAgeSeconds: number | null;
  cacheScope?: "private" | "public" | "no-store";
}

/** Conditional-request inputs a download route forwards. */
export interface DownloadConditional {
  origin?: string; // byte-cache key prefix (§9.2); absent = no fill
  ifNoneMatch?: string | null;
  cacheMaxAgeSeconds?: number | null;
  cacheScope?: "private" | "public" | "no-store";
}

/** Strong ETag: a file ID names one immutable byte sequence (never rewritten in
 *  place), so the ID itself is the validator; percent-encoding keeps a stray quote,
 *  backslash, or space from breaking the quoted form. */
function fileEtag(fileId: string): string {
  return `"${encodeURIComponent(fileId)}"`;
}

export async function planDownload(
  ctx: AppContext,
  fileId: string,
  rangeHeader: string | null,
  forceDownload = false,
  ifRange: string | null = null,
  conditional: DownloadConditional = {},
): Promise<DownloadPlan> {
  const file = await findFileById(ctx.db, fileId);
  // A bearer caller needs owner-or-root; a signed link arrives with no
  // actor, its verified capability being the authorization.
  if (!file || file.status !== "active" || !canAccess(ctx.actor, file.owner_id)) {
    throw notFound("File not found or not visible");
  }
  const etag = fileEtag(file.id);
  const plan: DownloadPlan = {
    fileId: file.id,
    filename: file.filename,
    mimeType: file.mime_type,
    fileSize: file.size_bytes,
    chunkSize: file.chunk_size,
    range: null,
    status: 200,
    contentLength: file.size_bytes,
    etag,
    forceDownload,
    cacheMaxAgeSeconds: conditional.cacheMaxAgeSeconds ?? null,
    cacheScope: conditional.cacheScope,
  };
  // Precondition order (RFC 9110 §13.2.2): If-None-Match before
  // Range/If-Range. Access and existence are already settled above,
  // so a deleted or invisible file 404s instead of confirming a
  // cached copy with 304.
  if (conditional.ifNoneMatch != null && ifNoneMatchMatches(conditional.ifNoneMatch, etag)) {
    return { ...plan, status: 304, contentLength: 0 };
  }
  // If-Range (RFC 9110 §13.1.5): honor Range only on an exact strong
  // ETag match. A weak validator, a date (we send no Last-Modified),
  // or anything else means the client's copy may differ, so Range is
  // ignored entirely and the full 200 is served — never a 416.
  if (rangeHeader !== null && (ifRange === null || ifRange.trim() === etag)) {
    const range = parseRange(rangeHeader, file.size_bytes);
    if (!range) {
      throw new HttpError(
        416,
        "range_not_satisfiable",
        "The requested byte range is not satisfiable",
      );
    }
    plan.range = range;
    plan.status = 206;
    plan.contentLength = range.end - range.start + 1;
  }
  return plan;
}

/** Stream a file (or one range) in chunk order, each chunk fetched from its own bot
 *  (striped files span the pool) and verified before emission; a hard-failing bot
 *  falls over to a sibling forwarding its message (§9.4). The next chunk prefetches
 *  while the current streams; at most two chunks are held in memory. */
/** The part of one chunk this response emits, or null if none. */
function sliceForPlan(
  plan: DownloadPlan,
  chunk: FileChunkRow,
  bytes: Uint8Array,
): Uint8Array | null {
  if (!plan.range) return bytes;
  const local = chunkRangeForPart(plan.range, chunk.part_number, plan.chunkSize);
  return local ? bytes.slice(local.start, local.end + 1) : null;
}

export function streamFileContent(
  ctx: AppContext,
  plan: DownloadPlan,
  chunks: FileChunkRow[],
): ReadableStream<Uint8Array> {
  const { first, last } = plan.range
    ? partsForRange(plan.range, plan.chunkSize)
    : { first: 0, last: chunks.length - 1 };
  const needed = chunks.filter((c) => c.part_number >= first && c.part_number <= last);
  let index = 0;
  // One controller per stream: cancelling aborts the in-flight and
  // prefetched Telegram reads and any backoff wait (§9.1).
  const abort = new AbortController();
  const cancelled = () => abort.signal.aborted;
  let prefetched: Promise<Uint8Array> | null = null;
  const bots = newDownloadBotCache(); // one per response, O(bots) D1
  const startPrefetch = (): void => {
    const chunk = needed[index];
    if (cancelled() || chunk === undefined || prefetched !== null) return;
    prefetched = fetchChunkWithFailover(ctx, chunk, abort.signal, bots);
    // A cancelled stream must not surface as an unhandled rejection;
    // the pull() await below still observes the real outcome.
    prefetched.catch(() => {});
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled()) return;
      const chunk = needed[index];
      if (chunk === undefined) {
        controller.close();
        return;
      }
      startPrefetch();
      const pending = prefetched ?? fetchChunkWithFailover(ctx, chunk, abort.signal, bots);
      prefetched = null;
      index += 1;
      let bytes: Uint8Array;
      try {
        bytes = await pending;
      } catch (error) {
        if (isCancelled(abort.signal, error)) return; // consumer gone: normal
        throw error;
      }
      if (cancelled()) return; // never enqueue into a cancelled stream
      startPrefetch();
      const slice = sliceForPlan(plan, chunk, bytes);
      if (slice) controller.enqueue(slice);
    },
    cancel() {
      abort.abort();
    },
  });
}

/** Chunk rows this response needs, validated before streaming: a range queries only
 *  its intersecting parts (§9.2), a full read keeps the whole-map completeness check;
 *  either way the rows must be exactly the expected contiguous part numbers. */
async function loadChunks(ctx: AppContext, plan: DownloadPlan): Promise<FileChunkRow[]> {
  const total = Math.ceil(plan.fileSize / plan.chunkSize);
  const { first, last } = plan.range
    ? partsForRange(plan.range, plan.chunkSize)
    : { first: 0, last: total - 1 };
  const chunks = plan.range
    ? await listFileChunksInRange(ctx.db, plan.fileId, first, last)
    : await listFileChunks(ctx.db, plan.fileId);
  const complete =
    chunks.length === last - first + 1 &&
    chunks.every((chunk, i) => chunk.part_number === first + i);
  if (total > 0 && !complete) throw upstreamError("File chunk map is incomplete");
  return chunks;
}

/** Build the full/range download Response (HEAD returns headers only). */
export async function serveDownload(
  ctx: AppContext,
  fileId: string,
  rangeHeader: string | null,
  method: string,
  forceDownload = false,
  ifRange: string | null = null,
  conditional: DownloadConditional = {},
): Promise<Response> {
  let plan: DownloadPlan;
  try {
    plan = await planDownload(ctx, fileId, rangeHeader, forceDownload, ifRange, conditional);
  } catch (error) {
    if (error instanceof HttpError && error.status === 416) {
      // Unsatisfiable range: 416 with Content-Range: bytes */{file_size} (§9.2).
      const file = await findFileById(ctx.db, fileId);
      const size = file?.size_bytes ?? 0;
      return new Response(
        JSON.stringify({
          error: {
            code: "range_not_satisfiable",
            message: error.message,
            // The log line's request_id, so the 416 body joins the
            // structured log (and any telegram_errors row) exactly
            // like every other error envelope.
            request_id: ctx.log.requestId,
          },
        }),
        {
          status: 416,
          headers: {
            "Content-Type": "application/json",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Content-Range": `bytes */${size}`,
            ...(file ? { ETag: fileEtag(file.id) } : {}),
          },
        },
      );
    }
    throw error;
  }
  if (plan.status === 304) {
    // No chunk rows, no Telegram fetches: revalidation is one D1 read.
    return new Response(null, { status: 304, headers: notModifiedHeaders(plan) });
  }
  const chunks = await loadChunks(ctx, plan);
  const headers = downloadResponseHeaders(plan);
  if (method === "HEAD") {
    return new Response(null, { status: plan.status, headers });
  }
  // Small signed/bearer GETs: byte cache after the plan check (§9.2).
  const cached = await serveByteCached(
    ctx.edgeCache,
    ctx.waitUntil,
    conditional.origin,
    method,
    plan,
    headers,
    () => collectBytes(streamFileContent(ctx, plan, chunks)),
  );

  if (cached) return cached;
  return new Response(streamFileContent(ctx, plan, chunks), { status: plan.status, headers });
}

export async function createDownloadUrl(
  ctx: AppContext,
  fileId: string,
): Promise<{ download_url: string; expires_at: string; token: string }> {
  const file = await findFileById(ctx.db, fileId);
  // Minting is ownership-checked even though using the link is not.
  if (!file || file.status !== "active" || !canAccess(ctx.actor, file.owner_id)) {
    throw notFound("File not found or not visible");
  }
  const token = await mintDownloadCapability(
    fileId,
    ctx.config.downloadTtlSeconds,
    ctx.signingSecret,
  );
  const expiresAt = new Date(
    ctx.now().getTime() + ctx.config.downloadTtlSeconds * 1000,
  ).toISOString();
  return {
    download_url: `/transfer/downloads/${fileId}?token=${token}`,
    expires_at: expiresAt,
    token,
  };
}

/** Backwards-compatible name from the scaffold. */
export async function downloadFileContent(
  ctx: AppContext,
  fileId: string,
): Promise<ReadableStream<Uint8Array>> {
  const plan = await planDownload(ctx, fileId, null);
  const chunks = await loadChunks(ctx, plan);
  return streamFileContent(ctx, plan, chunks);
}
