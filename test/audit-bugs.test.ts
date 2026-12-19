// Audit regressions: expired cleanup leases are reclaimed, completed
// and terminal uploads report no capability, a destination holding
// live chunks cannot change chat, and downloads carry a strong ETag
// that If-Range is checked against.

import { describe, expect, it } from "vitest";
import type { AppContext } from "../src/context";
import { run } from "../src/db/index";
import { claimCleanupJob, listCleanupJobItems } from "../src/db/repositories";
import { createChannel, getChannel, updateChannel } from "../src/pool/service";
import { getCleanupJobStatus, processDueCleanupJobs } from "../src/storage/cleanup-service";
import { serveDownload } from "../src/storage/download-service";
import { deleteFile } from "../src/storage/file-service";
import {
  acceptPart,
  cancelUpload,
  completeUpload,
  createUpload,
  getUploadStatus,
} from "../src/storage/upload-service";
import { initialize, makeMcpHarness, structured } from "./mcp-helpers";
import {
  TEST_BOT_ID,
  TEST_BOT_TOKEN,
  TEST_CHAT_ID,
  makeTestChannel,
  makeTestEnv,
  uploadBuffer,
  utf8,
} from "./test-context";

const PAST = "2020-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";
const DATA = utf8("0123456789abcdefghijklmnopqrstuvwxyzABCD"); // 40 bytes, 3 chunks

/** Upload and complete DATA; returns the file (= upload) ID. */
async function completedFile(ctx: AppContext): Promise<string> {
  const info = await createUpload(ctx, {
    filename: "audit.bin",
    mime_type: "application/octet-stream",
    size: DATA.length,
  });
  await uploadBuffer(ctx, info.upload_id, DATA, 16);
  return (await completeUpload(ctx, info.upload_id)).file_id;
}

async function setJob(db: D1Database, jobId: string, status: string, lease: string | null) {
  await run(
    db,
    "UPDATE cleanup_jobs SET status = ?, lease_until = ? WHERE id = ?",
    status,
    lease,
    jobId,
  );
}

describe("cleanup lease reclaim", () => {
  it("reclaims an expired running job, respects item backoff, and completes it", async () => {
    const { ctx, db, mock } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const fileId = await completedFile(ctx);
    const { cleanup_job_id: jobId } = await deleteFile(ctx, fileId);
    const items = await listCleanupJobItems(db, jobId);
    const retrying = items[0];
    if (!retrying) throw new Error("expected cleanup items");
    // A worker died mid-run: running, lease expired, available_at still
    // in the future, one item in backoff, the rest pending.
    await run(
      db,
      "UPDATE cleanup_jobs SET status = 'running', lease_until = ?, available_at = ? WHERE id = ?",
      PAST,
      FUTURE,
      jobId,
    );
    await run(
      db,
      "UPDATE cleanup_job_items SET status = 'retry_wait', attempts = 1, available_at = ? WHERE id = ?",
      FUTURE,
      retrying.id,
    );

    const first = await processDueCleanupJobs(ctx);
    expect(first.jobsProcessed).toBe(1);
    expect(first.itemsDeleted).toBe(items.length - 1);
    let status = await getCleanupJobStatus(ctx, jobId);
    expect(status.status).toBe("retry_wait"); // backoff item not run early, not lost
    expect(status.items.find((i) => i.id === retrying.id)).toMatchObject({
      status: "retry_wait",
      attempts: 1,
    });

    await run(db, "UPDATE cleanup_job_items SET available_at = ? WHERE id = ?", PAST, retrying.id);
    await run(db, "UPDATE cleanup_jobs SET available_at = ? WHERE id = ?", PAST, jobId);
    expect((await processDueCleanupJobs(ctx)).jobsProcessed).toBe(1);
    status = await getCleanupJobStatus(ctx, jobId);
    expect(status.status).toBe("completed");
    expect(status.items.every((i) => i.status === "deleted")).toBe(true);
    expect(mock.messageCount(TEST_CHAT_ID)).toBe(0);
    // Terminal jobs stay terminal: nothing is due again.
    expect((await processDueCleanupJobs(ctx)).jobsProcessed).toBe(0);
  });

  it("never steals a live lease, and concurrent claims have one winner", async () => {
    const { ctx, db } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const { cleanup_job_id: jobId } = await deleteFile(ctx, await completedFile(ctx));
    const now = new Date().toISOString();
    await setJob(db, jobId, "running", FUTURE);
    expect(await claimCleanupJob(db, jobId, now, FUTURE)).toBe(false);
    expect((await processDueCleanupJobs(ctx)).jobsProcessed).toBe(0);

    await setJob(db, jobId, "running", PAST);
    const claims = await Promise.all([
      claimCleanupJob(db, jobId, now, FUTURE),
      claimCleanupJob(db, jobId, now, FUTURE),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    // The winner's fresh lease now protects the job again.
    expect(await claimCleanupJob(db, jobId, now, FUTURE)).toBe(false);
  });
});

describe("completed and terminal upload status", () => {
  it("reports the published chunks, file_id, and no capability (REST, MCP, replay)", async () => {
    const h = await makeMcpHarness();
    await initialize(h, h.admin);
    await makeTestChannel(h.testEnv.ctx);
    // Created over HTTP as the admin, not through the actor-less
    // context: that would be a system upload, and an idempotency key
    // is scoped to its owner, so the admin's replay below would be a
    // new session rather than this one.
    const created = await h.call("POST", "/api/uploads", {
      token: h.admin,
      headers: { "Idempotency-Key": "audit-replay" },
      body: { filename: "audit.bin", mime_type: "application/octet-stream", size: DATA.length },
    });
    const uploadId = created.json.upload_id as string;
    await uploadBuffer(h.testEnv.ctx, uploadId, DATA, 16);
    const fileId = (
      await h.call("POST", `/api/uploads/${uploadId}/complete`, { token: h.admin, body: {} })
    ).json.file_id as string;

    const rest = await h.call("GET", `/api/uploads/${fileId}`, { token: h.admin });
    expect(rest.status).toBe(200);
    expect(rest.json).toMatchObject({
      status: "completed",
      uploaded_chunks: [0, 1, 2],
      missing_chunks: [],
      capability: null,
      upload_url: null,
      file_id: fileId,
    });

    const mcp = await h.tool(h.admin, "get_upload_status", { upload_id: fileId });
    expect(mcp.result.isError).toBeUndefined();
    expect(structured(mcp.result)).toMatchObject({
      status: "completed",
      uploaded_chunks: [0, 1, 2],
      missing_chunks: [],
      upload_url: null,
      part_url_template: null,
      file_id: fileId,
    });
    expect(structured(mcp.result).instruction).toContain("already completed");

    // Idempotent create replay of the finished upload mints nothing.
    const replay = await h.call("POST", "/api/uploads", {
      token: h.admin,
      headers: { "Idempotency-Key": "audit-replay" },
      body: { filename: "audit.bin", mime_type: "application/octet-stream", size: DATA.length },
    });
    expect(replay.json).toMatchObject({
      upload_id: fileId,
      upload_url: null,
      status: "completed",
      file_id: fileId,
    });

    // Both download routes pass If-Range through.
    const etag = `"${fileId}"`;
    const ranged = { Range: "bytes=2-5", "If-Range": etag };
    const content = await h.call("GET", `/api/files/${fileId}/content`, {
      token: h.admin,
      headers: ranged,
    });
    expect(content.status).toBe(206);
    expect(content.text).toBe("2345");
    expect(content.headers.get("ETag")).toBe(etag);
    const url = await h.call("POST", `/api/files/${fileId}/download-url`, { token: h.admin });
    const transfer = new URL(url.json.download_url as string);
    const stale = await h.call("GET", transfer.pathname + transfer.search, {
      headers: { Range: "bytes=2-5", "If-Range": '"someone-else"' },
    });
    expect(stale.status).toBe(200);
    expect(stale.text).toBe(Buffer.from(DATA).toString());
  });

  it("mints no capability for cancelled or in-transition sessions", async () => {
    const { ctx, db } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const info = await createUpload(ctx, { filename: "x.bin", size: DATA.length });
    expect(info.capability).not.toBeNull();
    expect(info.file_id).toBeNull();
    await acceptPart(ctx, info.upload_id, 0, DATA.slice(0, 16));
    await cancelUpload(ctx, info.upload_id);
    expect(await getUploadStatus(ctx, info.upload_id)).toMatchObject({
      status: "cancelled",
      uploaded_chunks: [0], // staging rows as recorded
      missing_chunks: [1, 2],
      capability: null,
      file_id: null,
    });

    const other = await createUpload(ctx, { filename: "y.bin", size: DATA.length });
    await run(db, "UPDATE upload_sessions SET status = 'finalizing' WHERE id = ?", other.upload_id);
    expect((await getUploadStatus(ctx, other.upload_id)).capability).toBeNull();
  });
});

describe("chat_id guard", () => {
  it("409s a destination in use, allows a no-op and an unused destination", async () => {
    const { ctx, mock } = await makeTestEnv(16);
    const channel = await makeTestChannel(ctx);
    const fileId = await completedFile(ctx);
    // Unregistered chat: a 409 (not a Telegram error) proves the guard
    // runs before getChat.
    await expect(updateChannel(ctx, channel.id, { chat_id: "-1000000009" })).rejects.toMatchObject({
      status: 409,
      code: "channel_in_use",
    });
    expect((await getChannel(ctx, channel.id)).chat_id).toBe(TEST_CHAT_ID);
    // Same chat_id is a no-op even while in use.
    expect((await updateChannel(ctx, channel.id, { chat_id: TEST_CHAT_ID })).chat_id).toBe(
      TEST_CHAT_ID,
    );
    // Pending cleanup still counts as in use.
    await deleteFile(ctx, fileId);
    await expect(updateChannel(ctx, channel.id, { chat_id: "-1000000009" })).rejects.toMatchObject({
      status: 409,
    });
    // Once cleanup retires everything, the destination may move.
    const newChat = "-1000000003";
    mock.registerChannel(newChat, TEST_BOT_ID);
    await processDueCleanupJobs(ctx);
    expect((await updateChannel(ctx, channel.id, { chat_id: newChat })).chat_id).toBe(newChat);

    const unused = await createChannel(ctx, {
      name: "unused",
      chat_id: TEST_CHAT_ID,
      bot_token: TEST_BOT_TOKEN,
    });
    expect((await updateChannel(ctx, unused.id, { chat_id: newChat })).chat_id).toBe(newChat);
  });
});

describe("ETag and If-Range", () => {
  it("sends a strong ETag and honors Range only on an exact match", async () => {
    const { ctx } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const fileId = await completedFile(ctx);
    const etag = `"${fileId}"`;
    const body = async (r: Response) => Buffer.from(await r.arrayBuffer()).toString();

    const full = await serveDownload(ctx, fileId, null, "GET");
    expect(full.status).toBe(200);
    expect(full.headers.get("ETag")).toBe(etag);
    expect(await body(full)).toBe(Buffer.from(DATA).toString());
    const head = await serveDownload(ctx, fileId, null, "HEAD");
    expect(head.headers.get("ETag")).toBe(etag);
    expect(head.headers.get("Content-Length")).toBe(String(DATA.length));

    const match = await serveDownload(ctx, fileId, "bytes=2-5", "GET", false, etag);
    expect(match.status).toBe(206);
    expect(match.headers.get("ETag")).toBe(etag);
    expect(match.headers.get("Content-Range")).toBe(`bytes 2-5/${DATA.length}`);
    expect(await body(match)).toBe("2345");

    // Mismatch, weak validator, date, and garbage all ignore Range.
    for (const ifRange of ['"other"', `W/${etag}`, "Wed, 21 Oct 2015 07:28:00 GMT", "garbage"]) {
      const res = await serveDownload(ctx, fileId, "bytes=2-5", "GET", false, ifRange);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Range")).toBeNull();
      expect(await body(res)).toBe(Buffer.from(DATA).toString());
    }
    // An unsatisfiable range is ignored too when If-Range mismatches…
    const stale = await serveDownload(ctx, fileId, "bytes=999-", "GET", false, '"other"');
    expect(stale.status).toBe(200);
    expect(await body(stale)).toBe(Buffer.from(DATA).toString());
    // …but still 416s (with the ETag) when it matches.
    const bad = await serveDownload(ctx, fileId, "bytes=999-", "GET", false, etag);
    expect(bad.status).toBe(416);
    expect(bad.headers.get("ETag")).toBe(etag);
  });
});
