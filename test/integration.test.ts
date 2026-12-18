import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto/utils";
import { type FileChunkRow, listFileChunks } from "../src/db/repositories";
import { retireCredential, rotateCredential } from "../src/pool/credentials";
import { getCleanupJobStatus, processDueCleanupJobs } from "../src/storage/cleanup-service";
import { serveDownload } from "../src/storage/download-service";
import { deleteFile, getFileInfo, getStorageStats, listFiles } from "../src/storage/file-service";
import {
  acceptPart,
  cancelUpload,
  completeUpload,
  createUpload,
  getUploadStatus,
} from "../src/storage/upload-service";
import {
  TEST_BOT_TOKEN_V2,
  TEST_CHAT_ID,
  concat,
  makeTestChannel,
  makeTestEnv,
  uploadBuffer,
  utf8,
} from "./test-context";

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) parts.push(value);
  }
  return concat(parts);
}

async function readResponse(response: Response): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  return readAll(response.body);
}

/** First chunk of a completed file; every test below uploads at least one. */
function firstChunk(chunks: FileChunkRow[]): FileChunkRow {
  const chunk = chunks[0];
  if (chunk === undefined) throw new Error("expected at least one chunk");
  return chunk;
}

describe("channel provisioning (TECHNICAL.md §4)", () => {
  it("creates a channel after getMe + getChat validation, with safe metadata only", async () => {
    const { ctx } = await makeTestEnv();
    const channel = await makeTestChannel(ctx);
    expect(channel.name).toBe("test-channel");
    expect(channel.telegram_bot_id).toBe("1001");
    expect(channel.enabled).toBe(true);
    expect(JSON.stringify(channel)).not.toContain("mock-bot-token");
  });

  it("rejects an unknown bot token and an unadministered channel", async () => {
    const { ctx } = await makeTestEnv();
    await expect(createUpload(ctx, { filename: "x", size: 1 })).rejects.toThrow(); // no channels yet
    const { createChannel } = await import("../src/pool/service");
    await expect(
      createChannel(ctx, { name: "bad", chat_id: "nope", bot_token: "unknown-token" }),
    ).rejects.toThrow();
    await expect(
      createChannel(ctx, {
        name: "bad2",
        chat_id: "unregistered-channel",
        bot_token: "mock-bot-token-1",
      }),
    ).rejects.toThrow();
  });
});

describe("upload -> complete -> download (TECHNICAL.md §8, §9)", () => {
  it("uploads a multi-chunk file and downloads byte-identical bytes", async () => {
    const { ctx, mock } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const data = utf8("hello telegram cloud storage, this is a multi-chunk file!");
    const info = await createUpload(ctx, {
      filename: "notes.txt",
      mime_type: "text/plain",
      size: data.length,
    });
    expect(info.total_chunks).toBe(Math.ceil(data.length / 16));
    expect(info.chunk_size).toBe(16);
    expect(info.uploaded_chunks).toEqual([]);
    expect(info.missing_chunks).toEqual([0, 1, 2, 3]);

    await uploadBuffer(ctx, info.upload_id, data, 16);
    const status = await getUploadStatus(ctx, info.upload_id);
    expect(status.uploaded_chunks).toEqual([0, 1, 2, 3]);
    expect(status.missing_chunks).toEqual([]);

    const file = await completeUpload(ctx, info.upload_id);
    expect(file.file_id).toBe(info.upload_id);
    expect(file.size_bytes).toBe(data.length);
    expect(file.chunk_count).toBe(4);
    expect(mock.messageCount(TEST_CHAT_ID)).toBe(4);

    const response = await serveDownload(ctx, file.file_id, null, "GET");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Length")).toBe(String(data.length));
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    const downloaded = await readResponse(response);
    expect(Buffer.from(downloaded).toString()).toBe(Buffer.from(data).toString());
  });

  it("supports interrupt/resume via status (missing parts)", async () => {
    const { ctx } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const data = utf8("0123456789abcdefghijklmnopqrstuvwxyz");
    const info = await createUpload(ctx, { filename: "resume.bin", size: data.length });
    // Upload only part 0 and part 2, then "resume" the missing ones.
    await acceptPart(ctx, info.upload_id, 0, data.slice(0, 16));
    await acceptPart(ctx, info.upload_id, 2, data.slice(32, data.length));
    let status = await getUploadStatus(ctx, info.upload_id);
    expect(status.uploaded_chunks).toEqual([0, 2]);
    expect(status.missing_chunks).toEqual([1]);
    await acceptPart(ctx, info.upload_id, 1, data.slice(16, 32));
    status = await getUploadStatus(ctx, info.upload_id);
    expect(status.missing_chunks).toEqual([]);
    const file = await completeUpload(ctx, info.upload_id);
    const response = await serveDownload(ctx, file.file_id, null, "GET");
    expect(Buffer.from(await readResponse(response)).toString()).toBe(Buffer.from(data).toString());
  });

  it("is idempotent on identical parts and conflicts on different bytes", async () => {
    const { ctx, mock } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const data = utf8("0123456789abcdef0123456789abcdef");
    const info = await createUpload(ctx, { filename: "dup.bin", size: data.length });
    const part0 = data.slice(0, 16);
    const first = await acceptPart(ctx, info.upload_id, 0, part0);
    const second = await acceptPart(ctx, info.upload_id, 0, part0);
    expect(second.sha256).toBe(first.sha256);
    expect(mock.messageCount(TEST_CHAT_ID)).toBe(1); // no duplicate Telegram send
    const different = new Uint8Array(part0);
    const firstByte = different[0];
    if (firstByte === undefined) throw new Error("expected part0 to be non-empty");
    different[0] = firstByte ^ 0xff;
    await expect(acceptPart(ctx, info.upload_id, 0, different)).rejects.toMatchObject({
      status: 409,
    });
  });

  it("rejects out-of-range parts and wrong lengths, and refuses incomplete completion", async () => {
    const { ctx } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const data = utf8("0123456789abcdef0123456789abcdef");
    const info = await createUpload(ctx, { filename: "bad.bin", size: data.length });
    await expect(acceptPart(ctx, info.upload_id, 2, data.slice(0, 16))).rejects.toMatchObject({
      status: 400,
    });
    await expect(acceptPart(ctx, info.upload_id, 0, data.slice(0, 8))).rejects.toMatchObject({
      status: 400,
    });
    await expect(completeUpload(ctx, info.upload_id)).rejects.toMatchObject({ status: 409 });
  });

  it("makes completion idempotent", async () => {
    const { ctx } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const data = utf8("0123456789abcdef");
    const info = await createUpload(ctx, { filename: "once.txt", size: data.length });
    await uploadBuffer(ctx, info.upload_id, data, 16);
    const first = await completeUpload(ctx, info.upload_id);
    const second = await completeUpload(ctx, info.upload_id);
    expect(second.file_id).toBe(first.file_id);
    const files = await listFiles(ctx, {});
    expect(files.files).toHaveLength(1);
  });

  it("creates the same session for the same idempotency key, and 409s on a different fingerprint", async () => {
    const { ctx } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const a = await createUpload(ctx, { filename: "idem.txt", size: 10, idempotencyKey: "key-1" });
    const b = await createUpload(ctx, { filename: "idem.txt", size: 10, idempotencyKey: "key-1" });
    expect(b.upload_id).toBe(a.upload_id);
    await expect(
      createUpload(ctx, { filename: "other.txt", size: 10, idempotencyKey: "key-1" }),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe("range downloads (TECHNICAL.md §9.2)", () => {
  it("serves a range inside one chunk and a range spanning chunks", async () => {
    const { ctx } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const data = utf8("0123456789abcdefghijklmnopqrstuvwxyz0123456789");
    const info = await createUpload(ctx, { filename: "range.bin", size: data.length });
    await uploadBuffer(ctx, info.upload_id, data, 16);
    const file = await completeUpload(ctx, info.upload_id);

    const one = await serveDownload(ctx, file.file_id, "bytes=2-5", "GET");
    expect(one.status).toBe(206);
    expect(one.headers.get("Content-Range")).toBe(`bytes 2-5/${data.length}`);
    expect(one.headers.get("Content-Length")).toBe("4");
    expect(Buffer.from(await readResponse(one)).toString()).toBe("2345");

    const spanning = await serveDownload(ctx, file.file_id, "bytes=14-33", "GET");
    expect(spanning.status).toBe(206);
    expect(Buffer.from(await readResponse(spanning)).toString()).toBe(
      Buffer.from(data.slice(14, 34)).toString(),
    );

    const suffix = await serveDownload(ctx, file.file_id, "bytes=-5", "GET");
    expect(Buffer.from(await readResponse(suffix)).toString()).toBe(
      Buffer.from(data.slice(data.length - 5)).toString(),
    );

    const head = await serveDownload(ctx, file.file_id, "bytes=0-9", "HEAD");
    expect(head.status).toBe(206);
    expect(head.headers.get("Content-Length")).toBe("10");
    expect(await readResponse(head)).toHaveLength(0);
  });

  it("returns 416 for unsatisfiable ranges", async () => {
    const { ctx } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const data = utf8("0123456789abcdef");
    const info = await createUpload(ctx, { filename: "r.bin", size: data.length });
    await uploadBuffer(ctx, info.upload_id, data, 16);
    const file = await completeUpload(ctx, info.upload_id);
    const response = await serveDownload(ctx, file.file_id, "bytes=99-", "GET");
    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe(`bytes */${data.length}`);
    const multi = await serveDownload(ctx, file.file_id, "bytes=0-3,8-11", "GET");
    expect(multi.status).toBe(416);
  });

  it("fails integrity verification when a stored chunk is tampered with", async () => {
    const { ctx, mock } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const data = utf8("0123456789abcdef0123456789abcdef");
    const info = await createUpload(ctx, { filename: "tamper.bin", size: data.length });
    await uploadBuffer(ctx, info.upload_id, data, 16);
    const file = await completeUpload(ctx, info.upload_id);
    const chunks = await listFileChunks(ctx.db, file.file_id);
    mock.tamperFile(firstChunk(chunks).telegram_file_id);
    const response = await serveDownload(ctx, file.file_id, null, "GET");
    // The stream verifies each chunk before emitting it, so the failure
    // surfaces when the body is read, not when the response is built.
    await expect(readResponse(response)).rejects.toThrow();
  });
});

describe("credential rotation (TECHNICAL.md §4.3)", () => {
  it("rotates the credential while historical chunks still download via the original version", async () => {
    const { ctx, mock } = await makeTestEnv(16);
    const channel = await makeTestChannel(ctx);
    const data = utf8("0123456789abcdefghijklmnopqrstuv");
    const info = await createUpload(ctx, { filename: "rot.bin", size: data.length });
    await uploadBuffer(ctx, info.upload_id, data, 16);
    const file = await completeUpload(ctx, info.upload_id);
    const chunksBefore = await listFileChunks(ctx.db, file.file_id);
    const originalCredential = firstChunk(chunksBefore).credential_version_id;

    const rotated = await rotateCredential(ctx, channel.id, TEST_BOT_TOKEN_V2);
    expect(rotated.version).toBe(2);
    expect(rotated.id).not.toBe(originalCredential);

    // Historical chunks still reference the original version — and still download.
    const chunksAfter = await listFileChunks(ctx.db, file.file_id);
    expect(firstChunk(chunksAfter).credential_version_id).toBe(originalCredential);
    const response = await serveDownload(ctx, file.file_id, null, "GET");
    expect(Buffer.from(await readResponse(response)).toString()).toBe(Buffer.from(data).toString());
    expect(mock.messageCount(TEST_CHAT_ID)).toBe(2);

    // New uploads use the rotated credential. Different bytes, or
    // deduplication (issue #7) would reuse the historical chunks.
    const data2 = utf8("ABCDEFGHIJKLMNOPQRSTUVWXYZ012345");
    const info2 = await createUpload(ctx, { filename: "rot2.bin", size: data2.length });
    await uploadBuffer(ctx, info2.upload_id, data2, 16);
    await completeUpload(ctx, info2.upload_id);
    const chunks2 = await listFileChunks(ctx.db, info2.upload_id); // file id == upload id
    expect(firstChunk(chunks2).credential_version_id).toBe(rotated.id);
  });

  it("refuses to retire a credential version still referenced by chunks", async () => {
    const { ctx } = await makeTestEnv(16);
    const channel = await makeTestChannel(ctx);
    const data = utf8("0123456789abcdef");
    const info = await createUpload(ctx, { filename: "ref.bin", size: data.length });
    await uploadBuffer(ctx, info.upload_id, data, 16);
    await completeUpload(ctx, info.upload_id);
    const chunks = await listFileChunks(ctx.db, info.upload_id); // file id == upload id
    await expect(
      retireCredential(ctx, firstChunk(chunks).credential_version_id),
    ).rejects.toMatchObject({
      status: 409,
    });
    void channel;
  });
});

describe("logical deletion + cleanup (TECHNICAL.md §10)", () => {
  it("deletes logically at once and physically via the cleanup worker", async () => {
    const { ctx, mock } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const data = utf8("0123456789abcdefghijklmnopqrstuv");
    const info = await createUpload(ctx, { filename: "del.bin", size: data.length });
    await uploadBuffer(ctx, info.upload_id, data, 16);
    const file = await completeUpload(ctx, info.upload_id);
    expect(mock.messageCount(TEST_CHAT_ID)).toBe(2);

    const deleted = await deleteFile(ctx, file.file_id);
    expect(deleted.status).toBe("deleting");
    // Immediately unavailable to normal reads.
    await expect(getFileInfo(ctx, file.file_id)).rejects.toMatchObject({ status: 404 });
    expect((await listFiles(ctx, {})).files).toHaveLength(0);
    await expect(serveDownload(ctx, file.file_id, null, "GET")).rejects.toMatchObject({
      status: 404,
    });

    const job = await getCleanupJobStatus(ctx, deleted.cleanup_job_id);
    expect(job.items).toHaveLength(2);
    expect(job.items.every((i) => i.status === "pending")).toBe(true);

    const result = await processDueCleanupJobs(ctx);
    expect(result.jobsProcessed).toBe(1);
    expect(result.itemsDeleted).toBe(2);
    expect(mock.messageCount(TEST_CHAT_ID)).toBe(0);

    const after = await getCleanupJobStatus(ctx, deleted.cleanup_job_id);
    expect(after.status).toBe("completed");
    // Re-running the worker is safe.
    const again = await processDueCleanupJobs(ctx);
    expect(again.jobsProcessed).toBe(0);
  });

  it("cancels an upload and cleans up its accepted parts", async () => {
    const { ctx, mock } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const data = utf8("0123456789abcdef0123456789abcdef");
    const info = await createUpload(ctx, { filename: "cancel.bin", size: data.length });
    await acceptPart(ctx, info.upload_id, 0, data.slice(0, 16));
    expect(mock.messageCount(TEST_CHAT_ID)).toBe(1);
    await cancelUpload(ctx, info.upload_id);
    await expect(acceptPart(ctx, info.upload_id, 1, data.slice(16, 32))).rejects.toMatchObject({
      status: 409,
    });
    await processDueCleanupJobs(ctx);
    expect(mock.messageCount(TEST_CHAT_ID)).toBe(0);
  });

  it("reports storage stats", async () => {
    const { ctx } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const data = utf8("0123456789abcdef");
    const info = await createUpload(ctx, { filename: "stats.bin", size: data.length });
    await uploadBuffer(ctx, info.upload_id, data, 16);
    await completeUpload(ctx, info.upload_id);
    const stats = await getStorageStats(ctx);
    expect(stats.files.count).toBe(1);
    expect(stats.files.bytes).toBe(data.length);
    expect(stats.channels.enabled).toBe(1);
  });
});

describe("download Content-Disposition (inline for playable types)", () => {
  async function uploadFile(mimeType: string, filename: string) {
    const { ctx } = await makeTestEnv(16);
    await makeTestChannel(ctx);
    const data = utf8("0123456789abcdefghijklmnopqrstuvwxyz0123456789");
    const info = await createUpload(ctx, { filename, mime_type: mimeType, size: data.length });
    await uploadBuffer(ctx, info.upload_id, data, 16);
    const file = await completeUpload(ctx, info.upload_id);
    return { ctx, file, data };
  }

  it("serves video inline, octet-stream as attachment", async () => {
    const video = await uploadFile("video/mp4", "clip.mp4");
    const videoRes = await serveDownload(video.ctx, video.file.file_id, null, "GET");
    expect(videoRes.status).toBe(200);
    expect(videoRes.headers.get("Content-Disposition")).toMatch(/^inline;/);
    expect(videoRes.headers.get("Content-Disposition")).toContain("clip.mp4");

    const binary = await uploadFile("application/octet-stream", "data.bin");
    const binRes = await serveDownload(binary.ctx, binary.file.file_id, null, "GET");
    expect(binRes.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });

  it("forces attachment for video with ?download=1", async () => {
    const video = await uploadFile("video/mp4", "clip.mp4");
    const res = await serveDownload(video.ctx, video.file.file_id, null, "GET", true);
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });

  it("keeps Range and HEAD working for video, with inline disposition", async () => {
    const video = await uploadFile("video/mp4", "clip.mp4");
    const range = await serveDownload(video.ctx, video.file.file_id, "bytes=2-5", "GET");
    expect(range.status).toBe(206);
    expect(range.headers.get("Content-Range")).toBe(`bytes 2-5/${video.data.length}`);
    expect(range.headers.get("Content-Disposition")).toMatch(/^inline;/);
    expect(Buffer.from(await readResponse(range)).toString()).toBe("2345");

    const head = await serveDownload(video.ctx, video.file.file_id, "bytes=0-9", "HEAD");
    expect(head.status).toBe(206);
    expect(head.headers.get("Content-Disposition")).toMatch(/^inline;/);
    expect(await readResponse(head)).toHaveLength(0);
  });
});

describe("sha256 helper", () => {
  it("hashes consistently", async () => {
    expect(await sha256Hex(utf8("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
