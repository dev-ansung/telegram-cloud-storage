// Bot registration and the smoke test, against the real API contract.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { channelName, createApi, registerBot } from "../scripts/setup/api.mjs";
import { smokeTest } from "../scripts/setup/smoke.mjs";
import { ADMIN_TOKEN, BOT_TOKEN, WORKER_URL, json, leakedText, makeCtx } from "./setup-helpers.mjs";

const BOT = { id: 42, username: "files_bot" };
const CHAT = -1001234567890;
const channel = (overrides = {}) => ({
  id: "ch_1",
  name: "files_bot",
  chat_id: String(CHAT),
  telegram_bot_id: "42",
  bot_username: "files_bot",
  enabled: true,
  ...overrides,
});

/** Instance API double; routes is (method, path, init) => Response. */
function apiCtx(routes, options = {}) {
  const calls = [];
  const ctx = makeCtx({
    state: { workerUrl: WORKER_URL },
    ...options,
    fetch: async (url, init = {}) => {
      const parsed = new URL(url);
      calls.push({ method: init.method ?? "GET", path: parsed.pathname, url: String(url), init });
      return routes(init.method ?? "GET", parsed.pathname, init, parsed);
    },
  });
  ctx.secrets.add(BOT_TOKEN);
  ctx.secrets.add(ADMIN_TOKEN);
  return { ctx, api: createApi(ctx, ADMIN_TOKEN), calls };
}

describe("bot registration", () => {
  it("creates through POST /api/channels with the real fields", async () => {
    const { ctx, api, calls } = apiCtx((method, path) => {
      if (path === "/api/channels" && method === "GET") return json({ channels: [] });
      if (path === "/api/channels") return json(channel(), 201);
      return json({ reachable: true });
    });
    const result = await registerBot(ctx, api, { bot: BOT, botToken: BOT_TOKEN, chatId: CHAT });
    expect(result.id).toBe("ch_1");
    const post = calls.find((c) => c.method === "POST");
    expect(JSON.parse(post.init.body)).toEqual({
      name: "files_bot",
      chat_id: String(CHAT),
      bot_token: BOT_TOKEN,
      enabled: true,
    });
    expect(post.init.headers.authorization).toBe(`Bearer ${ADMIN_TOKEN}`);
    expect(leakedText(ctx)).not.toContain(BOT_TOKEN);
  });

  it("reuses the same bot + channel instead of duplicating", async () => {
    const { ctx, api, calls } = apiCtx((_method, path) =>
      path === "/api/channels" ? json({ channels: [channel()] }) : json({ reachable: true }),
    );
    await registerBot(ctx, api, { bot: BOT, botToken: BOT_TOKEN, chatId: CHAT });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("reconciles an ambiguous create by re-listing", async () => {
    let listed = 0;
    const { ctx, api } = apiCtx((method, path) => {
      if (path === "/api/channels" && method === "GET") {
        return json({ channels: listed++ === 0 ? [] : [channel()] });
      }
      if (path === "/api/channels") return json({ error: { message: "boom" } }, 500);
      return json({ reachable: true });
    });
    expect((await registerBot(ctx, api, { bot: BOT, botToken: BOT_TOKEN, chatId: CHAT })).id).toBe(
      "ch_1",
    );
  });

  it("asks before enabling, and fails when the Worker cannot reach the bot", async () => {
    const disabled = apiCtx(
      (_method, path) =>
        path === "/api/channels"
          ? json({ channels: [channel({ enabled: false })] })
          : json({ reachable: true }),
      { queues: { confirm: [false] } },
    );
    await expect(
      registerBot(disabled.ctx, disabled.api, { bot: BOT, botToken: BOT_TOKEN, chatId: CHAT }),
    ).rejects.toThrow(/disabled channel cannot store/);
    const dead = apiCtx((_method, path) =>
      path === "/api/channels"
        ? json({ channels: [channel()] })
        : json({ reachable: false, error: "chat not found" }),
    );
    await expect(
      registerBot(dead.ctx, dead.api, { bot: BOT, botToken: BOT_TOKEN, chatId: CHAT }),
    ).rejects.toThrow(/cannot reach @files_bot/);
  });

  it("disambiguates a taken channel name", () => {
    expect(channelName([channel({ chat_id: "-1" })], BOT, CHAT)).toBe("files_bot-1001234567890");
  });
});

/** Transfer API double storing part bytes in memory. */
function smokeCtx({ corrupt = false, created, deleteStatus = 202 } = {}) {
  const stored = [];
  const harness = apiCtx((method, path, init) => {
    if (path === "/api/uploads") {
      return json(
        created ?? {
          upload_id: "up_1",
          status: "created",
          file_id: null,
          chunk_size: 16777216,
          total_chunks: 1,
          upload_url: `${WORKER_URL}/transfer/uploads/up_1?token=signed-cap-123456`,
        },
        201,
      );
    }
    if (path.startsWith("/transfer/uploads/")) {
      stored.push(Buffer.from(init.body));
      return json({ part_number: 0, sha256: createHash("sha256").update(init.body).digest("hex") });
    }
    if (path.endsWith("/complete")) return json({ file_id: "up_1", status: "complete" });
    if (path.endsWith("/content")) {
      const bytes = corrupt ? Buffer.from("wrong bytes") : Buffer.concat(stored);
      return new Response(bytes, { status: 200 });
    }
    if (method === "DELETE") {
      return deleteStatus === 202
        ? json({ cleanup_job_id: "job_1", status: "deleting" }, 202)
        : json({ error: { message: "already deleting" } }, deleteStatus);
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  return { ...harness, stored };
}

describe("smoke test", () => {
  it("uploads signed, downloads, compares, deletes — no leaks", async () => {
    const { ctx, api, calls } = smokeCtx();
    const test = await smokeTest(ctx, api, channel());
    expect(test).toMatchObject({ passed: true, fileId: "up_1", cleanupJobId: "job_1" });
    const create = calls.find((c) => c.path === "/api/uploads");
    expect(JSON.parse(create.init.body)).toMatchObject({
      size: 8192,
      channel: "ch_1",
      allow_failover: false,
      mime_type: "application/octet-stream",
    });
    expect(create.init.headers["idempotency-key"]).toMatch(/^tcs-setup-smoke-/);
    const put = calls.find((c) => c.method === "PUT");
    expect(put.path).toBe("/transfer/uploads/up_1/0");
    expect(put.init.headers.authorization).toBeUndefined(); // capability only
    expect(leakedText(ctx)).not.toContain("signed-cap-123456");
    expect(JSON.stringify(ctx.state)).not.toContain("signed-cap");
    // Rerun: already passed for this channel, no new transfer.
    const before = calls.length;
    await smokeTest(ctx, api, channel());
    expect(calls).toHaveLength(before);
  });

  it("keeps the test IDs and fails loudly on a hash mismatch", async () => {
    const { ctx, api, calls } = smokeCtx({ corrupt: true });
    await expect(smokeTest(ctx, api, channel())).rejects.toThrow(/NOT verified/);
    expect(ctx.state.smoke.fileId).toBe("up_1");
    expect(ctx.state.smoke.passed).toBeUndefined();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("resumes a completed replay and tolerates an already-deleting file", async () => {
    const payload = Buffer.alloc(8192, 3);
    const { ctx, api, stored } = smokeCtx({
      created: {
        upload_id: "up_1",
        status: "completed",
        file_id: "up_1",
        upload_url: null,
        total_chunks: 1,
        chunk_size: 16777216,
      },
      deleteStatus: 409,
    });
    ctx.state.smoke = {
      idempotencyKey: "k",
      filename: "t.bin",
      payloadBase64: payload.toString("base64"),
    };
    stored.push(payload); // bytes from the interrupted run
    expect((await smokeTest(ctx, api, channel())).passed).toBe(true);
  });

  it("refuses a signed URL on a foreign origin", async () => {
    const { ctx, api } = smokeCtx({
      created: {
        upload_id: "up_1",
        status: "created",
        file_id: null,
        total_chunks: 1,
        chunk_size: 1,
        upload_url: "https://evil.example/transfer/uploads/up_1?token=x12345678",
      },
    });
    await expect(smokeTest(ctx, api, channel())).rejects.toThrow(/different origin/);
  });
});
