// Per-request telemetry aggregation (TECHNICAL.md §17).
//
// DB and Telegram calls never become rows of their own: D1 bills rows
// written per table row plus per index, so one row per query made
// telemetry the dominant writer on the free tier's 100,000 rows
// written/day. Calls fold in memory into flat counters on the single
// HTTP/cron row — counts, durations, the slowest DB call, and the
// first error of each kind, which is what debugging actually reaches
// for. System sub-events (the telemetry archive inside a cron run)
// fold the same way, prefixed by name. What is given up is the
// per-call timeline: no ordering, no per-query durations beyond the
// slowest, no retry-by-retry Telegram history.

import type { TelemetryDetail, TelemetryEventInput } from "./events";

/**
 * Bounds for anything a caller can influence (a route name built from
 * a path or an MCP method, a resource ID from a URL segment). Enforced
 * here, once, so no call site has to remember: names and detail strings
 * are truncated and stripped of control characters, and an ID that is
 * not ID-shaped is dropped rather than stored.
 */
const ID_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;

export function boundedText(value: string, max = 128): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code !== undefined && code >= 0x20 && code !== 0x7f) out += ch;
    if (out.length >= max) break;
  }
  return out.slice(0, max);
}

export function boundedId(value: string | null | undefined): string | null {
  return value && ID_SHAPE.test(value) ? value : null;
}

export function boundedDetail(detail: TelemetryDetail): TelemetryDetail {
  const out: TelemetryDetail = {};
  for (const [key, value] of Object.entries(detail)) {
    out[key] = typeof value === "string" ? boundedText(value) : value;
  }
  return out;
}

function numberOf(value: TelemetryDetail[string] | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** "select files abcd1234" — verb, table, SQL-template fingerprint. */
function dbCallLabel(detail: TelemetryDetail): string | null {
  const parts = [detail.verb, detail.table, detail.fingerprint].filter(
    (p): p is string => typeof p === "string" && p.length > 0,
  );
  return parts.length ? boundedText(parts.join(" ")) : null;
}

interface CallStats {
  calls: number;
  errors: number;
  durationMs: number;
  maxMs: number;
  /** First error only: later ones are usually its fallout. */
  errorCode: string | null;
}

const newStats = (): CallStats => ({
  calls: 0,
  errors: 0,
  durationMs: 0,
  maxMs: 0,
  errorCode: null,
});

/** In-memory fold of one request/cron run's DB, Telegram, and system
 *  sub-events into the flat `detail` of its single row. */
export class CallAggregate {
  #db = newStats();
  #dbStatements = 0;
  #dbRowsRead: number | null = null;
  #dbRowsWritten: number | null = null;
  #dbSlowest: string | null = null;
  #dbErrorCall: string | null = null;
  #telegram = newStats();
  #telegramMethods = new Map<string, number>();
  #telegramBytes = 0;
  #telegramRetryAfter: number | null = null;
  #telegramErrorMethod: string | null = null;
  #telegramErrorStatus: number | null = null;
  readonly #channelIds = new Set<string>();
  #notes: TelemetryDetail = {};

  /** The one channel this request touched, if it touched exactly one;
   *  keeps the dashboard's bot filter working for the common case. */
  get soleChannelId(): string | null {
    return this.#channelIds.size === 1 ? ([...this.#channelIds][0] ?? null) : null;
  }

  record(input: TelemetryEventInput): void {
    if (input.category === "db") this.#recordDb(input);
    else if (input.category === "telegram") this.#recordTelegram(input);
    else if (input.category === "system") this.#recordNote(input);
    // http is the row itself (TelemetryBuffer.finish), never a sub-event.
  }

  #count(stats: CallStats, input: TelemetryEventInput): number {
    const duration = Math.max(0, Math.round(input.durationMs ?? 0));
    stats.calls += 1;
    stats.durationMs += duration;
    stats.maxMs = Math.max(stats.maxMs, duration);
    if (input.outcome === "error") {
      stats.errors += 1;
      stats.errorCode ??= input.errorCode ? boundedText(input.errorCode, 64) : "error";
    }
    return duration;
  }

  #recordDb(input: TelemetryEventInput): void {
    const detail = input.detail ?? {};
    const wasMax = this.#db.maxMs;
    const duration = this.#count(this.#db, input);
    this.#dbStatements += numberOf(detail.statement_count) ?? 1;
    // D1 reports row counts on some operations (all/run/batch), not
    // first(); sum what was reported, omit the field if nothing was.
    const read = numberOf(detail.rows_read);
    if (read !== null) this.#dbRowsRead = (this.#dbRowsRead ?? 0) + read;
    const written = numberOf(detail.rows_written);
    if (written !== null) this.#dbRowsWritten = (this.#dbRowsWritten ?? 0) + written;
    if (duration >= wasMax) this.#dbSlowest = dbCallLabel(detail) ?? this.#dbSlowest;
    if (input.outcome === "error") this.#dbErrorCall ??= dbCallLabel(detail);
  }

  #recordTelegram(input: TelemetryEventInput): void {
    const detail = input.detail ?? {};
    this.#count(this.#telegram, input);
    const method = boundedText(input.name, 64);
    this.#telegramMethods.set(method, (this.#telegramMethods.get(method) ?? 0) + 1);
    this.#telegramBytes += input.bytes ?? 0;
    const retryAfter = numberOf(detail.retry_after_seconds);
    if (retryAfter !== null) {
      this.#telegramRetryAfter = Math.max(this.#telegramRetryAfter ?? 0, retryAfter);
    }
    const channelId = boundedId(input.channelId);
    if (channelId) this.#channelIds.add(channelId);
    if (input.outcome === "error" && this.#telegramErrorMethod === null) {
      this.#telegramErrorMethod = method;
      this.#telegramErrorStatus = input.statusCode ?? null;
    }
  }

  /** A named system sub-event, flattened under its name; a repeat of
   *  the same name keeps the latest values and gains a count. */
  #recordNote(input: TelemetryEventInput): void {
    const name = boundedText(input.name, 64).replace(/[^A-Za-z0-9_]/g, "_");
    if (!name) return;
    if (`${name}_outcome` in this.#notes) {
      this.#notes[`${name}_count`] = (numberOf(this.#notes[`${name}_count`]) ?? 1) + 1;
    }
    this.#notes[`${name}_outcome`] = input.outcome;
    this.#notes[`${name}_duration_ms`] = Math.max(0, Math.round(input.durationMs ?? 0));
    if (input.errorCode) this.#notes[`${name}_error_code`] = boundedText(input.errorCode, 64);
    if (input.bytes != null) this.#notes[`${name}_bytes`] = input.bytes;
    const resourceId = boundedId(input.resourceId);
    if (resourceId) this.#notes[`${name}_resource_id`] = resourceId;
    for (const [key, value] of Object.entries(boundedDetail(input.detail ?? {}))) {
      this.#notes[`${name}_${key}`] = value;
    }
  }

  detail(): TelemetryDetail {
    const out: TelemetryDetail = { ...this.#notes };
    this.#dbDetail(out);
    this.#telegramDetail(out);
    return out;
  }

  #dbDetail(out: TelemetryDetail): void {
    const db = this.#db;
    if (db.calls > 0) {
      out.db_calls = db.calls;
      if (this.#dbStatements !== db.calls) out.db_statements = this.#dbStatements;
      out.db_duration_ms = db.durationMs;
      out.db_max_ms = db.maxMs;
      if (this.#dbSlowest) out.db_slowest = this.#dbSlowest;
      if (this.#dbRowsRead !== null) out.db_rows_read = this.#dbRowsRead;
      if (this.#dbRowsWritten !== null) out.db_rows_written = this.#dbRowsWritten;
      if (db.errors > 0) {
        out.db_errors = db.errors;
        out.db_error_code = db.errorCode;
        if (this.#dbErrorCall) out.db_error_call = this.#dbErrorCall;
      }
    }
  }

  #telegramDetail(out: TelemetryDetail): void {
    const tg = this.#telegram;
    if (tg.calls > 0) {
      out.telegram_calls = tg.calls;
      out.telegram_methods = boundedText(
        [...this.#telegramMethods]
          .map(([method, n]) => (n > 1 ? `${method} x${n}` : method))
          .join(", "),
      );
      out.telegram_duration_ms = tg.durationMs;
      out.telegram_max_ms = tg.maxMs;
      if (this.#telegramBytes > 0) out.telegram_bytes = this.#telegramBytes;
      if (this.#channelIds.size > 1) out.telegram_channels = this.#channelIds.size;
      if (this.#telegramRetryAfter !== null) {
        out.telegram_retry_after_seconds = this.#telegramRetryAfter;
      }
      if (tg.errors > 0) {
        out.telegram_errors = tg.errors;
        out.telegram_error_code = tg.errorCode;
        out.telegram_error_method = this.#telegramErrorMethod;
        if (this.#telegramErrorStatus !== null) {
          out.telegram_error_status = this.#telegramErrorStatus;
        }
      }
    }
  }
}
