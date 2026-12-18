// Download cancellation (#4) and bounded range metadata (#6): a
// cancelled stream aborts in-flight/prefetched Telegram reads and
// backoff waits without retry, failover, or enqueueing; a range read
// queries only the chunk rows it touches.

import { afterEach, describe, expect, it, vi } from "vitest";
import { CancelledError } from "../src/cancellation";
import { listFileChunks } from "../src/db/repositories";
import { createChannel } from "../src/pool/service";
import { serveDownload } from "../src/storage/download-service";
import { completeUpload, createUpload } from "../src/storage/upload-service";
import { TelegramClient, TelegramError } from "../src/telegram/client";
import { TEST_CHAT_ID, makeTestEnv, uploadBuffer, utf8 } from "./test-context";

type Env = Awaited<ReturnType<typeof makeTestEnv>>;

async function makeBots(env: Env, count: number) {
  const bots = [];
  for (let i = 0; i < count; i++) {
    const botId = 4001 + i;
    const token = `mock-abort-token-${i + 1}`;
    env.mock.registerBot(token, { id: botId, username: `abort_bot_${i + 1}` });
    env.mock.registerChannel(TEST_CHAT_ID, botId);
    const channel = await createChannel(env.ctx, {
      name: `abort-bot-${i + 1}`,
      chat_id: TEST_CHAT_ID,
      bot_token: token,
    });
    bots.push({ botId, name: channel.name });
  }
  return bots;
}

async function uploadPinned(env: Env, name: string, data: Uint8Array): Promise<string> {
  const info = await createUpload(env.ctx, { filename: "a.bin", size: data.length, channel: name });
  await uploadBuffer(env.ctx, info.upload_id, data, 16);
  return (await completeUpload(env.ctx, info.upload_id)).file_id;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await delay(5);
  expect(check()).toBe(true);
}

/** Wrap the factory so chosen downloads block until their signal aborts. */
function blockDownloads(env: Env, shouldBlock: (fileId: string) => boolean) {
  const state = { calls: [] as string[], signals: [] as AbortSignal[] };
  const original = env.ctx.telegramFactory;
  env.ctx.telegramFactory = (token, max, options) => {
    const client = original(token, max, options);
    return {
      ...client,
      downloadFileBytes: (fileId: string, signal?: AbortSignal) => {
        state.calls.push(fileId);
        if (signal) state.signals.push(signal);
        if (!shouldBlock(fileId)) return client.downloadFileBytes(fileId, signal);
        return new Promise<Uint8Array>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("AbortError")), {
            once: true,
          });
        });
      },
    };
  };
  return state;
}

describe("download stream cancellation (#4)", () => {
  it("cancel while a read is blocked aborts it, enqueues nothing, no failover", async () => {
    const env = await makeTestEnv(16);
    const [owner] = await makeBots(env, 2);
    const fileId = await uploadPinned(env, owner?.name as string, utf8("x".repeat(48)));
    const state = blockDownloads(env, () => true);
    const reader = (await serveDownload(env.ctx, fileId, null, "GET")).body?.getReader();
    const reading = reader?.read();
    await until(() => state.calls.length === 1);
    await reader?.cancel();
    expect(state.signals[0]?.aborted).toBe(true);
    expect((await reading)?.done).toBe(true);
    await delay(50);
    expect(state.calls).toHaveLength(1);
    expect(env.mock.forwardCalls).toHaveLength(0);
  });

  it("cancel during prefetch stops the prefetched chunk and all further work", async () => {
    const env = await makeTestEnv(16);
    const [owner] = await makeBots(env, 2);
    const data = utf8("0123456789abcdef".repeat(4));
    const fileId = await uploadPinned(env, owner?.name as string, data);
    const chunks = await listFileChunks(env.ctx.db, fileId);
    const second = chunks[1]?.telegram_file_id;
    const state = blockDownloads(env, (id) => id === second);
    const reader = (await serveDownload(env.ctx, fileId, null, "GET")).body?.getReader();
    const first = await reader?.read();
    expect(Buffer.from(first?.value ?? []).toString()).toBe("0123456789abcdef");
    await until(() => state.calls.length === 2);
    await reader?.cancel();
    expect(state.signals[1]?.aborted).toBe(true);
    await delay(50);
    expect(state.calls).toHaveLength(2);
    expect(env.mock.forwardCalls).toHaveLength(0);
  });

  it("cancel during retry backoff prevents the retry and failover", async () => {
    const env = await makeTestEnv(16);
    const [owner] = await makeBots(env, 2);
    const fileId = await uploadPinned(env, owner?.name as string, utf8("y".repeat(16)));
    env.mock.failDownload(owner?.botId as number, "transient");
    const state = blockDownloads(env, () => false);
    const reader = (await serveDownload(env.ctx, fileId, null, "GET")).body?.getReader();
    const reading = reader?.read();
    await until(() => state.calls.length === 1);
    await reader?.cancel(); // inside the 200 ms own-bot backoff
    expect((await reading)?.done).toBe(true);
    await delay(350);
    expect(state.calls).toHaveLength(1);
    expect(env.mock.forwardCalls).toHaveLength(0);
  });

  it("cancel during sibling retrieval still deletes the known forwarded copy", async () => {
    const env = await makeTestEnv(16);
    const [owner] = await makeBots(env, 2);
    const fileId = await uploadPinned(env, owner?.name as string, utf8("z".repeat(16)));
    env.mock.failDownload(owner?.botId as number, "authentication");
    // Own bot throws at once; the sibling's fresh file_id blocks.
    const chunks = await listFileChunks(env.ctx.db, fileId);
    const state = blockDownloads(env, (id) => id !== chunks[0]?.telegram_file_id);
    const reader = (await serveDownload(env.ctx, fileId, null, "GET")).body?.getReader();
    const reading = reader?.read();
    await until(() => state.calls.length === 2);
    await reader?.cancel();
    expect((await reading)?.done).toBe(true);
    await until(() => env.mock.deleteCalls.length === 1);
    expect(env.mock.forwardCalls).toHaveLength(1);
  });
});

describe("Telegram client cancellation vs timeout (#4)", () => {
  afterEach(() => vi.unstubAllGlobals());

  function hangingFetch() {
    const state = { calls: 0 };
    vi.stubGlobal("fetch", (_url: unknown, init?: { signal?: AbortSignal }) => {
      state.calls += 1;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("AbortError")), {
          once: true,
        });
      });
    });
    return state;
  }

  it("an ordinary timeout stays transient and retries", async () => {
    const state = hangingFetch();
    const client = new TelegramClient("mock-token", { maxRetries: 1, requestTimeoutMs: 20 });
    await expect(client.getFile("f")).rejects.toMatchObject({ kind: "transient" });
    expect(state.calls).toBe(2);
  });

  it("caller cancellation is terminal, not a bot failure", async () => {
    const state = hangingFetch();
    const client = new TelegramClient("mock-token", { maxRetries: 3, requestTimeoutMs: 10_000 });
    const abort = new AbortController();
    const pending = client.getFile("f", abort.signal);
    await until(() => state.calls === 1);
    abort.abort();
    await expect(pending).rejects.toBeInstanceOf(CancelledError);
    await expect(pending).rejects.not.toBeInstanceOf(TelegramError);
    expect(state.calls).toBe(1);
  });
});

/** Record row counts of every file_chunks query the service makes. */
function instrumentChunks(env: Env): number[] {
  const counts: number[] = [];
  const raw = env.ctx.db;
  env.ctx.db = {
    prepare: (sql: string) => {
      const stmt = raw.prepare(sql);
      const wrapped = {
        bind: (...params: unknown[]) => {
          stmt.bind(...params);
          return wrapped;
        },
        first: () => stmt.first(),
        run: () => stmt.run(),
        all: async () => {
          const result = await stmt.all();
          if (sql.includes("FROM file_chunks")) counts.push(result.results.length);
          return result;
        },
      };
      return wrapped;
    },
    batch: (statements: never[]) => raw.batch(statements),
  } as unknown as D1Database;
  return counts;
}

describe("bounded range chunk metadata (#6)", () => {
  async function setup() {
    const env = await makeTestEnv(16);
    const [owner] = await makeBots(env, 1);
    const data = new Uint8Array(155).map((_, i) => i % 251); // 10 chunks, short final
    const fileId = await uploadPinned(env, owner?.name as string, data);
    return { env, data, fileId, counts: instrumentChunks(env) };
  }
  const bytes = async (r: Response) => new Uint8Array(await r.arrayBuffer());

  it("queries only intersecting rows and returns exact range bytes/headers", async () => {
    const { env, data, fileId, counts } = await setup();
    const eof = await serveDownload(env.ctx, fileId, "bytes=154-154", "GET");
    expect(counts).toEqual([1]);
    expect(eof.status).toBe(206);
    expect(eof.headers.get("Content-Range")).toBe("bytes 154-154/155");
    expect(await bytes(eof)).toEqual(data.slice(154));

    counts.length = 0;
    const cross = await serveDownload(env.ctx, fileId, "bytes=15-16", "GET");
    expect(counts).toEqual([2]);
    expect(await bytes(cross)).toEqual(data.slice(15, 17));

    for (const [range, start, end] of [
      ["bytes=50-70", 50, 71],
      ["bytes=-5", 150, 155],
      ["bytes=144-", 144, 155],
    ] as const) {
      const r = await serveDownload(env.ctx, fileId, range, "GET");
      expect(r.status).toBe(206);
      expect(r.headers.get("Content-Length")).toBe(String(end - start));
      expect(await bytes(r)).toEqual(data.slice(start, end));
    }
    const head = await serveDownload(env.ctx, fileId, "bytes=16-31", "HEAD");
    expect(head.status).toBe(206);
    expect(head.body).toBeNull();
    const bad = await serveDownload(env.ctx, fileId, "bytes=155-", "GET");
    expect(bad.status).toBe(416);
    expect(bad.headers.get("Content-Range")).toBe("bytes */155");
    expect(await bytes(await serveDownload(env.ctx, fileId, null, "GET"))).toEqual(data);
  });

  it("missing requested chunk fails before streaming; other ranges still work", async () => {
    const { env, data, fileId } = await setup();
    await env.db
      .prepare("DELETE FROM file_chunks WHERE file_id = ? AND part_number = 5")
      .bind(fileId)
      .run();
    await expect(serveDownload(env.ctx, fileId, "bytes=80-95", "GET")).rejects.toThrow(
      "chunk map is incomplete",
    );
    await expect(serveDownload(env.ctx, fileId, null, "GET")).rejects.toThrow(
      "chunk map is incomplete",
    );
    const ok = await serveDownload(env.ctx, fileId, "bytes=0-15", "GET");
    expect(await bytes(ok)).toEqual(data.slice(0, 16));
  });
});
