// Uniform local telemetry events (TECHNICAL.md §17).
//
// At most one row per HTTP request or cron run that did work: DB and
// Telegram calls fold in memory into that row's detail (aggregate.ts),
// never rows of their own, and the row flushes once, best-effort. Rows
// written before aggregation — one per DB/Telegram call — keep the
// same shape and stay readable; filters and the summary below handle
// both. The redaction rule is structural: callers only pass
// templates, names, fingerprints, IDs, counts, durations, and outcomes.
// Secrets, headers, query strings, bodies, DB parameter values,
// filenames, chat IDs, signed URLs, and Telegram file IDs/paths have
// no field to land in.

import { CallAggregate, boundedDetail, boundedId, boundedText } from "./aggregate";

export type TelemetryCategory = "http" | "telegram" | "db" | "system";
export type TelemetryOutcome = "ok" | "error" | "disconnected";
export type TelemetryDetail = Record<string, string | number | boolean | null>;

export interface TelemetryEvent {
  id: string;
  created_at: string;
  day: string;
  request_id: string;
  seq: number;
  category: TelemetryCategory;
  name: string;
  outcome: TelemetryOutcome;
  duration_ms: number;
  status_code: number | null;
  error_code: string | null;
  actor_token_id: string | null;
  channel_id: string | null;
  resource_id: string | null;
  bytes: number | null;
  detail: TelemetryDetail;
}

export interface TelemetryEventInput {
  category: TelemetryCategory;
  name: string;
  outcome: TelemetryOutcome;
  durationMs?: number;
  statusCode?: number | null;
  errorCode?: string | null;
  channelId?: string | null;
  resourceId?: string | null;
  bytes?: number | null;
  detail?: TelemetryDetail;
}

export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addUtcDays(day: string, delta: number): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return utcDay(date);
}

export function isValidDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const date = new Date(`${day}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && utcDay(date) === day;
}

/**
 * In-memory buffer for one HTTP request or cron run. Sub-events (DB,
 * Telegram, system notes) aggregate; `finish` writes the run's single
 * row, at most once. A run that never finishes — a no-op cron, noise
 * HTTP — writes nothing.
 */
export class TelemetryBuffer {
  readonly requestId: string;
  readonly events: TelemetryEvent[] = [];
  actorTokenId: string | null = null;
  routeName: string | null = null;
  resourceId: string | null = null;
  authType: string | null = null;
  scope: string | null = null;
  #aggregate = new CallAggregate();
  readonly #now: () => Date;

  constructor(requestId: string, now: () => Date = () => new Date()) {
    this.requestId = requestId;
    this.#now = now;
  }

  /** A DB call, Telegram attempt, or system sub-event: folded into
   *  the run's aggregate, never a row. */
  record(input: TelemetryEventInput): void {
    this.#aggregate.record(input);
  }

  /** Drop everything buffered (noise HTTP writes no row at all). */
  discard(): void {
    this.events.length = 0;
    this.#aggregate = new CallAggregate();
  }

  /** Take the finished row, if any, and reset — a flushed buffer
   *  carries no stale aggregate into anything that reuses it. */
  drain(): TelemetryEvent | null {
    const [event] = this.events.splice(0, this.events.length);
    this.#aggregate = new CallAggregate();
    return event ?? null;
  }

  /** The run's one row — the HTTP request, or a cron run that did work
   *  or failed — carrying the aggregated calls in `detail`. A second
   *  call is ignored, so one row per run is structural, not a
   *  convention call sites must keep. */
  finish(input: TelemetryEventInput): void {
    if (this.events.length > 0) return;
    const created = this.#now();
    this.events.push({
      id: `evt_${crypto.randomUUID()}`,
      created_at: created.toISOString(),
      day: utcDay(created),
      request_id: this.requestId,
      seq: 1,
      category: input.category,
      name: boundedText(input.name),
      outcome: input.outcome,
      duration_ms: Math.max(0, Math.round(input.durationMs ?? 0)),
      status_code: input.statusCode ?? null,
      error_code: input.errorCode ? boundedText(input.errorCode, 64) : null,
      actor_token_id: this.actorTokenId,
      channel_id: boundedId(input.channelId) ?? this.#aggregate.soleChannelId,
      resource_id: boundedId(input.resourceId ?? this.resourceId),
      bytes: input.bytes ?? null,
      detail: { ...this.#aggregate.detail(), ...boundedDetail(input.detail ?? {}) },
    });
  }
}

/** Stable non-cryptographic fingerprint for a SQL template. */
export function sqlFingerprint(sql: string): string {
  const normalized = sql.replace(/\s+/g, " ").trim().toLowerCase();
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function sqlVerbAndTable(sql: string): { verb: string; table: string | null } {
  const normalized = sql.replace(/\s+/g, " ").trim();
  const verb = (normalized.split(" ")[0] ?? "").toLowerCase();
  const match = normalized.match(/\b(?:from|into|update|join)\s+([a-zA-Z_][a-zA-Z0-9_]*)/i);
  return { verb, table: match?.[1]?.toLowerCase() ?? null };
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Audit is a filter, not a separate emission path: authenticated
 * mutating HTTP events. */
export function isAuditEvent(event: TelemetryEvent): boolean {
  if (event.category !== "http" || !event.actor_token_id) return false;
  const method = event.name.split(" ")[0] ?? "";
  return MUTATING_METHODS.has(method);
}

export interface TelemetryFilters {
  category?: string;
  name?: string;
  outcome?: string;
  requestId?: string;
  channelId?: string;
  audit?: boolean;
}

/** Category match across both row shapes: a pre-aggregation db or
 *  telegram row, or a request row whose detail carries those calls —
 *  so the dashboard's DB/Telegram toggles keep meaning "requests that
 *  touched the DB / Telegram" instead of going empty. */
function matchesCategory(event: TelemetryEvent, category: string): boolean {
  if (event.category === category) return true;
  if (category === "db") return typeof event.detail.db_calls === "number";
  if (category === "telegram") return typeof event.detail.telegram_calls === "number";
  return false;
}

function matchesFilters(event: TelemetryEvent, filters: TelemetryFilters): boolean {
  const checks: boolean[] = [
    !filters.category || matchesCategory(event, filters.category),
    !filters.name || event.name.toLowerCase().includes(filters.name.toLowerCase()),
    !filters.outcome || event.outcome === filters.outcome,
    !filters.requestId || event.request_id === filters.requestId,
    !filters.channelId || event.channel_id === filters.channelId,
    !filters.audit || isAuditEvent(event),
  ];
  return checks.every(Boolean);
}

export function filterEvents(
  events: TelemetryEvent[],
  filters: TelemetryFilters,
): TelemetryEvent[] {
  return events.filter((event) => matchesFilters(event, filters));
}

export interface TelemetrySummary {
  day: string;
  source: "hot" | "archive";
  total: number;
  by_category: Record<string, number>;
  by_outcome: Record<string, number>;
  http_status_classes: Record<string, number>;
  telegram_calls: number;
  telegram_errors: number;
  db_calls: number;
  audit_events: number;
  bytes: number;
  duration_ms_total: number;
  duration_ms_max: number;
}

export function summarizeEvents(
  day: string,
  source: "hot" | "archive",
  events: TelemetryEvent[],
): TelemetrySummary {
  const summary: TelemetrySummary = {
    day,
    source,
    total: events.length,
    by_category: {},
    by_outcome: {},
    http_status_classes: {},
    telegram_calls: 0,
    telegram_errors: 0,
    db_calls: 0,
    audit_events: 0,
    bytes: 0,
    duration_ms_total: 0,
    duration_ms_max: 0,
  };
  for (const event of events) {
    summary.by_category[event.category] = (summary.by_category[event.category] ?? 0) + 1;
    summary.by_outcome[event.outcome] = (summary.by_outcome[event.outcome] ?? 0) + 1;
    if (event.category === "http" && event.status_code !== null) {
      const klass = `${Math.floor(event.status_code / 100)}xx`;
      summary.http_status_classes[klass] = (summary.http_status_classes[klass] ?? 0) + 1;
    }
    // Both shapes: pre-aggregation per-call rows, and the counters on
    // a request row. A day spanning the change sums the two without
    // double-counting — old request rows carry no counters.
    const count = (key: string) =>
      typeof event.detail[key] === "number" ? (event.detail[key] as number) : 0;
    summary.db_calls += (event.category === "db" ? 1 : 0) + count("db_calls");
    summary.telegram_calls += (event.category === "telegram" ? 1 : 0) + count("telegram_calls");
    summary.telegram_errors +=
      (event.category === "telegram" && event.outcome === "error" ? 1 : 0) +
      count("telegram_errors");
    if (isAuditEvent(event)) summary.audit_events += 1;
    summary.bytes += event.bytes ?? 0;
    summary.duration_ms_total += event.duration_ms;
    summary.duration_ms_max = Math.max(summary.duration_ms_max, event.duration_ms);
  }
  return summary;
}
