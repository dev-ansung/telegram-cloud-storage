// Bounded budgets and cleanup recovery (issue #8): live-session and
// chunk ceilings, a cron work budget, stranded-job requeue, shared
// chunks reported as retained, public channels refused, and telemetry
// fields bounded at the buffer.

import { describe, expect, it } from "vitest";
import { createChannel, updateChannel } from "../src/pool/service";
import { processDueCleanupJobs } from "../src/storage/cleanup-service";
import { deleteFile } from "../src/storage/file-service";
import { completeUpload, createUpload } from "../src/storage/upload-service";
import { wrapDb } from "../src/telemetry/db";
import { TelemetryBuffer } from "../src/telemetry/events";
import { type McpHarness, makeMcpHarness } from "./mcp-helpers";
import {
  TEST_BOT_ID,
  TEST_BOT_TOKEN,
  TEST_CHAT_ID,
  makeTestChannel,
  uploadBuffer,
  utf8,
} from "./test-context";

/** Distinct bytes per 16-byte chunk, so dedup never collapses them. */
function chunked(chunks: number): Uint8Array {
  const out = new Uint8Array(chunks * 16);
  for (let i = 0; i < chunks; i++) out.fill(i + 1, i * 16, (i + 1) * 16);
  return out;
}

async function store(h: McpHarness, name: string, data: Uint8Array): Promise<string> {
  const info = await createUpload(h.testEnv.ctx, { filename: name, size: data.length });
  await uploadBuffer(h.testEnv.ctx, info.upload_id, data, 16);
  await completeUpload(h.testEnv.ctx, info.upload_id);
  return info.upload_id;
}

describe("upload budgets", () => {
  it("caps live sessions per owner, not per instance", async () => {
    const h = await makeMcpHarness();
    await makeTestChannel(h.testEnv.ctx);
    const writer = await h.scopedToken(["uploads:create", "uploads:read", "uploads:cancel"]);
    let first = "";
    for (let i = 0; i < 32; i++) {
      const res = await h.call("POST", "/api/uploads", {
        token: writer,
        body: { filename: `f${i}.bin`, size: 16 },
      });
      expect(res.status, `session ${i}`).toBe(201);
      first ||= res.json.upload_id as string;
    }
    const capped = await h.call("POST", "/api/uploads", {
      token: writer,
      body: { filename: "one-too-many.bin", size: 16 },
    });
    expect(capped.status).toBe(429);
    // Another owner is unaffected, and cancelling frees a slot.
    const other = await h.call("POST", "/api/tokens", {
      token: h.admin,
      body: { name: "other", preset: "files", owner_name: "Other" },
    });
    expect(
      (
        await h.call("POST", "/api/uploads", {
          token: other.json.token as string,
          body: { filename: "theirs.bin", size: 16 },
        })
      ).status,
    ).toBe(201);
    expect((await h.call("DELETE", `/api/uploads/${first}`, { token: writer })).status).toBe(200);
    expect(
      (
        await h.call("POST", "/api/uploads", {
          token: writer,
          body: { filename: "again.bin", size: 16 },
        })
      ).status,
    ).toBe(201);
  });

  it("caps chunks per file so a tiny CHUNK_SIZE cannot explode rows", async () => {
    const h = await makeMcpHarness();
    await makeTestChannel(h.testEnv.ctx);
    const res = await h.call("POST", "/api/uploads", {
      token: h.admin,
      body: { filename: "huge.bin", size: 4097 * 16 },
    });
    expect(res.status).toBe(413);
    expect(JSON.stringify(res.json)).toContain("CHUNK_SIZE");
  });
});

describe("cleanup recovery and budget", () => {
  it("requeues a failed job whose items were stranded", async () => {
    const h = await makeMcpHarness();
    await makeTestChannel(h.testEnv.ctx);
    const id = await store(h, "two.bin", chunked(2));
    const { cleanup_job_id } = await deleteFile(h.testEnv.ctx, id);
    const db = h.testEnv.db;
    // The old derivation's wreckage: one item exhausted, one pending,
    // the job terminal-failed and never claimable again.
    await db
      .prepare(
        `UPDATE cleanup_job_items SET status = 'failed', attempts = 10
         WHERE job_id = ? AND id = (SELECT id FROM cleanup_job_items WHERE job_id = ? LIMIT 1)`,
      )
      .bind(cleanup_job_id, cleanup_job_id)
      .run();
    await db
      .prepare("UPDATE cleanup_jobs SET status = 'failed' WHERE id = ?")
      .bind(cleanup_job_id)
      .run();
    const run = await processDueCleanupJobs(h.testEnv.ctx);
    expect(run.itemsDeleted).toBe(1); // the stranded message really went
    const items = await db
      .prepare("SELECT status FROM cleanup_job_items WHERE job_id = ? ORDER BY status")
      .bind(cleanup_job_id)
      .all<{ status: string }>();
    expect(items.results?.map((i) => i.status)).toEqual(["deleted", "failed"]);
  });

  it("spends at most one run's item budget, then resumes", async () => {
    const h = await makeMcpHarness();
    await makeTestChannel(h.testEnv.ctx);
    const id = await store(h, "many.bin", chunked(60));
    const { cleanup_job_id } = await deleteFile(h.testEnv.ctx, id);
    const first = await processDueCleanupJobs(h.testEnv.ctx);
    expect(first.itemsDeleted).toBe(50);
    const job = await h.testEnv.db
      .prepare("SELECT status FROM cleanup_jobs WHERE id = ?")
      .bind(cleanup_job_id)
      .first<{ status: string }>();
    expect(job?.status).toBe("retry_wait"); // unfinished, not failed
    await h.testEnv.db
      .prepare("UPDATE cleanup_jobs SET available_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(cleanup_job_id)
      .run();
    const second = await processDueCleanupJobs(h.testEnv.ctx);
    expect(second.itemsDeleted).toBe(10);
  });

  it("reports a shared chunk as retained, not deleted", async () => {
    const h = await makeMcpHarness();
    await makeTestChannel(h.testEnv.ctx);
    const data = utf8("shared-chunk-123");
    const one = await store(h, "one.bin", data);
    await store(h, "two.bin", data);
    const { cleanup_job_id } = await deleteFile(h.testEnv.ctx, one);
    const run = await processDueCleanupJobs(h.testEnv.ctx);
    expect(run.itemsRetained).toBe(1);
    expect(run.itemsDeleted).toBe(0);
    const item = await h.testEnv.db
      .prepare("SELECT status, last_error_code FROM cleanup_job_items WHERE job_id = ?")
      .bind(cleanup_job_id)
      .first<{ status: string; last_error_code: string }>();
    expect(item).toEqual({ status: "deleted", last_error_code: "still_referenced" });
    expect(h.testEnv.mock.deleteCalls).toHaveLength(0); // Telegram untouched
  });
});

describe("public channels and telemetry bounds", () => {
  it("refuses a public channel on create and on chat change only", async () => {
    const h = await makeMcpHarness();
    const ctx = h.testEnv.ctx;
    h.testEnv.mock.registerChannel("-1000000002", TEST_BOT_ID);
    h.testEnv.mock.makePublic("-1000000002", "my_files_public");
    await expect(
      createChannel(ctx, { name: "pub", chat_id: "-1000000002", bot_token: TEST_BOT_TOKEN }),
    ).rejects.toThrow(/public channel/);

    const channel = await makeTestChannel(ctx, "private-one");
    await expect(updateChannel(ctx, channel.id, { chat_id: "-1000000002" })).rejects.toThrow(
      /public channel/,
    );
    // An unrelated edit does not re-check the chat: existing bots keep
    // working even if Telegram-side settings drift.
    h.testEnv.mock.makePublic(TEST_CHAT_ID, "drifted_public");
    expect((await updateChannel(ctx, channel.id, { name: "renamed" })).name).toBe("renamed");
  });

  it("bounds caller-influenced telemetry fields at the buffer", () => {
    const buffer = new TelemetryBuffer("req-1");
    buffer.resourceId = `../../${"x".repeat(500)}`;
    buffer.finish({
      category: "http",
      name: `MCP /mcp ${"m".repeat(500)}\u0001`,
      outcome: "error",
      errorCode: "e".repeat(500),
      channelId: "not an id!",
      detail: { scope: "s".repeat(500), count: 3 },
    });
    const event = buffer.events[0];
    expect(event?.name.length).toBeLessThanOrEqual(128);
    expect(event?.name).not.toContain("\u0001");
    expect(event?.resource_id).toBeNull();
    expect(event?.channel_id).toBeNull();
    expect(event?.error_code?.length).toBe(64);
    expect(String(event?.detail.scope).length).toBe(128);
    expect(event?.detail.count).toBe(3);
  });

  it("collapses a DB batch into one aggregated call and throttles last_used_at", async () => {
    const h = await makeMcpHarness();
    const buffer = new TelemetryBuffer("req-2");
    const db = wrapDb(h.testEnv.db, buffer);
    await db.batch(Array.from({ length: 5 }, () => db.prepare("SELECT 1")));
    expect(buffer.events).toHaveLength(0); // calls are never rows
    buffer.finish({ category: "system", name: "probe", outcome: "ok" });
    expect(buffer.events[0]?.detail.db_calls).toBe(1);
    expect(buffer.events[0]?.detail.db_statements).toBe(5);

    const recent = new Date().toISOString();
    await h.testEnv.db.prepare("UPDATE api_tokens SET last_used_at = ?").bind(recent).run();
    await h.call("GET", "/api/stats", { token: h.admin });
    const after = await h.testEnv.db
      .prepare("SELECT last_used_at FROM api_tokens LIMIT 1")
      .first<{ last_used_at: string }>();
    expect(after?.last_used_at).toBe(recent); // a read stayed a read
  });
});
