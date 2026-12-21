// Per-invocation limits (TECHNICAL.md §10.2, DESIGN.md §12): a cron
// backlog must fit the free plan's 50 D1 queries and 50 external
// subrequests in one invocation, downloads must not re-read bot rows
// per chunk, and Telegram's retry_after is never retried inside.

import { describe, expect, it, vi } from "vitest";
import { runCron } from "../src/cron";
import {
  FREE_D1_QUERIES_PER_INVOCATION,
  FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION,
  InvocationBudget,
  countedDb,
} from "../src/invocation-budget";
import { processDueCleanupJobs } from "../src/storage/cleanup-service";
import { serveDownload } from "../src/storage/download-service";
import { deleteFile } from "../src/storage/file-service";
import { completeUpload, createUpload } from "../src/storage/upload-service";
import { TelegramClient } from "../src/telegram/client";
import type { TelegramAttemptEvent } from "../src/telegram/types";
import {
  TEST_BOT_ID,
  type TestEnv,
  makeTestChannel,
  makeTestEnv,
  uploadBuffer,
} from "./test-context";

function chunked(chunks: number): Uint8Array {
  const out = new Uint8Array(chunks * 16);
  for (let i = 0; i < chunks; i++) out.fill((i % 250) + 1, i * 16, (i + 1) * 16);
  return out;
}

async function store(env: TestEnv, chunks: number): Promise<string> {
  const data = chunked(chunks);
  const info = await createUpload(env.ctx, { filename: "many.bin", size: data.length });
  await uploadBuffer(env.ctx, info.upload_id, data, 16);
  await completeUpload(env.ctx, info.upload_id);
  return info.upload_id;
}

describe("cron invocation budget", () => {
  it("a cleanup backlog plus the whole cron tail stays under both free limits", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const id = await store(env, 60);
    await deleteFile(env.ctx, id);
    // Expired sessions compete for the same invocation: reclaim lists
    // up to 100 and used to batch every one after cleanup.
    for (let i = 0; i < 20; i++) {
      await createUpload(env.ctx, { filename: `old${i}.bin`, size: 16 });
    }
    await env.db
      .prepare(
        "UPDATE upload_sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE status IN ('created','uploading')",
      )
      .run();

    const counter = new InvocationBudget(env.ctx.log.telegramCalls);
    const ctx = { ...env.ctx, db: countedDb(env.db, counter) };
    await runCron(ctx);
    expect(counter.d1Used).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
    expect(counter.externalUsed(env.ctx.log.telegramCalls)).toBeLessThanOrEqual(
      FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION,
    );
    expect(env.mock.deleteCalls.length).toBeGreaterThan(0);

    // The backlog is still there and the next run keeps draining it,
    // also inside the limit — budget, not failure.
    await env.db.prepare("UPDATE cleanup_jobs SET available_at = '2000-01-01T00:00:00.000Z'").run();
    const before = env.mock.deleteCalls.length;
    const second = new InvocationBudget(env.ctx.log.telegramCalls);
    await runCron({ ...env.ctx, db: countedDb(env.db, second) });
    expect(second.d1Used).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
    expect(env.mock.deleteCalls.length).toBeGreaterThan(before);
  });

  it("counts one batch as one query, however many statements", async () => {
    const env = await makeTestEnv(16);
    const counter = new InvocationBudget();
    const db = countedDb(env.db, counter);
    await db.batch([db.prepare("SELECT 1"), db.prepare("SELECT 2"), db.prepare("SELECT 3")]);
    await db.prepare("SELECT 1").first();
    expect(counter.d1Used).toBe(2);
  });
});

describe("download bot cache", () => {
  it("D1 queries do not grow with chunk count on the happy path", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const id = await store(env, 30);
    const counter = new InvocationBudget();
    const ctx = { ...env.ctx, db: countedDb(env.db, counter) };
    const response = await serveDownload(ctx, id, null, "GET");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes.length).toBe(30 * 16);
    // File + chunk map + one channel + one credential. Was 2 + 2/chunk.
    expect(counter.d1Used).toBeLessThanOrEqual(6);
  });
});

describe("retry_after", () => {
  it("a long retry_after surfaces at once, never capped and retried early", async () => {
    const events: TelegramAttemptEvent[] = [];
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: "Too Many Requests",
            parameters: { retry_after: 3600 },
          }),
          { status: 429 },
        );
      }),
    );
    try {
      const client = new TelegramClient("token", {
        maxRetries: 3,
        observer: (e) => events.push(e),
      });
      await expect(client.getMe()).rejects.toMatchObject({
        kind: "rate_limited",
        retryAfterSeconds: 3600,
      });
      expect(calls).toBe(1); // not 4 attempts 60 s apart
      expect(events[0]?.final).toBe(true); // so it earns an error row
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("cleanup reschedules no sooner than retry_after", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const id = await store(env, 1);
    const { cleanup_job_id } = await deleteFile(env.ctx, id);
    env.mock.failDelete(TEST_BOT_ID, "rate_limited", 1, 3600);
    const before = Date.now();
    await processDueCleanupJobs(env.ctx);
    const item = await env.db
      .prepare("SELECT status, available_at FROM cleanup_job_items WHERE job_id = ?")
      .bind(cleanup_job_id)
      .first<{ status: string; available_at: string }>();
    expect(item?.status).toBe("retry_wait");
    expect(new Date(item?.available_at ?? 0).getTime()).toBeGreaterThanOrEqual(
      before + 3600_000 - 1000,
    );
  });
});
