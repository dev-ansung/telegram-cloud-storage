// Wrapped D1 binding + telemetry persistence (TECHNICAL.md §17).
//
// Every DB call made through the app context is recorded into the
// request buffer: operation, SQL verb/table/fingerprint, parameter
// count, duration, outcome, and row counts. Parameter values are
// never read. The telemetry flush itself uses the raw binding (the
// sink), so logging a DB call cannot recursively log itself.

import { type TelemetryBuffer, sqlFingerprint, sqlVerbAndTable } from "./events";

interface StatementMeta {
  changes?: number;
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
  readonly #paramCount: number;

  constructor(raw: D1PreparedStatement, sql: string, buffer: TelemetryBuffer, paramCount = 0) {
    this.#raw = raw;
    this.sql = sql;
    this.#buffer = buffer;
    this.#paramCount = paramCount;
  }

  bind(...params: unknown[]): TelemetryStatement {
    return new TelemetryStatement(this.#raw.bind(...params), this.sql, this.#buffer, params.length);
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
          param_count: this.#paramCount,
          changes: meta.changes ?? null,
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
          param_count: this.#paramCount,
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
        param_count: this.#paramCount,
        statement_count: statementCount,
        changes: meta.changes ?? null,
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
      // One event per batch, not per statement: a batch is one D1 call
      // of (almost always) one SQL shape, and per-statement rows made
      // telemetry volume scale with chunk count for no extra signal.
      const sum = (key: keyof StatementMeta) =>
        results.reduce((n, r) => n + (r.meta?.[key] ?? 0), 0);
      statements[0]?.recordBatch(
        Date.now() - started,
        { changes: sum("changes"), rows_read: sum("rows_read"), rows_written: sum("rows_written") },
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

/** Flush buffered events once, best-effort. Never throws. */
export async function flushTelemetry(rawDb: D1Database, buffer: TelemetryBuffer): Promise<void> {
  if (buffer.events.length === 0) return;
  const events = buffer.events.splice(0, buffer.events.length);
  try {
    for (let i = 0; i < events.length; i += 100) {
      const chunk = events.slice(i, i + 100);
      await rawDb.batch(
        chunk.map((event) =>
          rawDb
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
            ),
        ),
      );
    }
  } catch {
    // Telemetry failure must never fail storage operations.
  }
}
