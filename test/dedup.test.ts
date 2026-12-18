// Chunk deduplication Phase 1 (issue #7, TECHNICAL.md §8.7): reuse of
// confirmed chunks, and the races that must never delete live content.

import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto/utils";
import { run } from "../src/db/index";
import { claimPhysicalRetirement, insertReusedPart } from "../src/db/physical-chunks";
import { listFileChunks } from "../src/db/repositories";
import { createChannel } from "../src/pool/service";
import { processDueCleanupJobs } from "../src/storage/cleanup-service";
import { serveDownload } from "../src/storage/download-service";
import { deleteFile } from "../src/storage/file-service";
import {
  acceptPart,
  cancelUpload,
  completeUpload,
  createUpload,
  reclaimExpiredUploads,
} from "../src/storage/upload-service";
import { TEST_CHAT_ID, concat, makeTestChannel, makeTestEnv, utf8 } from "./test-context";

type Env = Awaited<ReturnType<typeof makeTestEnv>>;
const A = utf8("A".repeat(16));
const B = utf8("B".repeat(16));
const C = utf8("C".repeat(16));
const D = utf8("D".repeat(16));

async function upload(env: Env, name: string, parts: Uint8Array[], channel?: string) {
  const info = await createUpload(env.ctx, {
    filename: name,
    size: parts.length * 16,
    ...(channel ? { channel } : {}),
  });
  const accepted = [];
  for (let i = 0; i < parts.length; i++) {
    accepted.push(await acceptPart(env.ctx, info.upload_id, i, parts[i] as Uint8Array));
  }
  return { info, accepted, file: await completeUpload(env.ctx, info.upload_id) };
}

async function download(env: Env, fileId: string, range: string | null = null): Promise<string> {
  const response = await serveDownload(env.ctx, fileId, range, "GET");
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const parts: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) parts.push(value);
  }
  return Buffer.from(concat(parts)).toString();
}

describe("chunk deduplication (§8.7)", () => {
  it("[A,B,C], [A,B,D], [A,B,C] send four documents, read byte-correct", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const one = await upload(env, "one.bin", [A, B, C]);
    const two = await upload(env, "two.bin", [A, B, D]);
    const three = await upload(env, "three.bin", [A, B, C]);
    expect(env.mock.sendCalls).toHaveLength(4);
    expect(env.mock.messageCount()).toBe(4);
    expect(new Set([one.file.file_id, two.file.file_id, three.file.file_id]).size).toBe(3);
    expect(two.accepted.map((a) => a.deduplicated ?? false)).toEqual([true, true, false]);
    expect(three.accepted.every((a) => a.deduplicated)).toBe(true);
    expect(await download(env, two.file.file_id)).toBe(
      "A".repeat(16) + "B".repeat(16) + "D".repeat(16),
    );
    expect(await download(env, three.file.file_id, "bytes=8-23")).toBe(
      "A".repeat(8) + "B".repeat(8),
    );
    const chunks = await listFileChunks(env.ctx.db, three.file.file_id);
    expect(chunks.every((c) => c.physical_chunk_id)).toBe(true);
  });

  it("survivor stays readable after duplicate delete + staging cancel", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const one = await upload(env, "one.bin", [A, B]);
    const two = await upload(env, "two.bin", [A, B]);
    const staging = await createUpload(env.ctx, { filename: "s.bin", size: 16 });
    await acceptPart(env.ctx, staging.upload_id, 0, A);
    await deleteFile(env.ctx, one.file.file_id);
    await cancelUpload(env.ctx, staging.upload_id);
    await processDueCleanupJobs(env.ctx);
    expect(env.mock.messageCount()).toBe(2);
    expect(env.mock.deleteCalls).toHaveLength(0);
    expect(await download(env, two.file.file_id)).toBe("A".repeat(16) + "B".repeat(16));

    // Final reference goes: physical deletion happens, and re-running
    // cleanup is a no-op.
    await deleteFile(env.ctx, two.file.file_id);
    await processDueCleanupJobs(env.ctx);
    expect(env.mock.messageCount()).toBe(0);
    await processDueCleanupJobs(env.ctx);
    expect(env.mock.messageCount()).toBe(0);
  });

  it("retirement claimed first: reuse cannot reference the dying message", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const one = await upload(env, "one.bin", [A]);
    const [chunk] = await listFileChunks(env.ctx.db, one.file.file_id);
    await deleteFile(env.ctx, one.file.file_id);
    const claim = await claimPhysicalRetirement(
      env.ctx.db,
      chunk?.storage_channel_id as string,
      chunk?.telegram_message_id as number,
    );
    expect(claim.kind).toBe("claimed");
    const two = await upload(env, "two.bin", [A]);
    expect(two.accepted[0]?.deduplicated).toBeUndefined();
    expect(env.mock.sendCalls).toHaveLength(2);
    await processDueCleanupJobs(env.ctx); // deletes only the old message
    expect(env.mock.messageCount()).toBe(1);
    expect(await download(env, two.file.file_id)).toBe("A".repeat(16));
  });

  it("reuse first: cleanup of the source skips physical deletion", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const one = await upload(env, "one.bin", [A]);
    const staging = await createUpload(env.ctx, { filename: "s.bin", size: 16 });
    const accepted = await acceptPart(env.ctx, staging.upload_id, 0, A);
    expect(accepted.deduplicated).toBe(true);
    await deleteFile(env.ctx, one.file.file_id);
    await processDueCleanupJobs(env.ctx);
    expect(env.mock.messageCount()).toBe(1);
    const file = await completeUpload(env.ctx, staging.upload_id);
    expect(await download(env, file.file_id)).toBe("A".repeat(16));
  });

  it("concurrent identical uploads make one send and two correct files", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const s1 = await createUpload(env.ctx, { filename: "1.bin", size: 16 });
    const s2 = await createUpload(env.ctx, { filename: "2.bin", size: 16 });
    await Promise.all([
      acceptPart(env.ctx, s1.upload_id, 0, A),
      acceptPart(env.ctx, s2.upload_id, 0, A),
    ]);
    expect(env.mock.sendCalls).toHaveLength(1);
    for (const s of [s1, s2]) {
      const file = await completeUpload(env.ctx, s.upload_id);
      expect(await download(env, file.file_id)).toBe("A".repeat(16));
    }
  });

  it("pinned sends fresh; different bytes of the same size never reuse", async () => {
    const env = await makeTestEnv(16);
    const channel = await makeTestChannel(env.ctx);
    await upload(env, "one.bin", [A]);
    const pinned = await upload(env, "p.bin", [A], channel.name);
    expect(pinned.accepted[0]?.deduplicated).toBeUndefined();
    const other = await upload(env, "o.bin", [B]);
    expect(other.accepted[0]?.deduplicated).toBeUndefined();
    expect(env.mock.sendCalls).toHaveLength(3);
  });

  it("a reuse landing after cancel leaks no reference", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const one = await upload(env, "one.bin", [A]);
    const staging = await createUpload(env.ctx, { filename: "s.bin", size: 16 });
    await cancelUpload(env.ctx, staging.upload_id);
    const landed = await insertReusedPart(
      env.ctx.db,
      staging.upload_id,
      0,
      await sha256Hex(A),
      16,
      new Date().toISOString(),
    );
    expect(landed).toBe(false);
    await deleteFile(env.ctx, one.file.file_id);
    await processDueCleanupJobs(env.ctx);
    expect(env.mock.messageCount()).toBe(0);
  });

  it("expiry releases the staging reference so cleanup can delete", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const one = await upload(env, "one.bin", [A]);
    const staging = await createUpload(env.ctx, { filename: "s.bin", size: 16 });
    await acceptPart(env.ctx, staging.upload_id, 0, A);
    await deleteFile(env.ctx, one.file.file_id);
    await processDueCleanupJobs(env.ctx);
    expect(env.mock.messageCount()).toBe(1); // staging still references it
    await run(
      env.ctx.db,
      "UPDATE upload_sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?",
      staging.upload_id,
    );
    expect(await reclaimExpiredUploads(env.ctx)).toBe(1);
    await processDueCleanupJobs(env.ctx);
    expect(env.mock.messageCount()).toBe(0);
  });

  it("a chunk repeated inside one file is stored and deleted once", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    const one = await upload(env, "one.bin", [A, A, A]);
    expect(env.mock.sendCalls).toHaveLength(1);
    expect(await download(env, one.file.file_id)).toBe("A".repeat(48));
    await deleteFile(env.ctx, one.file.file_id);
    await processDueCleanupJobs(env.ctx);
    expect(env.mock.messageCount()).toBe(0);
    expect(env.mock.deleteCalls).toHaveLength(1);
  });

  it("a reused chunk still failovers through a sibling bot", async () => {
    const env = await makeTestEnv(16);
    const bots = [];
    for (let i = 0; i < 2; i++) {
      const botId = 4001 + i;
      env.mock.registerBot(`mock-dedup-token-${i}`, { id: botId, username: `dedup_bot_${i}` });
      env.mock.registerChannel(TEST_CHAT_ID, botId);
      bots.push(
        await createChannel(env.ctx, {
          name: `dedup-bot-${i}`,
          chat_id: TEST_CHAT_ID,
          bot_token: `mock-dedup-token-${i}`,
        }),
      );
    }
    const owner = bots[0] as (typeof bots)[number];
    await upload(env, "one.bin", [A], owner.name); // pinned origin known
    const two = await upload(env, "two.bin", [A]);
    expect(two.accepted[0]?.deduplicated).toBe(true);
    env.mock.failDownload(4001, "authentication");
    expect(await download(env, two.file.file_id)).toBe("A".repeat(16));
    expect(env.mock.forwardCalls).toHaveLength(1);
  });
});
