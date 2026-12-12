// Telemetry cold archive: daily encrypted regular files in Telegram
// storage, loaded on demand by the admin dashboard (TECHNICAL.md §17).
//
// Hot D1 keeps today + yesterday. Cron archives the oldest complete
// unarchived day (bounded: one per run), keeps yesterday hot for one
// extra day as overlap, and deletes hot rows only for days with a
// complete manifest. Archive upload reuses the normal storage path,
// so archives are regular visible/counted files whose normal
// download exposes ciphertext only.

import type { AppContext } from "../context";
import { nowIso } from "../context";
import { sha256Hex, utf8Bytes, utf8String } from "../crypto/utils";
import { HttpError, badRequest, notFound } from "../http/errors";
import { downloadFileContent } from "../storage/download-service";
import { acceptPart, completeUpload, createUpload } from "../storage/upload-service";
import {
  TELEMETRY_SCHEMA_VERSION,
  decryptArchive,
  encryptArchive,
  gunzipBytes,
  gzipBytes,
} from "./archive-crypto";
import { type TelemetryEvent, addUtcDays, isValidDay, utcDay } from "./events";
import {
  type TelemetryArchiveRow,
  getArchive,
  listArchives,
  listHotEvents,
  oldestUnarchivedDay,
  pruneArchivedHotEvents,
  upsertArchive,
} from "./repository";

export { listArchives };
export type { TelemetryArchiveRow };

export function archiveFilename(day: string): string {
  return `telemetry-${day}.jsonl.gz.enc`;
}

async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.length;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function uploadArchiveFile(
  ctx: AppContext,
  day: string,
  ciphertext: Uint8Array,
): Promise<string> {
  const session = await createUpload(ctx, {
    filename: archiveFilename(day),
    mime_type: "application/octet-stream",
    size: ciphertext.length,
    idempotencyKey: `telemetry-archive:${day}:${await sha256Hex(ciphertext)}`,
  });
  const chunkSize = session.chunk_size;
  for (let part = 0; part < session.total_chunks; part++) {
    const start = part * chunkSize;
    await acceptPart(ctx, session.upload_id, part, ciphertext.slice(start, start + chunkSize));
  }
  const file = await completeUpload(ctx, session.upload_id);
  return file.file_id;
}

/** Archive one complete UTC day. Idempotent: a complete manifest is
 * returned as-is; pending/failed days are retried. */
export async function archiveTelemetryDay(
  ctx: AppContext,
  day: string,
): Promise<TelemetryArchiveRow> {
  if (!isValidDay(day)) throw badRequest("day must be YYYY-MM-DD");
  const existing = await getArchive(ctx.rawDb, day);
  if (existing?.status === "complete") return existing;
  const started = Date.now();
  const now = nowIso(ctx);
  const events = await listHotEvents(ctx.rawDb, day);
  const plaintext = utf8Bytes(
    events.map((e) => JSON.stringify(e)).join("\n") + (events.length ? "\n" : ""),
  );
  const base: TelemetryArchiveRow = {
    day,
    file_id: null,
    status: "pending",
    row_count: events.length,
    plaintext_bytes: plaintext.length,
    ciphertext_bytes: 0,
    sha256: await sha256Hex(plaintext),
    ciphertext_sha256: "",
    schema_version: TELEMETRY_SCHEMA_VERSION,
    key_version: ctx.masterKeyVersion,
    nonce: "",
    error_code: null,
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };
  try {
    if (events.length === 0) {
      const complete = { ...base, status: "complete" as const, updated_at: nowIso(ctx) };
      await upsertArchive(ctx.rawDb, complete);
      return complete;
    }
    const gzipped = await gzipBytes(plaintext);
    const encrypted = await encryptArchive(
      ctx.masterKeyBytes,
      day,
      TELEMETRY_SCHEMA_VERSION,
      gzipped,
    );
    const pending: TelemetryArchiveRow = {
      ...base,
      ciphertext_bytes: encrypted.ciphertext.length,
      ciphertext_sha256: await sha256Hex(encrypted.ciphertext),
      nonce: encrypted.nonce,
    };
    await upsertArchive(ctx.rawDb, pending);
    const fileId = await uploadArchiveFile(ctx, day, encrypted.ciphertext);
    const complete: TelemetryArchiveRow = {
      ...pending,
      file_id: fileId,
      status: "complete",
      updated_at: nowIso(ctx),
    };
    await upsertArchive(ctx.rawDb, complete);
    ctx.telemetry.record({
      category: "system",
      name: "telemetry_archive",
      outcome: "ok",
      durationMs: Date.now() - started,
      resourceId: fileId,
      bytes: encrypted.ciphertext.length,
      detail: { day, row_count: events.length },
    });
    return complete;
  } catch (error) {
    await upsertArchive(ctx.rawDb, {
      ...base,
      status: "failed",
      error_code: error instanceof Error ? error.name : "archive_failed",
      updated_at: nowIso(ctx),
    }).catch(() => {});
    ctx.telemetry.record({
      category: "system",
      name: "telemetry_archive",
      outcome: "error",
      durationMs: Date.now() - started,
      errorCode: error instanceof Error ? error.name : "archive_failed",
      detail: { day, row_count: events.length },
    });
    throw error;
  }
}

/** Cron step: archive the oldest unarchived complete day (one per
 * run), then prune hot rows older than yesterday that are archived. */
export async function archiveAndPruneTelemetry(ctx: AppContext): Promise<{
  archivedDay: string | null;
  prunedRows: number;
}> {
  const today = utcDay(ctx.now());
  const yesterday = addUtcDays(today, -1);
  let archivedDay: string | null = null;
  const oldest = await oldestUnarchivedDay(ctx.rawDb, today);
  if (oldest) {
    await archiveTelemetryDay(ctx, oldest);
    archivedDay = oldest;
  } else {
    // Record empty yesterday too, so the archive index is complete.
    const existing = await getArchive(ctx.rawDb, yesterday);
    if (!existing) {
      await archiveTelemetryDay(ctx, yesterday);
      archivedDay = yesterday;
    }
  }
  const prunedRows = await pruneArchivedHotEvents(ctx.rawDb, yesterday);
  return { archivedDay, prunedRows };
}

export interface LoadedTelemetryDay {
  day: string;
  source: "hot" | "archive" | "mixed";
  events: TelemetryEvent[];
  archive: TelemetryArchiveRow | null;
}

/** Load one day: today/yesterday (or any still-hot day) from D1,
 * older days decrypted on demand from the Telegram archive. */
export async function loadTelemetryDay(ctx: AppContext, day: string): Promise<LoadedTelemetryDay> {
  if (!isValidDay(day)) throw badRequest("day must be YYYY-MM-DD");
  const today = utcDay(ctx.now());
  if (day > today) throw badRequest("day must not be in the future");
  const yesterday = addUtcDays(today, -1);
  const hot = await listHotEvents(ctx.rawDb, day);
  if (day >= yesterday || hot.length > 0) {
    return { day, source: "hot", events: hot, archive: await getArchive(ctx.rawDb, day) };
  }
  const archive = await getArchive(ctx.rawDb, day);
  if (!archive) throw notFound("Telemetry archive not found for that day");
  if (archive.status !== "complete") {
    throw new HttpError(409, "archive_not_ready", `Telemetry archive is ${archive.status}`);
  }
  if (archive.row_count === 0 || !archive.file_id) {
    return { day, source: "archive", events: [], archive };
  }
  const plaintext = await decryptedArchiveJsonl(ctx, archive);
  const events = utf8String(plaintext)
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as TelemetryEvent);
  return { day, source: "archive", events, archive };
}

/** Load a dashboard-local day as an instant range. Storage partitions
 * remain UTC days internally; a local day can span two partitions, so
 * load each overlapping partition (hot or archived) and keep only
 * events inside [from, to). The browser computes from/to from its own
 * timezone, including DST, so the dashboard never shows UTC days. */
export async function loadTelemetryRange(
  ctx: AppContext,
  day: string,
  from: string,
  to: string,
): Promise<LoadedTelemetryDay> {
  const fromDate = new Date(from);
  const toDate = new Date(to);
  const spanMs = toDate.getTime() - fromDate.getTime();
  if (
    Number.isNaN(fromDate.getTime()) ||
    Number.isNaN(toDate.getTime()) ||
    spanMs <= 0 ||
    spanMs > 48 * 60 * 60 * 1000
  ) {
    throw badRequest("from/to must be a valid range of at most 48 hours");
  }
  const fromIso = fromDate.toISOString();
  const toIso = toDate.toISOString();
  const today = utcDay(ctx.now());
  const days: string[] = [];
  for (
    let cursor = utcDay(fromDate);
    cursor <= utcDay(new Date(toDate.getTime() - 1));
    cursor = addUtcDays(cursor, 1)
  ) {
    days.push(cursor);
  }
  const loadedDays = await Promise.all(
    days.map(async (partitionDay): Promise<LoadedTelemetryDay> => {
      if (partitionDay > today) {
        // Local today in a UTC+ timezone reaches into a UTC day that
        // has not started yet; it can only contain hot rows.
        return {
          day: partitionDay,
          source: "hot",
          events: await listHotEvents(ctx.rawDb, partitionDay),
          archive: null,
        };
      }
      return loadTelemetryDay(ctx, partitionDay);
    }),
  );
  const byId = new Map<string, TelemetryEvent>();
  for (const loaded of loadedDays) {
    for (const event of loaded.events) {
      if (event.created_at >= fromIso && event.created_at < toIso) byId.set(event.id, event);
    }
  }
  const events = [...byId.values()].sort(
    (a, b) =>
      a.created_at.localeCompare(b.created_at) ||
      a.request_id.localeCompare(b.request_id) ||
      a.seq - b.seq,
  );
  const sources = new Set(loadedDays.map((loaded) => loaded.source));
  return {
    day,
    source: sources.size > 1 ? "mixed" : (loadedDays[0]?.source ?? "hot"),
    events,
    archive: null,
  };
}

/** Decrypted JSONL bytes for an archive manifest row. Admin-only at
 * the route layer; never exposed through a signed URL. */
export async function decryptedArchiveJsonl(
  ctx: AppContext,
  archive: TelemetryArchiveRow,
): Promise<Uint8Array> {
  if (archive.row_count === 0 || !archive.file_id) return new Uint8Array(0);
  const ciphertext = await collectStream(await downloadFileContent(ctx, archive.file_id));
  const gzipped = await decryptArchive(
    ctx.masterKeyBytes,
    archive.day,
    archive.schema_version,
    archive.nonce,
    ciphertext,
  );
  return gunzipBytes(gzipped);
}
