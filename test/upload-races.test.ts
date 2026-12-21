// Session-race regressions (TECHNICAL.md §8.5, §8.6): atomic
// publication, and completion / cancellation / expiry claiming the same
// session exactly once. The fake D1 is real SQLite with a transactional
// batch(), so the injected mid-batch failure below genuinely rolls back.

import { describe, expect, it } from "vitest";
import type { AppContext } from "../src/context";
import { findUploadSession, listFileChunks } from "../src/db/repositories";
import { claimSession, terminateUploadWithCleanup } from "../src/db/upload-transitions";
import { processDueCleanupJobs } from "../src/storage/cleanup-service";
import { serveDownload } from "../src/storage/download-service";
import { listFiles } from "../src/storage/file-service";
import {
  acceptPart,
  cancelUpload,
  completeUpload,
  createUpload,
  reclaimExpiredUploads,
} from "../src/storage/upload-service";
import {
  TEST_CHAT_ID,
  type TestEnv,
  makeTestChannel,
  makeTestEnv,
  uploadBuffer,
  utf8,
} from "./test-context";

const DATA = utf8("0123456789abcdefghijklmnopqrstuvwxyz0123"); // 40 bytes, 3 chunks

/** A session with every part uploaded, ready to complete/cancel/expire. */
async function stagedUpload(): Promise<TestEnv & { uploadId: string }> {
  const env = await makeTestEnv(16);
  await makeTestChannel(env.ctx);
  const info = await createUpload(env.ctx, { filename: "race.bin", size: DATA.length });
  await uploadBuffer(env.ctx, info.upload_id, DATA, 16);
  return { ...env, uploadId: info.upload_id };
}

async function count(db: D1Database, sql: string, id: string): Promise<number> {
  const row = await db.prepare(sql).bind(id).first<{ n: number }>();
  return row?.n ?? 0;
}

const cleanupJobs = (db: D1Database, id: string) =>
  count(db, "SELECT COUNT(*) AS n FROM cleanup_jobs WHERE upload_id = ?", id);

async function downloadText(ctx: AppContext, fileId: string): Promise<string> {
  const response = await serveDownload(ctx, fileId, null, "GET");
  expect(response.status).toBe(200);
  return Buffer.from(await response.arrayBuffer()).toString();
}

async function setSession(db: D1Database, id: string, status: string): Promise<void> {
  await db
    .prepare("UPDATE upload_sessions SET status = ?, version = version + 1 WHERE id = ?")
    .bind(status, id)
    .run();
}

describe("atomic publication (§8.5)", () => {
  it("rolls back a mid-publication failure, then retry completes byte-correct", async () => {
    const { ctx, db, uploadId } = await stagedUpload();
    // Fail the chunk-map insert inside the publish batch, after the file
    // row insert: exactly where the old code left a visible partial file.
    await db.exec(
      `CREATE TRIGGER injected_failure BEFORE INSERT ON file_chunks
       BEGIN SELECT RAISE(ABORT, 'injected'); END`,
    );
    await expect(completeUpload(ctx, uploadId)).rejects.toThrow(/injected/);
    expect((await listFiles(ctx, {})).files).toEqual([]);
    expect(await count(db, "SELECT COUNT(*) AS n FROM files WHERE id = ?", uploadId)).toBe(0);
    expect((await findUploadSession(ctx.db, uploadId))?.status).toBe("finalizing");

    await db.exec("DROP TRIGGER injected_failure");
    const file = await completeUpload(ctx, uploadId);
    expect(file.file_id).toBe(uploadId);
    expect(await listFileChunks(ctx.db, uploadId)).toHaveLength(3);
    expect(await downloadText(ctx, uploadId)).toBe(Buffer.from(DATA).toString());
    // A lost response is just a repeat: same file, no second map.
    expect((await completeUpload(ctx, uploadId)).file_id).toBe(uploadId);
    expect(await listFileChunks(ctx.db, uploadId)).toHaveLength(3);
  });

  it("reconciles a stranded finalizing session with a partial old-code file", async () => {
    const { ctx, db, uploadId } = await stagedUpload();
    await setSession(db, uploadId, "finalizing");
    // The old sequence got the active file and one chunk in, then died.
    await db
      .prepare(
        `INSERT INTO files (id, filename, mime_type, size_bytes, chunk_size,
           chunk_count, status, created_at, deleted_at)
         SELECT id, filename, mime_type, expected_size, chunk_size,
           total_chunks, 'active', created_at, NULL
         FROM upload_sessions WHERE id = ?`,
      )
      .bind(uploadId)
      .run();
    await db
      .prepare(
        `INSERT INTO file_chunks (file_id, part_number, storage_channel_id,
           credential_version_id, telegram_file_id, telegram_message_id,
           size_bytes, sha256, created_at)
         SELECT upload_id, part_number, storage_channel_id,
           credential_version_id, telegram_file_id, telegram_message_id,
           size_bytes, sha256, uploaded_at
         FROM upload_parts WHERE upload_id = ? AND part_number = 0`,
      )
      .bind(uploadId)
      .run();

    const file = await completeUpload(ctx, uploadId);
    expect(file.chunk_count).toBe(3);
    expect(await listFileChunks(ctx.db, uploadId)).toHaveLength(3);
    expect(await downloadText(ctx, uploadId)).toBe(Buffer.from(DATA).toString());
  });

  it("two concurrent completions publish exactly one complete file", async () => {
    const { ctx, uploadId } = await stagedUpload();
    const results = await Promise.allSettled([
      completeUpload(ctx, uploadId),
      completeUpload(ctx, uploadId),
    ]);
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    // The loser, if any, recovers the same file by retrying.
    expect((await completeUpload(ctx, uploadId)).file_id).toBe(uploadId);
    expect(await listFileChunks(ctx.db, uploadId)).toHaveLength(3);
    expect(await downloadText(ctx, uploadId)).toBe(Buffer.from(DATA).toString());
  });
});

describe("completion vs cancellation (§8.6)", () => {
  it("completion claims first: cancel conflicts, queues nothing, file survives cleanup", async () => {
    const { ctx, db, mock, uploadId } = await stagedUpload();
    await setSession(db, uploadId, "finalizing"); // completion holds the claim
    await expect(cancelUpload(ctx, uploadId)).rejects.toMatchObject({
      status: 409,
      code: "session_state",
    });
    expect(await cleanupJobs(db, uploadId)).toBe(0);

    await completeUpload(ctx, uploadId);
    await processDueCleanupJobs(ctx);
    expect(mock.messageCount(TEST_CHAT_ID)).toBe(3);
    expect(await downloadText(ctx, uploadId)).toBe(Buffer.from(DATA).toString());
  });

  it("cancel wins first: completion cannot publish, repeat queues no duplicate", async () => {
    const { ctx, db, mock, uploadId } = await stagedUpload();
    await cancelUpload(ctx, uploadId);
    expect(await cleanupJobs(db, uploadId)).toBe(1);
    await cancelUpload(ctx, uploadId); // idempotent repeat
    expect(await cleanupJobs(db, uploadId)).toBe(1);

    await expect(completeUpload(ctx, uploadId)).rejects.toMatchObject({ status: 409 });
    expect((await listFiles(ctx, {})).files).toEqual([]);
    await processDueCleanupJobs(ctx);
    expect(mock.messageCount(TEST_CHAT_ID)).toBe(0);
    expect((await findUploadSession(ctx.db, uploadId))?.status).toBe("cancelled");
  });

  it("a part landing after cancellation is cleaned up, never revives the session", async () => {
    const { ctx, mock } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const info = await createUpload(ctx, { filename: "late.bin", size: DATA.length });
    await acceptPart(ctx, info.upload_id, 0, DATA.slice(0, 16));
    // Cancel from inside the next Telegram send: cleanup enumerates only
    // part 0, then the late message arrives and must be tracked itself.
    const original = ctx.telegramFactory;
    ctx.telegramFactory = (token, maxConcurrent, options) => {
      const api = original(token, maxConcurrent, options);
      return {
        ...api,
        sendDocument: async (chatId, bytes, filename, mimeType) => {
          const message = await api.sendDocument(chatId, bytes, filename, mimeType);
          await cancelUpload(ctx, info.upload_id);
          return message;
        },
      };
    };
    await expect(acceptPart(ctx, info.upload_id, 1, DATA.slice(16, 32))).rejects.toMatchObject({
      status: 409,
      code: "session_state",
    });
    expect((await findUploadSession(ctx.db, info.upload_id))?.status).toBe("cancelled");
    expect(mock.messageCount(TEST_CHAT_ID)).toBe(2);
    await processDueCleanupJobs(ctx);
    expect(mock.messageCount(TEST_CHAT_ID)).toBe(0);
  });
});

describe("expiry reclaim (§8.6)", () => {
  it("losing the CAS to completion queues no cleanup; a live session still expires", async () => {
    const { ctx, db, uploadId } = await stagedUpload();
    await db
      .prepare("UPDATE upload_sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(uploadId)
      .run();
    // Cron read the session, then completion claimed it first.
    const stale = await findUploadSession(ctx.db, uploadId);
    if (!stale) throw new Error("expected a session");
    expect(
      await claimSession(ctx.db, uploadId, "finalizing", ["created", "uploading"], stale.version),
    ).toBe(true);
    const won = await terminateUploadWithCleanup(
      ctx.db,
      stale,
      "expired",
      ["created", "uploading"],
      "job_test_expiry",
      new Date().toISOString(),
    );
    expect(won).toBe(false);
    expect(await cleanupJobs(db, uploadId)).toBe(0);
    expect(await reclaimExpiredUploads(ctx)).toBe(0); // finalizing is not cron's to take
    await completeUpload(ctx, uploadId);
    expect(await downloadText(ctx, uploadId)).toBe(Buffer.from(DATA).toString());

    // An unclaimed expired session is reclaimed with its cleanup job.
    const info = await createUpload(ctx, { filename: "old.bin", size: DATA.length });
    await acceptPart(ctx, info.upload_id, 0, DATA.slice(0, 16));
    await db
      .prepare("UPDATE upload_sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(info.upload_id)
      .run();
    expect(await reclaimExpiredUploads(ctx)).toBe(1);
    expect((await findUploadSession(ctx.db, info.upload_id))?.status).toBe("expired");
    expect(await cleanupJobs(db, info.upload_id)).toBe(1);
  });
});
