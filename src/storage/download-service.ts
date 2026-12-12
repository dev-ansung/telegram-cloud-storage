// File reconstruction and range reads (TECHNICAL.md §9).
// The server rebuilds the file from its Telegram chunks and streams it
// through a ReadableStream in chunk order. Each bounded chunk is verified
// (byte count + SHA-256) before it is emitted downstream. The whole file
// is never buffered. Telegram's internal file URL stays server-side; the
// client receives one continuous stream and never sees chunk boundaries.

import { mintDownloadCapability } from "../auth/signing";
import type { AppContext } from "../context";
import { sha256Hex } from "../crypto/utils";
import {
  type FileChunkRow,
  findChannelById,
  findFileById,
  listFileChunks,
} from "../db/repositories";
import { HttpError, contentDisposition, notFound, upstreamError } from "../http/errors";
import { decryptCredentialById } from "../pool/credentials";
import { TelegramError } from "../telegram/client";
import { downloadFile } from "../telegram/download";
import { type ByteRange, chunkRangeForPart, parseRange, partsForRange } from "./range";

export interface DownloadPlan {
  fileId: string;
  filename: string;
  mimeType: string;
  fileSize: number;
  chunkSize: number;
  range: ByteRange | null;
  status: 200 | 206;
  contentLength: number;
  /** True when `?download=1`: force an attachment disposition. */
  forceDownload: boolean;
}

export async function planDownload(
  ctx: AppContext,
  fileId: string,
  rangeHeader: string | null,
  forceDownload = false,
): Promise<DownloadPlan> {
  const file = await findFileById(ctx.db, fileId);
  if (!file || file.status !== "active") throw notFound("File not found or not visible");
  let range: ByteRange | null = null;
  let status: 200 | 206 = 200;
  let contentLength = file.size_bytes;
  if (rangeHeader !== null) {
    range = parseRange(rangeHeader, file.size_bytes);
    if (!range) {
      throw new HttpError(
        416,
        "range_not_satisfiable",
        "The requested byte range is not satisfiable",
      );
    }
    status = 206;
    contentLength = range.end - range.start + 1;
  }
  return {
    fileId: file.id,
    filename: file.filename,
    mimeType: file.mime_type,
    fileSize: file.size_bytes,
    chunkSize: file.chunk_size,
    range,
    status,
    contentLength,
    forceDownload,
  };
}

async function fetchAndVerifyChunk(ctx: AppContext, chunk: FileChunkRow): Promise<Uint8Array> {
  const channel = await findChannelById(ctx.db, chunk.storage_channel_id);
  if (!channel) throw upstreamError("Chunk origin channel is unavailable");
  let token: string;
  try {
    ({ token } = await decryptCredentialById(ctx, chunk.credential_version_id));
  } catch {
    throw upstreamError("Chunk credential is unavailable");
  }
  const client = ctx.telegramFactory(token, ctx.config.maxConcurrentTelegramOperations);
  let bytes: Uint8Array;
  try {
    bytes = await downloadFile(client, chunk.telegram_file_id);
  } catch (error) {
    if (error instanceof TelegramError) {
      throw upstreamError(`Telegram download failed (${error.kind})`);
    }
    throw error;
  }
  if (bytes.length !== chunk.size_bytes) {
    throw upstreamError("Downloaded chunk has an unexpected size");
  }
  const digest = await sha256Hex(bytes);
  if (digest !== chunk.sha256) {
    throw upstreamError("Downloaded chunk failed integrity verification");
  }
  return bytes;
}

/**
 * Stream a file (or one range of it) in chunk order. Each chunk is
 * fetched from its own bot (striped files span the pool) and verified
 * before emission. The next chunk is prefetched while the current one
 * streams, so switching bots between chunks does not stall playback;
 * at most two chunks are held in memory. A dead bot errors the stream
 * — there is no second copy of a chunk.
 */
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
  let cancelled = false;
  let prefetched: Promise<Uint8Array> | null = null;
  const startPrefetch = (): void => {
    const chunk = needed[index];
    if (cancelled || chunk === undefined || prefetched !== null) return;
    prefetched = fetchAndVerifyChunk(ctx, chunk);
    // A cancelled stream must not surface as an unhandled rejection;
    // the pull() await below still observes the real outcome.
    prefetched.catch(() => {});
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled) return;
      const chunk = needed[index];
      if (chunk === undefined) {
        controller.close();
        return;
      }
      startPrefetch();
      const pending = prefetched ?? fetchAndVerifyChunk(ctx, chunk);
      prefetched = null;
      index += 1;
      const bytes = await pending;
      startPrefetch();
      let slice = bytes;
      if (plan.range) {
        const local = chunkRangeForPart(plan.range, chunk.part_number, plan.chunkSize);
        if (!local) return; // should not happen for needed parts
        slice = bytes.slice(local.start, local.end + 1);
      }
      controller.enqueue(slice);
    },
    cancel() {
      cancelled = true;
    },
  });
}

export function downloadResponseHeaders(plan: DownloadPlan): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": plan.mimeType,
    "Content-Length": String(plan.contentLength),
    "Accept-Ranges": "bytes",
    "Content-Disposition": contentDisposition(plan.filename, {
      mimeType: plan.mimeType,
      download: plan.forceDownload,
    }),
  };
  if (plan.range) {
    headers["Content-Range"] = `bytes ${plan.range.start}-${plan.range.end}/${plan.fileSize}`;
  }
  return headers;
}

/** Build the full/range download Response (HEAD returns headers only). */
export async function serveDownload(
  ctx: AppContext,
  fileId: string,
  rangeHeader: string | null,
  method: string,
  forceDownload = false,
): Promise<Response> {
  let plan: DownloadPlan;
  try {
    plan = await planDownload(ctx, fileId, rangeHeader, forceDownload);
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
            request_id: crypto.randomUUID(),
          },
        }),
        {
          status: 416,
          headers: { "Content-Type": "application/json", "Content-Range": `bytes */${size}` },
        },
      );
    }
    throw error;
  }
  const chunks = await listFileChunks(ctx.db, fileId);
  if (chunks.length !== Math.ceil(plan.fileSize / plan.chunkSize)) {
    throw upstreamError("File chunk map is incomplete");
  }
  const headers = downloadResponseHeaders(plan);
  if (method === "HEAD") {
    return new Response(null, { status: plan.status, headers });
  }
  return new Response(streamFileContent(ctx, plan, chunks), { status: plan.status, headers });
}

export async function createDownloadUrl(
  ctx: AppContext,
  fileId: string,
): Promise<{ download_url: string; expires_at: string; token: string }> {
  const file = await findFileById(ctx.db, fileId);
  if (!file || file.status !== "active") throw notFound("File not found or not visible");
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
  const chunks = await listFileChunks(ctx.db, fileId);
  return streamFileContent(ctx, plan, chunks);
}
