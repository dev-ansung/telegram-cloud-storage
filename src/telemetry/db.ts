// Wrapped D1 binding + telemetry persistence (TECHNICAL.md §17).
//
// Every DB call made through the app context folds into the request
// buffer's aggregate (aggregate.ts): operation, SQL
// verb/table/fingerprint, duration, outcome, and row counts, kept as
// counters plus the slowest and first-failed call — never a row per
// query. Parameter values are never read. The telemetry flush itself
// uses the raw binding (the sink), so logging a DB call cannot
// recursively log itself.

import { type TelemetryBuffer, sqlFingerprint, sqlVerbAndTable } from "./events";

interface StatementMeta {
  rows_read?: number;
  rows_written?: number;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "db_error";
}

class TelemetryStatement {
  readonly sql: string;
  readonly #raw: D1PreparedStatement;
  readonly #buffer: TelemetryBuffer;

  constructor(raw: D1PreparedStatement, sql: string, buffer: TelemetryBuffer) {
    this.#raw = raw;
    this.sql = sql;
    this.#buffer = buffer;
  }

  bind(...params: unknown[]): TelemetryStatement {
    return new TelemetryStatement(this.#raw.bind(...params), this.sql, this.#buffer);
  }

  async #record<T>(
    operation: string,
    run: () => Promise<T>,
    metaOf: (result: T) => StatementMeta,
  ): Promise<T> {
    const started = Date.now();
    try {
      const result = await run();
      const meta = metaOf(result);
      const { verb, table } = sqlVerbAndTable(this.sql);
      this.#buffer.record({
        category: "db",
        name: operation,
        outcome: "ok",
        durationMs: Date.now() - started,
        detail: {
          verb,
          table,
          fingerprint: sqlFingerprint(this.sql),
          rows_read: meta.rows_read ?? null,
          rows_written: meta.rows_written ?? null,
        },
      });
      return result;
    } catch (error) {
      const { verb, table } = sqlVerbAndTable(this.sql);
      this.#buffer.record({
        category: "db",
        name: operation,
        outcome: "error",
        durationMs: Date.now() - started,
        errorCode: errorCode(error),
        detail: {
          verb,
          table,
          fingerprint: sqlFingerprint(this.sql),
        },
      });
      throw error;
    }
  }

  first<T>(column?: string): Promise<T | null> {
    return this.#record(
      "first",
      () => (column ? this.#raw.first<T>(column) : this.#raw.first<T>()),
      () => ({}),
    );
  }

  all<T>(): Promise<D1Result<T>> {
    return this.#record(
      "all",
      () => this.#raw.all<T>(),
      (r) => r.meta ?? {},
    );
  }

  run(): Promise<D1Result> {
    return this.#record(
      "run",
      () => this.#raw.run(),
      (r) => r.meta ?? {},
    );
  }

  raw<T>(): Promise<T[]> {
    return this.#record(
      "raw",
      () => this.#raw.raw<T>(),
      () => ({}),
    );
  }

  /** Raw statement for D1 batch(); the wrapper records after batch. */
  get rawStatement(): D1PreparedStatement {
    return this.#raw;
  }

  recordBatch(
    durationMs: number,
    meta: StatementMeta,
    statementCount: number,
    error?: unknown,
  ): void {
    const { verb, table } = sqlVerbAndTable(this.sql);
    this.#buffer.record({
      category: "db",
      name: "batch",
      outcome: error ? "error" : "ok",
      durationMs,
      errorCode: error ? errorCode(error) : null,
      detail: {
        verb,
        table,
        fingerprint: sqlFingerprint(this.sql),
        statement_count: statementCount,
        rows_read: meta.rows_read ?? null,
        rows_written: meta.rows_written ?? null,
      },
    });
  }
}

class TelemetryDb {
  readonly #raw: D1Database;
  readonly #buffer: TelemetryBuffer;

  constructor(raw: D1Database, buffer: TelemetryBuffer) {
    this.#raw = raw;
    this.#buffer = buffer;
  }

  prepare(sql: string): TelemetryStatement {
    return new TelemetryStatement(this.#raw.prepare(sql), sql, this.#buffer);
  }

  async batch(statements: TelemetryStatement[]): Promise<D1Result[]> {
    const started = Date.now();
    try {
      const results = await this.#raw.batch(statements.map((s) => s.rawStatement));
      // One call per batch, not per statement: a batch is one D1 call
      // of (almost always) one SQL shape; the statement count rides
      // along in the aggregate.
      const sum = (key: keyof StatementMeta) =>
        results.reduce((n, r) => n + (r.meta?.[key] ?? 0), 0);
      statements[0]?.recordBatch(
        Date.now() - started,
        { rows_read: sum("rows_read"), rows_written: sum("rows_written") },
        statements.length,
      );
      return results;
    } catch (error) {
      statements[0]?.recordBatch(Date.now() - started, {}, statements.length, error);
      throw error;
    }
  }

  async exec(sql: string): Promise<D1ExecResult> {
    const started = Date.now();
    try {
      const result = await this.#raw.exec(sql);
      this.#buffer.record({
        category: "db",
        name: "exec",
        outcome: "ok",
        durationMs: Date.now() - started,
        detail: { fingerprint: sqlFingerprint(sql), count: result.count },
      });
      return result;
    } catch (error) {
      this.#buffer.record({
        category: "db",
        name: "exec",
        outcome: "error",
        durationMs: Date.now() - started,
        errorCode: errorCode(error),
        detail: { fingerprint: sqlFingerprint(sql) },
      });
      throw error;
    }
  }

  dump(): Promise<ArrayBuffer> {
    return this.#raw.dump();
  }
}

/** Wrap the D1 binding so every call through the app context is logged. */
export function wrapDb(raw: D1Database, buffer: TelemetryBuffer): D1Database {
  return new TelemetryDb(raw, buffer) as unknown as D1Database;
}

const INSERT_SQL = `INSERT INTO telemetry_events
  (id, created_at, day, request_id, seq, category, name, outcome,
   duration_ms, status_code, error_code, actor_token_id, channel_id,
   resource_id, bytes, detail_json)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** Flush the run's single row, if it has one, best-effort. Never throws. */
export async function flushTelemetry(rawDb: D1Database, buffer: TelemetryBuffer): Promise<void> {
  const event = buffer.drain();
  if (!event) return;
  try {
    await rawDb
      .prepare(INSERT_SQL)
      .bind(
        event.id,
        event.created_at,
        event.day,
        event.request_id,
        event.seq,
        event.category,
        event.name,
        event.outcome,
        event.duration_ms,
        event.status_code,
        event.error_code,
        event.actor_token_id,
        event.channel_id,
        event.resource_id,
        event.bytes,
        JSON.stringify(event.detail),
      )
      .run();
  } catch {
    // Telemetry failure must never fail storage operations.
  }
}
