// Observability (§17): Cloudflare logs the requests, D1 keeps only
// Telegram failures that exhausted their retries. No per-request
// rows, no secrets or filenames in a log line, root-only errors, and
// a missing table (migration pending) degrades instead of breaking.

import { describe, expect, it, vi } from "vitest";
import { runCron } from "../src/cron";
import {
  RequestLog,
  flushTelegramErrors,
  pruneTelegramErrors,
  withRequestLog,
} from "../src/observability";
import { TelegramClient } from "../src/telegram/client";
import { isMessageToDeleteNotFound } from "../src/telegram/errors";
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
    log.recordTelegram(
      attempt({
        method: "deleteMessage",
        errorKind: "invalid_resource",
        detail: "message_to_delete_not_found",
      }),
    );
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

  it("only the exact already-absent delete answer is a no-op", async () => {
    expect(isMessageToDeleteNotFound(400, "Bad Request: message to delete not found")).toBe(true);
    expect(isMessageToDeleteNotFound(400, "message to delete not found")).toBe(true);
    for (const [code, text] of [
      [400, "Bad Request: message can't be deleted"],
      [400, "Bad Request: chat not found"],
      [400, "Bad Request: not enough rights to delete a message"],
      [400, "Bad Request: message not found"],
      [400, "Bad Request: message to delete not found (extra)"],
      [404, "Bad Request: message to delete not found"],
      [400, undefined],
    ] as const) {
      expect(isMessageToDeleteNotFound(code, text)).toBe(false);
    }
    // Through the real client: already-absent returns false and earns
    // no error row; a refusal throws and does.
    const cases = [
      ["Bad Request: message to delete not found", false],
      ["Bad Request: message can't be deleted", true],
      ["Bad Request: chat not found", true],
    ] as const;
    for (const [description, throws] of cases) {
      const log = new RequestLog("req-del");
      vi.stubGlobal(
        "fetch",
        async () =>
          new Response(JSON.stringify({ ok: false, error_code: 400, description }), {
            status: 400,
          }),
      );
      try {
        const client = new TelegramClient("not-a-real-token", {
          observer: (e) => log.recordTelegram(e),
        });
        if (throws) await expect(client.deleteMessage("-1", 7)).rejects.toThrow();
        else expect(await client.deleteMessage("-1", 7)).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
      expect(log.errors).toHaveLength(throws ? 1 : 0);
      if (throws) expect(log.errors[0]).toMatchObject({ method: "deleteMessage", errorCode: 400 });
    }
  });

  it("failed error persistence warns once, stable fields only", async () => {
    const h = await makeMcpHarness();
    const ctx = h.testEnv.ctx;
    ctx.log.recordTelegram(attempt({}));
    ctx.log.recordTelegram(attempt({}));
    await ctx.db.prepare("DROP TABLE telegram_errors").run();
    await flushTelegramErrors(ctx);
    const warnings = capturedLogs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.event === "telegram_errors_persistence_failed");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ reason: "missing_table", rows_dropped: 2 });
    expect(JSON.stringify(warnings)).not.toMatch(/INSERT|no such|sqlite/i);
    // A non-missing-table failure is a different, still stable reason.
    ctx.log.recordTelegram(attempt({}));
    const brokenDb = {
      prepare: () => ({ bind: () => ({}) }),
      batch: async () => {
        throw new Error("D1 secret-sql-text");
      },
    };
    await flushTelegramErrors({ ...ctx, db: brokenDb as unknown as D1Database });
    const all = capturedLogs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(all.at(-1)).toMatchObject({ reason: "write_failed", rows_dropped: 1 });
    expect(logText()).not.toContain("secret-sql-text");
  });

  it("unhandled and stream errors reach logs and platform generic", async () => {
    const h = await makeMcpHarness();
    const ctx = h.testEnv.ctx;
    const secret = "sleepy-blue-panda-secret";
    const failed = await withRequestLog(
      ctx,
      new Request(`https://x.test/s/${secret}?filename=${secret}.txt`),
      "req-x",
      async () => {
        throw new Error(`boom ${secret}`);
      },
    );
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain(secret);

    const streamed = await withRequestLog(
      ctx,
      new Request(`https://x.test/s/${secret}`),
      "req-y",
      async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error(`upstream ${secret}`));
            },
          }),
        ),
    );
    await expect(streamed.text()).rejects.toThrow("response stream failed");
    expect(logText()).not.toContain(secret);
  });

  it("a refused delete is unavailable in cleanup, never deleted", async () => {
    const s = await setupSingle();
    const up = await postFile(s, s.alice.token, "a.txt", utf8("bytes"));
    expect(up.status).toBe(201);
    s.h.testEnv.mock.failDelete(TEST_BOT_ID, "invalid_resource");
    expect(
      (await s.h.call("DELETE", `/api/files/${up.json.file_id}`, { token: s.alice.token })).status,
    ).toBeLessThan(300);
    await runCron(s.h.testEnv.ctx);
    const items = await s.h.testEnv.db
      .prepare("SELECT status, last_error_code FROM cleanup_job_items")
      .all<{ status: string; last_error_code: string | null }>();
    expect(items.results).toEqual([{ status: "unavailable", last_error_code: "invalid_resource" }]);
    expect(s.h.testEnv.mock.messageCount()).toBeGreaterThan(0);
    expect((await errorRows(s.h.testEnv.db)).some((r) => r.method === "deleteMessage")).toBe(true);
  });
});
