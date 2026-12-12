// Telemetry API routes (TECHNICAL.md §11, §17). All gated by
// stats:read at the router. Hot and cold days share one event shape
// and one filter set; decrypted archives are streamed only to the
// authenticated admin dashboard, never through a signed URL.

import { authenticate, requireScope } from "../auth/middleware";
import type { AppContext } from "../context";
import { badRequest, notFound } from "../http/errors";
import {
  decryptedArchiveJsonl,
  listArchives,
  loadTelemetryDay,
  loadTelemetryRange,
} from "./archive-service";
import { filterEvents, isValidDay, summarizeEvents, utcDay } from "./events";
import { getArchive } from "./repository";

export interface TelemetryHandlerArgs {
  request: Request;
  ctx: AppContext;
  requestId: string;
  url: URL;
  params: Record<string, string>;
}

async function requireStatsRead(args: TelemetryHandlerArgs): Promise<void> {
  const auth = await authenticate(args.request, args.ctx.db, args.ctx.now().toISOString());
  args.ctx.telemetry.actorTokenId = auth.tokenId;
  args.ctx.telemetry.authType = "bearer";
  args.ctx.telemetry.scope = "stats:read";
  requireScope(auth, "stats:read");
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function dayParam(url: URL, ctx: AppContext): string {
  const day = url.searchParams.get("day") ?? utcDay(ctx.now());
  if (!isValidDay(day)) throw badRequest("day must be YYYY-MM-DD");
  return day;
}

/** Dashboard sends day as its local calendar day plus from/to instants
 * for that local day. Without from/to, day keeps its legacy meaning. */
async function loadSelection(ctx: AppContext, url: URL, day: string) {
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (from === null && to === null) return loadTelemetryDay(ctx, day);
  if (from === null || to === null) throw badRequest("from and to must be provided together");
  return loadTelemetryRange(ctx, day, from, to);
}

function pageParams(url: URL): { limit: number; offset: number } {
  const limitRaw = url.searchParams.get("limit");
  const offsetRaw = url.searchParams.get("offset");
  const limit = limitRaw === null ? 100 : Number(limitRaw);
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw badRequest("limit must be an integer between 1 and 500");
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw badRequest("offset must be a non-negative integer");
  }
  return { limit, offset };
}

export async function telemetryEventsRoute(args: TelemetryHandlerArgs): Promise<Response> {
  await requireStatsRead(args);
  const { ctx, url } = args;
  const day = dayParam(url, ctx);
  const { limit, offset } = pageParams(url);
  const loaded = await loadSelection(ctx, url, day);
  const filtered = filterEvents(loaded.events, {
    category: url.searchParams.get("category") ?? undefined,
    name: url.searchParams.get("name") ?? undefined,
    outcome: url.searchParams.get("outcome") ?? undefined,
    requestId: url.searchParams.get("request_id") ?? undefined,
    channelId: url.searchParams.get("channel_id") ?? undefined,
    audit: url.searchParams.get("audit") === "1",
  });
  // Newest first for the dashboard; request timelines re-sort by seq.
  const newestFirst = [...filtered].reverse();
  return jsonResponse({
    day,
    source: loaded.source,
    total: filtered.length,
    limit,
    offset,
    events: newestFirst.slice(offset, offset + limit),
  });
}

export async function telemetrySummaryRoute(args: TelemetryHandlerArgs): Promise<Response> {
  await requireStatsRead(args);
  const { ctx, url } = args;
  const day = dayParam(url, ctx);
  const loaded = await loadSelection(ctx, url, day);
  return jsonResponse(summarizeEvents(day, loaded.source, loaded.events));
}

export async function telemetryArchivesRoute(args: TelemetryHandlerArgs): Promise<Response> {
  await requireStatsRead(args);
  const { ctx } = args;
  const archives = await listArchives(ctx.rawDb);
  return jsonResponse({
    archives: archives.map((a) => ({
      day: a.day,
      file_id: a.file_id,
      filename: a.file_id ? `telemetry-${a.day}.jsonl.gz.enc` : null,
      status: a.status,
      row_count: a.row_count,
      plaintext_bytes: a.plaintext_bytes,
      ciphertext_bytes: a.ciphertext_bytes,
      sha256: a.sha256,
      schema_version: a.schema_version,
      key_version: a.key_version,
      error_code: a.error_code,
      created_at: a.created_at,
      updated_at: a.updated_at,
    })),
  });
}

export async function telemetryArchiveDownloadRoute(args: TelemetryHandlerArgs): Promise<Response> {
  await requireStatsRead(args);
  const { ctx, params } = args;
  const day = params.day ?? "";
  if (!isValidDay(day)) throw badRequest("day must be YYYY-MM-DD");
  const archive = await getArchive(ctx.rawDb, day);
  if (!archive || archive.status !== "complete") {
    throw notFound("Telemetry archive not found for that day");
  }
  const jsonl = await decryptedArchiveJsonl(ctx, archive);
  return new Response(jsonl as BodyInit, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson",
      "Content-Length": String(jsonl.length),
      "Content-Disposition": `attachment; filename="telemetry-${day}.jsonl"`,
      "Cache-Control": "no-store",
    },
  });
}
