// Telemetry write budget tests (TECHNICAL.md §17): at most one row
// per request however many DB/Telegram calls it made, errors still
// visible on that row, cron rows only for work or failure, and
// pre-aggregation per-call rows (hot days and archives written by the
// old shape) still filtering and summarizing.

import { describe, expect, it } from "vitest";
import { runCron } from "../src/cron";
import {
  TelemetryBuffer,
  type TelemetryEvent,
  filterEvents,
  summarizeEvents,
} from "../src/telemetry/events";
import { makeTestEnv } from "./test-context";

describe("one row per request", () => {
  it("folds many DB/Telegram calls and their errors into the request row", () => {
    const buffer = new TelemetryBuffer("req-1");
    for (let i = 0; i < 50; i++) {
      buffer.record({
        category: "db",
        name: "all",
        outcome: "ok",
        durationMs: i === 7 ? 90 : 2,
        detail: {
          verb: "select",
          table: i === 7 ? "file_chunks" : "files",
          fingerprint: i === 7 ? "slow1234" : "fast1234",
          rows_read: 3,
          rows_written: 0,
        },
      });
    }
    buffer.record({
      category: "db",
      name: "run",
      outcome: "error",
      durationMs: 5,
      errorCode: "Error",
      detail: { verb: "update", table: "files", fingerprint: "bad12345" },
    });
    buffer.record({
      category: "telegram",
      name: "sendDocument",
      outcome: "error",
      durationMs: 40,
      statusCode: 429,
      errorCode: "rate_limited",
      channelId: "ch_1",
      detail: { attempt: 0, retry_after_seconds: 3 },
    });
    for (let i = 0; i < 9; i++) {
      buffer.record({
        category: "telegram",
        name: "sendDocument",
        outcome: "ok",
        durationMs: 10,
        channelId: "ch_1",
        bytes: 100,
        detail: { attempt: 1, retry_after_seconds: null },
      });
    }
    buffer.record({
      category: "system",
      name: "telemetry_archive",
      outcome: "ok",
      durationMs: 12,
      resourceId: "file_1",
      bytes: 500,
      detail: { day: "2026-12-20", row_count: 42 },
    });
    expect(buffer.events).toHaveLength(0);

    buffer.finish({
      category: "http",
      name: "PUT /transfer/uploads/:id/:part",
      outcome: "ok",
      durationMs: 300,
      statusCode: 200,
      detail: { auth: "signed" },
    });
    // A second finish cannot make a second row.
    buffer.finish({ category: "http", name: "GET /again", outcome: "ok" });

    expect(buffer.events).toHaveLength(1);
    const row = buffer.events[0];
    expect(row?.channel_id).toBe("ch_1"); // the one bot touched
    expect(row?.detail).toMatchObject({
      auth: "signed",
      db_calls: 51,
      db_max_ms: 90,
      db_slowest: "select file_chunks slow1234",
      db_rows_read: 150,
      db_errors: 1,
      db_error_code: "Error",
      db_error_call: "update files bad12345",
      telegram_calls: 10,
      telegram_methods: "sendDocument x10",
      telegram_bytes: 900,
      telegram_retry_after_seconds: 3,
      telegram_errors: 1,
      telegram_error_code: "rate_limited",
      telegram_error_method: "sendDocument",
      telegram_error_status: 429,
      telemetry_archive_outcome: "ok",
      telemetry_archive_day: "2026-12-20",
      telemetry_archive_row_count: 42,
      telemetry_archive_resource_id: "file_1",
    });
    // The request succeeded, but the call errors are on its row — and
    // the dashboard's DB/Telegram filters find it.
    expect(row?.outcome).toBe("ok");
    expect(filterEvents(buffer.events, { category: "telegram" })).toHaveLength(1);
    expect(filterEvents(buffer.events, { category: "db" })).toHaveLength(1);
    expect(filterEvents(buffer.events, { category: "system" })).toHaveLength(0);
  });

  it("leaves channel_id null when a request spanned bots", () => {
    const buffer = new TelemetryBuffer("req-2");
    for (const channelId of ["ch_1", "ch_2"]) {
      buffer.record({
        category: "telegram",
        name: "getFile",
        outcome: "ok",
        durationMs: 1,
        channelId,
      });
    }
    buffer.finish({ category: "http", name: "GET /transfer/files/:id", outcome: "ok" });
    expect(buffer.events[0]?.channel_id).toBeNull();
    expect(buffer.events[0]?.detail.telegram_channels).toBe(2);
  });
});

function oldEvent(partial: Partial<TelemetryEvent>): TelemetryEvent {
  return {
    id: "evt_old",
    created_at: "2026-12-20T00:00:00.000Z",
    day: "2026-12-20",
    request_id: "req-old",
    seq: 1,
    category: "http",
    name: "GET /api/files",
    outcome: "ok",
    duration_ms: 10,
    status_code: 200,
    error_code: null,
    actor_token_id: "tok_1",
    channel_id: null,
    resource_id: null,
    bytes: 100,
    detail: {},
    ...partial,
  };
}

describe("pre-aggregation rows", () => {
  it("summarizes per-call rows, aggregated rows, and a day spanning both", () => {
    const oldDay = [
      oldEvent({ id: "h1" }),
      oldEvent({ id: "d1", category: "db", name: "all", status_code: null, bytes: null }),
      oldEvent({ id: "d2", category: "db", name: "first", status_code: null, bytes: null }),
      oldEvent({
        id: "t1",
        category: "telegram",
        name: "getFile",
        outcome: "error",
        status_code: 429,
        bytes: null,
      }),
      oldEvent({ id: "t2", category: "telegram", name: "getFile", status_code: null }),
    ];
    const oldSummary = summarizeEvents("2026-12-20", "archive", oldDay);
    expect(oldSummary).toMatchObject({
      total: 5,
      db_calls: 2,
      telegram_calls: 2,
      telegram_errors: 1,
    });
    expect(filterEvents(oldDay, { category: "db" }).map((e) => e.id)).toEqual(["d1", "d2"]);

    const newRow = oldEvent({
      id: "h2",
      name: "DELETE /api/files/:id",
      detail: { db_calls: 8, telegram_calls: 3, telegram_errors: 1 },
    });
    const mixed = summarizeEvents("2026-12-21", "hot", [...oldDay, newRow]);
    expect(mixed).toMatchObject({
      total: 6,
      db_calls: 10,
      telegram_calls: 5,
      telegram_errors: 2,
      audit_events: 1, // audit still reads the request row alone
    });
  });
});

async function cronRows(db: D1Database) {
  const result = await db
    .prepare("SELECT name, outcome, error_code, detail_json FROM telemetry_events ORDER BY seq, id")
    .all<{ name: string; outcome: string; error_code: string | null; detail_json: string }>();
  return (result.results ?? []).map((r) => ({
    ...r,
    detail: JSON.parse(r.detail_json) as Record<string, unknown>,
  }));
}

async function seedExpiredAlias(db: D1Database): Promise<void> {
  await db
    .prepare(
      `INSERT INTO share_aliases
        (alias, type, owner_id, file_id, created_at, expires_at)
       VALUES ('old-name', 'download', 'owner_default', 'file_1', ?, ?)`,
    )
    .bind("2026-12-19T00:00:00.000Z", "2026-12-20T00:00:00.000Z")
    .run();
}

describe("cron telemetry", () => {
  it("writes one row for work, nothing for a no-op run", async () => {
    const env = await makeTestEnv(16);
    env.ctx.now = () => new Date("2026-12-21T12:00:00.000Z");
    await seedExpiredAlias(env.db);

    await runCron(env.ctx);
    const rows = await cronRows(env.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "cron", outcome: "ok" });
    // The alias retention and yesterday's (empty) archive manifest,
    // with the run's DB calls as counters on the same row.
    expect(rows[0]?.detail.expired_aliases).toBe(1);
    expect(rows[0]?.detail.archived_day).toBe("2026-12-20");
    expect(Number(rows[0]?.detail.db_calls)).toBeGreaterThan(0);

    // The other 287 runs of the day: nothing due, nothing written.
    await runCron(env.ctx);
    await runCron(env.ctx);
    expect(await cronRows(env.db)).toHaveLength(1);
  });

  it("writes one error row for a failed run, naming work that landed", async () => {
    const env = await makeTestEnv(16);
    env.ctx.now = () => new Date("2026-12-21T12:00:00.000Z");
    await seedExpiredAlias(env.db);
    await env.db.prepare("DROP TABLE telemetry_archives").run();

    await expect(runCron(env.ctx)).rejects.toThrow();
    const rows = await cronRows(env.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe("error");
    expect(rows[0]?.error_code).toBeTruthy();
    expect(rows[0]?.detail.expired_aliases).toBe(1);
  });
});
