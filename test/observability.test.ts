// Observability (§17): Cloudflare logs the requests, D1 keeps only
// Telegram failures that exhausted their retries. No per-request
// rows, no secrets or filenames in a log line, root-only errors, and
// a missing table (migration pending) degrades instead of breaking.

import { describe, expect, it, vi } from "vitest";
import { runCron } from "../src/cron";
import { RequestLog, pruneTelegramErrors } from "../src/observability";
import { TelegramClient } from "../src/telegram/client";
import type { TelegramAttemptEvent } from "../src/telegram/types";
import { makeMcpHarness } from "./mcp-helpers";
import { capturedLogs, logText } from "./setup";
import { postFile, setupSingle } from "./single-upload-helpers";
import { TEST_BOT_ID, TEST_BOT_TOKEN, utf8 } from "./test-context";

async function errorRows(db: D1Database): Promise<Array<Record<string, unknown>>> {
  const rows = await db.prepare("SELECT * FROM telegram_errors ORDER BY id").all();
  return rows.results as Array<Record<string, unknown>>;
}

/** Error rows flush behind the response; poll briefly for them. */
async function waitForRows(
  db: D1Database,
  atLeast: number,
): Promise<Array<Record<string, unknown>>> {
  for (let i = 0; i < 50; i++) {
    const rows = await errorRows(db);
    if (rows.length >= atLeast) return rows;
    await new Promise((r) => setTimeout(r, 10));
  }
  return errorRows(db);
}

const attempt = (over: Partial<TelegramAttemptEvent>): TelegramAttemptEvent => ({
  method: "sendDocument",
  attempt: 0,
  durationMs: 5,
  outcome: "error",
  errorKind: "transient",
  errorCode: 500,
  retryAfterSeconds: null,
  bytes: null,
  channelId: "ch_1",
  final: true,
  ...over,
});

describe("observability", () => {
  it("drops the telemetry tables and keeps one lean error table", async () => {
    const h = await makeMcpHarness();
    const tables = await h.testEnv.db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index')")
      .all<{ name: string }>();
    const names = (tables.results ?? []).map((r) => r.name);
    expect(names).toContain("telegram_errors");
    expect(names).not.toContain("telemetry_events");
    expect(names).not.toContain("telemetry_archives");
    expect(names.filter((n) => n.includes("telegram_errors"))).toEqual(["telegram_errors"]);
  });

  it("writes no D1 rows for ordinary requests; log lines are templates only", async () => {
    const h = await makeMcpHarness();
    await h.call("GET", "/healthz");
    await h.call("GET", "/api/stats?probe=query-secret", { token: h.admin });
    await h.call("GET", "/docs");
    await h.call("GET", "/no-such-path-secret");
    await h.call("GET", "/api/files/upl_secret_id", { token: h.admin });
    await new Promise((r) => setTimeout(r, 50));
    expect(await errorRows(h.testEnv.db)).toEqual([]);
    const lines = capturedLogs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => l.route)).toContain("GET /healthz");
    expect(lines.map((l) => l.route)).toContain("GET /api/files/:id");
    const stats = lines.find((l) => l.route === "GET /api/stats");
    expect(stats).toMatchObject({ status: 200, outcome: "ok", telegram_calls: 0 });
    expect(stats?.owner_id).toBeTruthy();
    expect(typeof stats?.duration_ms).toBe("number");
    for (const secret of ["query-secret", "no-such-path-secret", "upl_secret_id", h.admin]) {
      expect(logText()).not.toContain(secret);
    }
  });

  it("records a Telegram failure, and nothing for the success after it", async () => {
    const s = await setupSingle();
    s.h.testEnv.mock.failSend(TEST_BOT_ID, "permanent");
    const failed = await postFile(s, s.alice.token, "secret-name.txt", utf8("bytes"));
    expect(failed.status).toBeGreaterThanOrEqual(400);
    const rows = await waitForRows(s.h.testEnv.db, 1);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ method: "sendDocument", error_kind: "permanent" });
    expect(rows[0]?.channel_id).toBeTruthy();
    expect(JSON.stringify(rows)).not.toContain("secret-name");
    expect(JSON.stringify(rows)).not.toContain(TEST_BOT_TOKEN);
    expect(logText()).not.toContain("secret-name");

    s.h.testEnv.mock.clearSendFailure(TEST_BOT_ID);
    const before = (await errorRows(s.h.testEnv.db)).length;
    expect((await postFile(s, s.alice.token, "fine.txt", utf8("ok bytes"))).status).toBe(201);
    await new Promise((r) => setTimeout(r, 50));
    expect((await errorRows(s.h.testEnv.db)).length).toBe(before);

    const listed = await s.h.call("GET", "/api/telegram-errors", { token: s.h.admin });
    expect(listed.status).toBe(200);
    expect(listed.json.available).toBe(true);
    expect((listed.json.errors as unknown[]).length).toBe(before);
    expect((await s.h.call("GET", "/api/telegram-errors", { token: s.alice.token })).status).toBe(
      403,
    );
    expect((await s.h.call("GET", "/api/telegram-errors")).status).toBe(401);
    expect(
      (await s.h.call("GET", "/api/telegram-errors?limit=0", { token: s.h.admin })).status,
    ).toBe(400);
  });

  it("only final, non-cancelled failures earn a row, capped per request", () => {
    const log = new RequestLog("req-1");
    log.recordTelegram(attempt({ final: false })); // a retry follows
    log.recordTelegram(attempt({ errorKind: "cancelled" }));
    log.recordTelegram(attempt({ method: "deleteMessage", errorKind: "invalid_resource" }));
    log.recordTelegram(attempt({ outcome: "ok", errorKind: null }));
    expect(log.errors).toEqual([]);
    log.recordTelegram(attempt({ attempt: 3 }));
    expect(log.errors).toHaveLength(1);
    expect(log.errors[0]?.attempts).toBe(4);
    for (let i = 0; i < 30; i++) log.recordTelegram(attempt({}));
    expect(log.errors).toHaveLength(10); // one incident, not a flood
    expect(log.telegramFailures).toBe(31);
  });

  it("the real client marks only the exhausted attempt final", async () => {
    const events: TelegramAttemptEvent[] = [];
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ ok: false, error_code: 500, description: "x" }), {
          status: 500,
        }),
    );
    try {
      const client = new TelegramClient("not-a-real-token", {
        maxRetries: 1,
        observer: (e) => events.push(e),
      });
      await expect(client.getMe()).rejects.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(events.map((e) => [e.attempt, e.final])).toEqual([
      [0, false],
      [1, true],
    ]);
  });

  it("a caller-invented MCP method never lands in a log line", async () => {
    const h = await makeMcpHarness();
    await h.mcp(h.admin, "x".repeat(500));
    expect(logText()).not.toContain("xxxx");
    expect(logText()).toContain('"route":"POST /mcp"');
  });

  it("missing table: requests, cron, and the dashboard endpoint still work", async () => {
    const s = await setupSingle();
    await s.h.testEnv.db.prepare("DROP TABLE telegram_errors").run();
    const listed = await s.h.call("GET", "/api/telegram-errors", { token: s.h.admin });
    expect(listed.status).toBe(200);
    expect(listed.json).toEqual({ available: false, errors: [] });
    s.h.testEnv.mock.failSend(TEST_BOT_ID, "permanent");
    // The upload fails as Telegram failed — not as a logging crash.
    const failed = await postFile(s, s.alice.token, "a.txt", utf8("bytes"));
    expect(failed.status).toBeGreaterThanOrEqual(400);
    expect(failed.status).not.toBe(500);
    await expect(runCron(s.h.testEnv.ctx)).resolves.toBeUndefined();
    expect((await s.h.call("GET", "/healthz")).status).toBe(200);
  });

  it("cron prunes past retention and logs one line", async () => {
    const h = await makeMcpHarness();
    const insert = (created: string) =>
      h.testEnv.db
        .prepare(
          "INSERT INTO telegram_errors (created_at, method, error_kind, request_id) VALUES (?, 'getMe', 'transient', 'r')",
        )
        .bind(created)
        .run();
    await insert("2020-01-01T00:00:00.000Z");
    await insert(new Date().toISOString());
    expect(await pruneTelegramErrors(h.testEnv.ctx)).toBe(1);
    expect(await errorRows(h.testEnv.db)).toHaveLength(1);
    await runCron(h.testEnv.ctx);
    const cron = capturedLogs.map((l) => JSON.parse(l)).filter((l) => l.event === "cron");
    expect(cron).toHaveLength(1);
    expect(cron[0]).toMatchObject({ outcome: "ok" });
  });
});
