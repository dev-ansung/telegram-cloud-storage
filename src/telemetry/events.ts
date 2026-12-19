// Uniform local telemetry events (TECHNICAL.md §17).
//
// One event shape for HTTP, Telegram, DB, and system work. Events are
// buffered in memory for one request/cron run and flushed once,
// best-effort. The redaction rule is structural: callers only pass
// templates, names, fingerprints, IDs, counts, durations, and outcomes.
// Secrets, headers, query strings, bodies, DB parameter values,
// filenames, chat IDs, signed URLs, and Telegram file IDs/paths have
// no field to land in.

export type TelemetryCategory = "http" | "telegram" | "db" | "system";
export type TelemetryOutcome = "ok" | "error" | "disconnected";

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
  detail: Record<string, string | number | boolean | null>;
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
  detail?: Record<string, string | number | boolean | null>;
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
 * Bounds for anything a caller can influence (a route name built from
 * a path or an MCP method, a resource ID from a URL segment). Enforced
 * here, once, so no call site has to remember: names and detail strings
 * are truncated and stripped of control characters, and an ID that is
 * not ID-shaped is dropped rather than stored.
 */
const ID_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;

function boundedText(value: string, max = 128): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code !== undefined && code >= 0x20 && code !== 0x7f) out += ch;
    if (out.length >= max) break;
  }
  return out.slice(0, max);
}

function boundedId(value: string | null | undefined): string | null {
  return value && ID_SHAPE.test(value) ? value : null;
}

function boundedDetail(
  detail: Record<string, string | number | boolean | null>,
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(detail)) {
    out[key] = typeof value === "string" ? boundedText(value) : value;
  }
  return out;
}

/** In-memory event buffer for one HTTP request or cron run. */
export class TelemetryBuffer {
  readonly requestId: string;
  readonly events: TelemetryEvent[] = [];
  actorTokenId: string | null = null;
  routeName: string | null = null;
  resourceId: string | null = null;
  authType: string | null = null;
  scope: string | null = null;
  #seq = 0;
  readonly #now: () => Date;

  constructor(requestId: string, now: () => Date = () => new Date()) {
    this.requestId = requestId;
    this.#now = now;
  }

  record(input: TelemetryEventInput): void {
    const created = this.#now();
    this.#seq += 1;
    this.events.push({
      id: `evt_${crypto.randomUUID()}`,
      created_at: created.toISOString(),
      day: utcDay(created),
      request_id: this.requestId,
      seq: this.#seq,
      category: input.category,
      name: boundedText(input.name),
      outcome: input.outcome,
      duration_ms: Math.max(0, Math.round(input.durationMs ?? 0)),
      status_code: input.statusCode ?? null,
      error_code: input.errorCode ? boundedText(input.errorCode, 64) : null,
      actor_token_id: this.actorTokenId,
      channel_id: boundedId(input.channelId),
      resource_id: boundedId(input.resourceId ?? this.resourceId),
      bytes: input.bytes ?? null,
      detail: boundedDetail(input.detail ?? {}),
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

function matchesFilters(event: TelemetryEvent, filters: TelemetryFilters): boolean {
  const checks: boolean[] = [
    !filters.category || event.category === filters.category,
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
    if (event.category === "telegram" && event.outcome === "error") {
      summary.telegram_errors += 1;
    }
    if (event.category === "db") summary.db_calls += 1;
    if (isAuditEvent(event)) summary.audit_events += 1;
    summary.bytes += event.bytes ?? 0;
    summary.duration_ms_total += event.duration_ms;
    summary.duration_ms_max = Math.max(summary.duration_ms_max, event.duration_ms);
  }
  return summary;
}
