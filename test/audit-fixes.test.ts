// Audit fixes: budget-stopped cleanup rescheduling, Retry-After
// preserved through the part PUT's 502 remap, and a joinable
// request_id on 416 responses.

import { describe, expect, it } from "vitest";
import { errorResponseFor } from "../src/http/errors";
import { processDueCleanupJobs } from "../src/storage/cleanup-service";
import { serveDownload } from "../src/storage/download-service";
import { deleteFile } from "../src/storage/file-service";
import { acceptPart, completeUpload, createUpload } from "../src/storage/upload-service";
import {
  TEST_BOT_ID,
  type TestEnv,
  makeTestChannel,
  makeTestEnv,
  uploadBuffer,
  utf8,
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

interface JobRow {
  status: string;
  attempts: number;
  available_at: string;
  last_error_code: string | null;
}

async function jobRow(env: TestEnv, jobId: string): Promise<JobRow> {
  const row = await env.db
    .prepare(
      "SELECT status, attempts, available_at, last_error_code FROM cleanup_jobs WHERE id = ?",
    )
    .bind(jobId)
    .first<JobRow>();
  if (!row) throw new Error("cleanup job missing");
  return row;
}

describe("budget-stopped cleanup jobs", () => {
  it("reschedule due at once with no attempt increment, and drain next run", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const id = await store(env, 60);
    const { cleanup_job_id } = await deleteFile(env.ctx, id);

    const first = await processDueCleanupJobs(env.ctx);
    expect(first.itemsDeleted).toBeGreaterThan(0);
    expect(first.itemsDeleted).toBeLessThan(60); // budget stopped it
    const job = await jobRow(env, cleanup_job_id);
    expect(job.status).toBe("retry_wait");
    expect(job.attempts).toBe(0); // not a failed attempt
    // Due immediately: the next cron run picks it up, no backoff
    // pushing it past the 5-minute cron interval.
    expect(new Date(job.available_at).getTime()).toBeLessThanOrEqual(Date.now());

    // No manual available_at reset: the second run drains more.
    const before = env.mock.deleteCalls.length;
    const second = await processDueCleanupJobs(env.ctx);
    expect(second.jobsProcessed).toBe(1);
    expect(env.mock.deleteCalls.length).toBeGreaterThan(before);
    expect((await jobRow(env, cleanup_job_id)).attempts).toBe(0);
  });

  it("a real failure still backs off and increments attempts", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const id = await store(env, 1);
    const { cleanup_job_id } = await deleteFile(env.ctx, id);
    env.mock.failDelete(TEST_BOT_ID, "transient", 1);
    const before = Date.now();
    await processDueCleanupJobs(env.ctx);
    const job = await jobRow(env, cleanup_job_id);
    expect(job.status).toBe("retry_wait");
    expect(job.attempts).toBe(1);
    expect(job.last_error_code).toBe("transient");
    // retryDelayMs(1) = 10 s of job-level backoff.
    expect(new Date(job.available_at).getTime()).toBeGreaterThanOrEqual(before + 9_000);
  });

  it("rate-limit retry_after floors the job schedule, not just the item", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const id = await store(env, 1);
    const { cleanup_job_id } = await deleteFile(env.ctx, id);
    env.mock.failDelete(TEST_BOT_ID, "rate_limited", 1, 3600);
    const before = Date.now();
    await processDueCleanupJobs(env.ctx);
    const job = await jobRow(env, cleanup_job_id);
    expect(job.attempts).toBe(1);
    expect(job.last_error_code).toBe("rate_limited");
    expect(new Date(job.available_at).getTime()).toBeGreaterThanOrEqual(before + 3_600_000 - 1_000);
  });
});

describe("rate-limited part PUT", () => {
  it("502 remap preserves Retry-After header and retry_after_seconds body field", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const data = utf8("0123456789abcdef");
    const info = await createUpload(env.ctx, { filename: "rl.bin", size: data.length });
    env.mock.failSend(TEST_BOT_ID, "rate_limited", 1, 3600);

    const error = await acceptPart(env.ctx, info.upload_id, 0, data).catch((e: unknown) => e);
    const response = errorResponseFor(error, env.ctx.log.requestId);
    expect(response.status).toBe(502);
    expect(response.headers.get("Retry-After")).toBe("3600");
    const body = (await response.json()) as {
      error: { code: string; request_id: string; retry_after_seconds?: number };
    };
    expect(body.error.code).toBe("upstream_error");
    expect(body.error.retry_after_seconds).toBe(3600);
    expect(body.error.request_id).toBe(env.ctx.log.requestId);

    // The session stayed resumable on the same bot.
    const accepted = await acceptPart(env.ctx, info.upload_id, 0, data);
    expect(accepted.status).toBe("uploading");
  });

  it("a 502 with no retry_after carries neither header nor body field", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const data = utf8("0123456789abcdef");
    const info = await createUpload(env.ctx, { filename: "rl2.bin", size: data.length });
    env.mock.failSend(TEST_BOT_ID, "rate_limited", 1);
    const error = await acceptPart(env.ctx, info.upload_id, 0, data).catch((e: unknown) => e);
    const response = errorResponseFor(error, env.ctx.log.requestId);
    expect(response.status).toBe(502);
    expect(response.headers.get("Retry-After")).toBeNull();
    const body = (await response.json()) as { error: Record<string, unknown> };
    expect(body.error).not.toHaveProperty("retry_after_seconds");
  });
});

describe("416 request_id", () => {
  it("matches the structured log line's request_id", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const id = await store(env, 1);
    const response = await serveDownload(env.ctx, id, "bytes=999-", "GET");
    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe("bytes */16");
    const body = (await response.json()) as { error: { code: string; request_id: string } };
    expect(body.error.code).toBe("range_not_satisfiable");
    expect(body.error.request_id).toBe(env.ctx.log.requestId);
  });
});
