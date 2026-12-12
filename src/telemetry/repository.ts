// Telemetry hot-event and archive-manifest persistence
// (TECHNICAL.md §17). Reads/writes use the raw D1 binding so reading
// telemetry does not recursively log itself into the day being read.

import type { TelemetryEvent } from "./events";

interface EventRow extends Omit<TelemetryEvent, "detail"> {
  detail_json: string;
}

function rowToEvent(row: EventRow): TelemetryEvent {
  let detail: TelemetryEvent["detail"] = {};
  try {
    detail = JSON.parse(row.detail_json) as TelemetryEvent["detail"];
  } catch {
    detail = {};
  }
  const { detail_json: _ignored, ...rest } = row;
  return { ...rest, detail };
}

/** All hot events for one UTC day, in recorded order. Uses the raw
 * binding so reading telemetry does not recursively log itself into
 * the day being read; the HTTP event for the read is still recorded. */
export async function listHotEvents(rawDb: D1Database, day: string): Promise<TelemetryEvent[]> {
  const events: TelemetryEvent[] = [];
  let offset = 0;
  for (;;) {
    const result = await rawDb
      .prepare(
        `SELECT * FROM telemetry_events WHERE day = ?
         ORDER BY created_at, request_id, seq LIMIT 1000 OFFSET ?`,
      )
      .bind(day, offset)
      .all<EventRow>();
    const rows = result.results ?? [];
    events.push(...rows.map(rowToEvent));
    if (rows.length < 1000) return events;
    offset += rows.length;
  }
}

export interface TelemetryArchiveRow {
  day: string;
  file_id: string | null;
  status: "pending" | "complete" | "failed";
  row_count: number;
  plaintext_bytes: number;
  ciphertext_bytes: number;
  sha256: string;
  ciphertext_sha256: string;
  schema_version: number;
  key_version: string;
  nonce: string;
  error_code: string | null;
  created_at: string;
  updated_at: string;
}

export async function getArchive(
  rawDb: D1Database,
  day: string,
): Promise<TelemetryArchiveRow | null> {
  const row = await rawDb
    .prepare("SELECT * FROM telemetry_archives WHERE day = ?")
    .bind(day)
    .first<TelemetryArchiveRow>();
  return row ?? null;
}

export async function listArchives(rawDb: D1Database): Promise<TelemetryArchiveRow[]> {
  const result = await rawDb
    .prepare("SELECT * FROM telemetry_archives ORDER BY day DESC LIMIT 366")
    .all<TelemetryArchiveRow>();
  return result.results ?? [];
}

export async function upsertArchive(rawDb: D1Database, row: TelemetryArchiveRow): Promise<void> {
  await rawDb
    .prepare(
      `INSERT INTO telemetry_archives
        (day, file_id, status, row_count, plaintext_bytes, ciphertext_bytes,
         sha256, ciphertext_sha256, schema_version, key_version, nonce,
         error_code, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET
         file_id = excluded.file_id, status = excluded.status,
         row_count = excluded.row_count,
         plaintext_bytes = excluded.plaintext_bytes,
         ciphertext_bytes = excluded.ciphertext_bytes,
         sha256 = excluded.sha256,
         ciphertext_sha256 = excluded.ciphertext_sha256,
         schema_version = excluded.schema_version,
         key_version = excluded.key_version, nonce = excluded.nonce,
         error_code = excluded.error_code, updated_at = excluded.updated_at`,
    )
    .bind(
      row.day,
      row.file_id,
      row.status,
      row.row_count,
      row.plaintext_bytes,
      row.ciphertext_bytes,
      row.sha256,
      row.ciphertext_sha256,
      row.schema_version,
      row.key_version,
      row.nonce,
      row.error_code,
      row.created_at,
      row.updated_at,
    )
    .run();
}

/** Oldest complete day before `beforeDay` that still has hot rows and
 * no complete archive. Bounded backfill picks one per cron run. */
export async function oldestUnarchivedDay(
  rawDb: D1Database,
  beforeDay: string,
): Promise<string | null> {
  const row = await rawDb
    .prepare(
      `SELECT e.day AS day FROM telemetry_events e
       LEFT JOIN telemetry_archives a ON a.day = e.day AND a.status = 'complete'
       WHERE e.day < ? AND a.day IS NULL
       GROUP BY e.day ORDER BY e.day ASC LIMIT 1`,
    )
    .bind(beforeDay)
    .first<{ day: string }>();
  return row?.day ?? null;
}

/** Delete hot rows older than the two-day window, only for days with
 * a complete archive manifest. Unarchived rows are never deleted. */
export async function pruneArchivedHotEvents(
  rawDb: D1Database,
  keepFromDay: string,
): Promise<number> {
  const result = await rawDb
    .prepare(
      `DELETE FROM telemetry_events
       WHERE day < ? AND day IN (
         SELECT day FROM telemetry_archives WHERE status = 'complete'
       )`,
    )
    .bind(keepFromDay)
    .run();
  return result.meta?.changes ?? 0;
}
