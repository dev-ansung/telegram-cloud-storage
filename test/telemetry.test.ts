// Telemetry capture tests (TECHNICAL.md §17): one row per request
// with DB/Telegram calls aggregated into it, redaction, retry
// attempts, flush-failure isolation, and audit-as-filter semantics.
// Aggregation counters, cron rows, and pre-aggregation shapes are in
// telemetry-aggregation.test.ts.

import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/context";
import { handleRequest } from "../src/http/router";
import { type TelegramAttemptEvent, TelegramClient } from "../src/telegram/client";
import { type TelemetryEvent, filterEvents } from "../src/telemetry/events";
import {
  TEST_BOT_TOKEN,
  TEST_CHAT_ID,
  makeAdminToken,
  makeTestChannel,
  makeTestEnv,
} from "./test-context";

async function routerSetup() {
  const env = await makeTestEnv(16);
  await makeTestChannel(env.ctx);
  const token = await makeAdminToken(env.ctx);
  const waits: Promise<unknown>[] = [];
  const workerEnv: Env = {
    DB: env.db,
    SIGNING_SECRET: "test-signing-secret-0123456789abcdef",
    MASTER_ENCRYPTION_KEY: env.masterKeyB64,
    CHUNK_SIZE: "16",
  };
  const call = async (request: Request) => {
    const response = await handleRequest(request, workerEnv, {
      telegramFactory: (t, _m, options) =>
        env.mock.clientFor(t, options?.observer, options?.channelId ?? null),
      waitUntil: (p) => waits.push(p),
    });
    const text = await response
      .clone()
      .text()
      .catch(() => "");
    await Promise.all(waits.splice(0));
    return { response, text };
  };
  const events = async (): Promise<TelemetryEvent[]> => {
    const result = await env.db
      .prepare("SELECT * FROM telemetry_events ORDER BY created_at, request_id, seq")
      .all<Record<string, unknown>>();
    return (result.results ?? []).map((row) => ({
      ...(row as unknown as TelemetryEvent),
      detail: JSON.parse(String(row.detail_json)) as TelemetryEvent["detail"],
    }));
  };
  return { ...env, token, call, events };
}

describe("uniform telemetry capture", () => {
  it("writes one row per request for an upload flow, calls aggregated, redacted", async () => {
    const { token, call, events } = await routerSetup();
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const created = await call(
      new Request("https://storage.example.com/api/uploads", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ filename: "secret-name.mp4", size: 20 }),
      }),
    );
    expect(created.response.status).toBe(201);
    const upload = JSON.parse(created.text) as { upload_id: string; upload_url: string };
    const capability = new URL(upload.upload_url).searchParams.get("token") ?? "";
    expect(capability.length).toBeGreaterThan(10);
    for (const [part, bytes] of [
      [0, new Uint8Array(16).fill(1)],
      [1, new Uint8Array(4).fill(2)],
    ] as const) {
      const put = await call(
        new Request(
          `https://storage.example.com/transfer/uploads/${upload.upload_id}/${part}?token=${capability}`,
          { method: "PUT", body: bytes as BodyInit },
        ),
      );
      expect(put.response.status).toBe(200);
    }
    const completed = await call(
      new Request(`https://storage.example.com/api/uploads/${upload.upload_id}/complete`, {
        method: "POST",
        headers: auth,
        body: "{}",
      }),
    );
    expect(completed.response.status).toBe(200);

    const all = await events();
    // Four requests, four rows: the DB queries and Telegram sends
    // behind them are counters on the row, not rows of their own.
    expect(all).toHaveLength(4);
    expect(new Set(all.map((e) => e.category))).toEqual(new Set(["http"]));
    expect(new Set(all.map((e) => e.request_id)).size).toBe(4);
    expect(all.every((e) => Number(e.detail.db_calls) > 0)).toBe(true);
    const puts = all.filter((e) => e.name.startsWith("PUT /transfer/uploads/"));
    expect(puts).toHaveLength(2);
    for (const put of puts) {
      expect(Number(put.detail.telegram_calls)).toBeGreaterThanOrEqual(1);
      expect(String(put.detail.telegram_methods)).toContain("sendDocument");
      expect(put.channel_id).toBeTruthy(); // the one bot it touched
    }
    const http = all.find((e) => e.name === "POST /api/uploads");
    expect(http?.actor_token_id).toBeTruthy();

    const serialized = JSON.stringify(all);
    for (const secret of [token, capability, "secret-name.mp4", TEST_CHAT_ID, TEST_BOT_TOKEN]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain("token=");
  });

  it("writes no rows for health, OPTIONS, or unauthenticated 404s", async () => {
    const { token, call, events } = await routerSetup();
    await call(new Request("https://storage.example.com/healthz"));
    await call(new Request("https://storage.example.com/api/stats", { method: "OPTIONS" }));
    await call(new Request("https://storage.example.com/nope?token=should-not-appear"));
    // Strangers and probes must not be able to write D1 rows at will.
    expect(await events()).toEqual([]);
    // An authenticated 404 is a real client on a real route: kept.
    await call(
      new Request("https://storage.example.com/api/files/upl_missing", {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    const http = (await events()).filter((e) => e.category === "http");
    expect(http).toHaveLength(1);
    expect(http[0]?.status_code).toBe(404);
    expect(JSON.stringify(http)).not.toContain("should-not-appear");
  });

  it("flush failure never fails the request", async () => {
    const env = await makeTestEnv(16);
    const failingDb = {
      prepare: (sql: string) => env.db.prepare(sql),
      batch: async (_statements: unknown[]) => {
        throw new Error("telemetry sink down");
      },
      exec: (sql: string) => (env.db as unknown as { exec: (s: string) => void }).exec(sql),
      dump: async () => new ArrayBuffer(0),
    } as unknown as D1Database;
    const waits: Promise<unknown>[] = [];
    const response = await handleRequest(
      new Request("https://storage.example.com/healthz"),
      {
        DB: failingDb,
        SIGNING_SECRET: "test-signing-secret-0123456789abcdef",
        MASTER_ENCRYPTION_KEY: env.masterKeyB64,
      },
      { waitUntil: (p) => waits.push(p) },
    );
    expect(response.status).toBe(200);
    await response.text();
    await expect(Promise.all(waits)).resolves.toBeDefined();
  });
});

describe("telegram attempt observer", () => {
  it("reports each retry attempt and the file-bytes download", async () => {
    const attempts: TelegramAttemptEvent[] = [];
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls += 1;
        if (String(url).includes("/file/")) {
          return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        }
        if (String(url).endsWith("/getMe") && calls === 1) {
          return Response.json(
            {
              ok: false,
              error_code: 429,
              description: "slow down",
              parameters: { retry_after: 0 },
            },
            { status: 429 },
          );
        }
        if (String(url).endsWith("/getFile")) {
          return Response.json({
            ok: true,
            result: { file_id: "f1", file_unique_id: "u1", file_path: "docs/f1" },
          });
        }
        return Response.json({ ok: true, result: { id: 1, is_bot: true, first_name: "Bot" } });
      }),
    );
    try {
      const client = new TelegramClient("bot-token", {
        maxRetries: 2,
        observer: (e) => attempts.push(e),
        channelId: "ch_test",
      });
      await client.getMe();
      const bytes = await client.downloadFileBytes("f1");
      expect(bytes.length).toBe(3);
    } finally {
      vi.unstubAllGlobals();
    }
    const getMe = attempts.filter((a) => a.method === "getMe");
    expect(getMe.map((a) => [a.attempt, a.outcome, a.errorKind])).toEqual([
      [0, "error", "rate_limited"],
      [1, "ok", null],
    ]);
    expect(attempts.some((a) => a.method === "downloadFileBytes" && a.bytes === 3)).toBe(true);
    expect(JSON.stringify(attempts)).not.toContain("bot-token");
    expect(JSON.stringify(attempts)).not.toContain("docs/f1");
  });
});

describe("audit filter", () => {
  it("selects only authenticated mutating HTTP events", () => {
    const base: TelemetryEvent = {
      id: "evt_1",
      created_at: "2026-12-12T00:00:00.000Z",
      day: "2026-12-12",
      request_id: "req-1",
      seq: 1,
      category: "http",
      name: "DELETE /api/files/:id",
      outcome: "ok",
      duration_ms: 1,
      status_code: 202,
      error_code: null,
      actor_token_id: "tok_1",
      channel_id: null,
      resource_id: "file-1",
      bytes: 10,
      detail: {},
    };
    const events: TelemetryEvent[] = [
      base,
      { ...base, id: "evt_2", name: "GET /api/files" },
      { ...base, id: "evt_3", actor_token_id: null },
      { ...base, id: "evt_4", category: "db", name: "run" },
      { ...base, id: "evt_5", name: "POST /api/files/:id/download-url" },
    ];
    expect(filterEvents(events, { audit: true }).map((e) => e.id)).toEqual(["evt_1", "evt_5"]);
  });
});
