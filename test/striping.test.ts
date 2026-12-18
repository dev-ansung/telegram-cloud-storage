// Chunk striping (TECHNICAL.md §5): weighted round-robin placement,
// one part in flight per bot in the dashboard scheduler, transparent
// mid-upload re-placement on hard bot failure, cross-bot download and
// cleanup. All bots post to one shared channel, like the live pool.

import { describe, expect, it, vi } from "vitest";
import { listFileChunks, listUploadCandidates } from "../src/db/repositories";
import { createChannel } from "../src/pool/service";
import { assignParts } from "../src/pool/striping";
import { processDueCleanupJobs } from "../src/storage/cleanup-service";
import { serveDownload } from "../src/storage/download-service";
import { deleteFile } from "../src/storage/file-service";
import {
  acceptPart,
  completeUpload,
  createUpload,
  getUploadStatus,
} from "../src/storage/upload-service";
import { uploadParts } from "../web/src/lib/upload-parts";
import { TEST_CHAT_ID, concat, makeTestEnv, uploadBuffer, utf8 } from "./test-context";

interface BotSpec {
  botId: number;
  channelId: string;
  name: string;
}

/** Register `count` bots as admins of the shared test channel. */
async function makeBots(
  env: Awaited<ReturnType<typeof makeTestEnv>>,
  count: number,
  priorities: number[] = [],
): Promise<BotSpec[]> {
  const bots: BotSpec[] = [];
  for (let i = 0; i < count; i++) {
    const botId = 2001 + i;
    const token = `mock-stripe-token-${i + 1}`;
    env.mock.registerBot(token, { id: botId, username: `stripe_bot_${i + 1}` });
    env.mock.registerChannel(TEST_CHAT_ID, botId);
    const channel = await createChannel(env.ctx, {
      name: `stripe-bot-${i + 1}`,
      chat_id: TEST_CHAT_ID,
      bot_token: token,
      priority: priorities[i] ?? 100,
    });
    bots.push({ botId, channelId: channel.id, name: channel.name });
  }
  return bots;
}

function countsByChannel(assignments: Array<{ channel_id: string }>): number[] {
  const counts = new Map<string, number>();
  for (const a of assignments) counts.set(a.channel_id, (counts.get(a.channel_id) ?? 0) + 1);
  return [...counts.values()].sort((a, b) => a - b);
}

async function readResponse(response: Response): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) parts.push(value);
  }
  return concat(parts);
}

describe("striping placement (§5.1)", () => {
  it("assignParts spreads evenly at equal priority and proportionally when weighted", () => {
    const equal = [1, 2, 3, 4].map((i) => ({ id: `ch_${i}`, name: `b${i}`, priority: 100 }));
    const assigned = assignParts(equal, 10);
    expect(countsByChannel(assigned.map((channel_id) => ({ channel_id })))).toEqual([2, 2, 3, 3]);
    const weighted = assignParts(
      [
        { id: "ch_a", name: "a", priority: 200 },
        { id: "ch_b", name: "b", priority: 100 },
      ],
      9,
    );
    expect(weighted.filter((id) => id === "ch_a")).toHaveLength(6);
    expect(weighted.filter((id) => id === "ch_b")).toHaveLength(3);
  });

  it("stripes a 10-part upload across 4 bots and records per-chunk origins", async () => {
    const env = await makeTestEnv(16);
    const bots = await makeBots(env, 4);
    // Distinct chunks: repeated bytes would deduplicate (issue #7).
    const data = Uint8Array.from({ length: 160 }, (_, i) => i);
    const info = await createUpload(env.ctx, { filename: "stripe.bin", size: data.length });
    expect(info.total_chunks).toBe(10);
    expect(info.part_assignments).toHaveLength(10);
    expect(countsByChannel(info.part_assignments)).toEqual([2, 2, 3, 3]);

    await uploadBuffer(env.ctx, info.upload_id, data, 16);
    const file = await completeUpload(env.ctx, info.upload_id);
    const chunks = await listFileChunks(env.ctx.db, file.file_id);
    for (const chunk of chunks) {
      expect(chunk.storage_channel_id).toBe(info.part_assignments[chunk.part_number]?.channel_id);
    }
    for (const bot of bots) {
      const expected = info.part_assignments.filter((a) => a.channel_id === bot.channelId).length;
      expect(env.mock.messageCountByBot(bot.botId)).toBe(expected);
    }
  });

  it("weights placement by priority (200 vs 100 over 9 parts is 6/3)", async () => {
    const env = await makeTestEnv(16);
    const bots = await makeBots(env, 2, [200, 100]);
    const info = await createUpload(env.ctx, { filename: "w.bin", size: 16 * 9 });
    const heavy = bots[0] as BotSpec;
    const light = bots[1] as BotSpec;
    expect(info.part_assignments.filter((a) => a.channel_id === heavy.channelId)).toHaveLength(6);
    expect(info.part_assignments.filter((a) => a.channel_id === light.channelId)).toHaveLength(3);
  });

  it("single-bot pool behaves as before: every part on the one bot", async () => {
    const env = await makeTestEnv(16);
    const bots = await makeBots(env, 1);
    const data = utf8("0123456789abcdef".repeat(4));
    const info = await createUpload(env.ctx, { filename: "one.bin", size: data.length });
    expect(info.part_assignments.every((a) => a.channel_id === bots[0]?.channelId)).toBe(true);
    await uploadBuffer(env.ctx, info.upload_id, data, 16);
    const file = await completeUpload(env.ctx, info.upload_id);
    const response = await serveDownload(env.ctx, file.file_id, null, "GET");
    expect(Buffer.from(await readResponse(response)).toString()).toBe(Buffer.from(data).toString());
  });

  it("pinned destination keeps every chunk; failover opt-in controls re-placement", async () => {
    const env = await makeTestEnv(16);
    const bots = await makeBots(env, 3);
    const pinned = bots[1] as BotSpec;
    const data = utf8("0123456789abcdef".repeat(3));
    const info = await createUpload(env.ctx, {
      filename: "pin.bin",
      size: data.length,
      channel: pinned.name,
    });
    expect(info.part_assignments.every((a) => a.channel_id === pinned.channelId)).toBe(true);
    env.mock.failSend(pinned.botId, "permission");
    // No failover opt-in: hard failure surfaces, nothing re-places.
    await expect(acceptPart(env.ctx, info.upload_id, 0, data.slice(0, 16))).rejects.toThrow(
      /no healthy bot/,
    );
    const status = await getUploadStatus(env.ctx, info.upload_id);
    expect(status.part_assignments.every((a) => a.channel_id === pinned.channelId)).toBe(true);

    const info2 = await createUpload(env.ctx, {
      filename: "pin2.bin",
      size: data.length,
      channel: pinned.name,
      allow_failover: true,
    });
    const accepted = await acceptPart(env.ctx, info2.upload_id, 0, data.slice(0, 16));
    expect(accepted.channel_id).not.toBe(pinned.channelId);
    expect(accepted.part_assignments).toBeDefined();
  });
});

describe("mid-upload bot failure (§5.2)", () => {
  it("re-places unlanded chunks transparently when a bot hard-fails on part 3", async () => {
    const env = await makeTestEnv(16);
    const bots = await makeBots(env, 4);
    const data = utf8("0123456789".repeat(16));
    const info = await createUpload(env.ctx, { filename: "fail.bin", size: data.length });
    await acceptPart(env.ctx, info.upload_id, 0, data.slice(0, 16));
    await acceptPart(env.ctx, info.upload_id, 1, data.slice(16, 32));

    const deadChannelId = info.part_assignments[2]?.channel_id as string;
    const deadBot = bots.find((b) => b.channelId === deadChannelId) as BotSpec;
    env.mock.failSend(deadBot.botId, "permission");

    // The PUT itself succeeds on another bot; the client sees no error.
    const accepted = await acceptPart(env.ctx, info.upload_id, 2, data.slice(32, 48));
    expect(accepted.channel_id).not.toBe(deadChannelId);
    expect(accepted.part_assignments).toBeDefined();

    const status = await getUploadStatus(env.ctx, info.upload_id);
    for (const a of status.part_assignments) {
      if (a.part_number >= 2) expect(a.channel_id).not.toBe(deadChannelId);
    }
    const candidates = await listUploadCandidates(env.ctx.db, info.upload_id);
    expect(candidates.find((c) => c.storage_channel_id === deadChannelId)?.state).toBe("failed");

    // Finish the upload; landed parts on the dead bot stay put.
    for (const part of status.missing_chunks) {
      await acceptPart(env.ctx, info.upload_id, part, data.slice(part * 16, (part + 1) * 16));
    }
    const file = await completeUpload(env.ctx, info.upload_id);
    const response = await serveDownload(env.ctx, file.file_id, null, "GET");
    expect(Buffer.from(await readResponse(response)).toString()).toBe(Buffer.from(data).toString());
  });

  it("transient failure retries the same bot and does not re-place", async () => {
    const env = await makeTestEnv(16);
    const bots = await makeBots(env, 3);
    const data = utf8("0123456789abcdef".repeat(3));
    const info = await createUpload(env.ctx, { filename: "t.bin", size: data.length });
    const firstChannel = info.part_assignments[0]?.channel_id as string;
    const firstBot = bots.find((b) => b.channelId === firstChannel) as BotSpec;
    env.mock.failSend(firstBot.botId, "transient", 1);
    const accepted = await acceptPart(env.ctx, info.upload_id, 0, data.slice(0, 16));
    expect(accepted.channel_id).toBe(firstChannel);
    expect(accepted.part_assignments).toBeUndefined();
    const status = await getUploadStatus(env.ctx, info.upload_id);
    expect(status.part_assignments).toEqual(info.part_assignments);
  });

  it("rate limiting never re-places; the part retries later on the same bot", async () => {
    const env = await makeTestEnv(16);
    const bots = await makeBots(env, 3);
    const data = utf8("0123456789abcdef".repeat(3));
    const info = await createUpload(env.ctx, { filename: "rl.bin", size: data.length });
    const firstChannel = info.part_assignments[0]?.channel_id as string;
    const firstBot = bots.find((b) => b.channelId === firstChannel) as BotSpec;
    env.mock.failSend(firstBot.botId, "rate_limited", 1);
    await expect(acceptPart(env.ctx, info.upload_id, 0, data.slice(0, 16))).rejects.toThrow(
      /rate_limited/,
    );
    const status = await getUploadStatus(env.ctx, info.upload_id);
    expect(status.part_assignments).toEqual(info.part_assignments);
    const accepted = await acceptPart(env.ctx, info.upload_id, 0, data.slice(0, 16));
    expect(accepted.channel_id).toBe(firstChannel);
  });

  it("fails clearly when no healthy bot remains, and resume works after recovery", async () => {
    const env = await makeTestEnv(16);
    const bots = await makeBots(env, 2);
    const data = utf8("0123456789abcdef".repeat(2));
    const info = await createUpload(env.ctx, { filename: "dead.bin", size: data.length });
    for (const bot of bots) env.mock.failSend(bot.botId, "authentication");
    await expect(acceptPart(env.ctx, info.upload_id, 0, data.slice(0, 16))).rejects.toThrow(
      /no healthy bot/,
    );
    for (const bot of bots) env.mock.clearSendFailure(bot.botId);
    await uploadBuffer(env.ctx, info.upload_id, data, 16);
    const file = await completeUpload(env.ctx, info.upload_id);
    expect(file.chunk_count).toBe(2);
  });
});

describe("striped download, cleanup, resume", () => {
  it("downloads and range-reads a striped file across bots", async () => {
    const env = await makeTestEnv(16);
    await makeBots(env, 4);
    const data = utf8("abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ");
    const info = await createUpload(env.ctx, { filename: "dl.bin", size: data.length });
    await uploadBuffer(env.ctx, info.upload_id, data, 16);
    const file = await completeUpload(env.ctx, info.upload_id);
    const full = await serveDownload(env.ctx, file.file_id, null, "GET");
    expect(Buffer.from(await readResponse(full)).toString()).toBe(Buffer.from(data).toString());
    const range = await serveDownload(env.ctx, file.file_id, "bytes=14-33", "GET");
    expect(range.status).toBe(206);
    expect(Buffer.from(await readResponse(range)).toString()).toBe(
      Buffer.from(data.slice(14, 34)).toString(),
    );
  });

  it("cleanup deletes each chunk through its own bot", async () => {
    const env = await makeTestEnv(16);
    const bots = await makeBots(env, 4);
    // Distinct chunks: repeated bytes would deduplicate (issue #7).
    const data = Uint8Array.from({ length: 160 }, (_, i) => i);
    const info = await createUpload(env.ctx, { filename: "clean.bin", size: data.length });
    await uploadBuffer(env.ctx, info.upload_id, data, 16);
    const file = await completeUpload(env.ctx, info.upload_id);
    const chunks = await listFileChunks(env.ctx.db, file.file_id);
    const botByChannel = new Map(bots.map((b) => [b.channelId, b.botId]));
    const expectedDeleteBot = new Map(
      chunks.map((c) => [c.telegram_message_id, botByChannel.get(c.storage_channel_id)]),
    );
    await deleteFile(env.ctx, file.file_id);
    const result = await processDueCleanupJobs(env.ctx);
    expect(result.itemsDeleted).toBe(10);
    expect(env.mock.messageCount(TEST_CHAT_ID)).toBe(0);
    expect(env.mock.deleteCalls).toHaveLength(10);
    for (const call of env.mock.deleteCalls) {
      expect(call.bot_id).toBe(expectedDeleteBot.get(call.message_id));
    }
    expect(new Set(env.mock.deleteCalls.map((c) => c.bot_id)).size).toBe(4);
  });

  it("resume of a striped session reuses the same assignment map", async () => {
    const env = await makeTestEnv(16);
    await makeBots(env, 4);
    // Distinct chunks: repeated bytes would deduplicate (issue #7).
    const data = Uint8Array.from({ length: 160 }, (_, i) => i);
    const info = await createUpload(env.ctx, { filename: "resume.bin", size: data.length });
    await acceptPart(env.ctx, info.upload_id, 0, data.slice(0, 16));
    await acceptPart(env.ctx, info.upload_id, 5, data.slice(80, 96));
    const status = await getUploadStatus(env.ctx, info.upload_id);
    expect(status.part_assignments).toEqual(info.part_assignments);
    expect(status.missing_chunks).toEqual([1, 2, 3, 4, 6, 7, 8, 9]);
    for (const part of status.missing_chunks) {
      await acceptPart(env.ctx, info.upload_id, part, data.slice(part * 16, (part + 1) * 16));
    }
    const file = await completeUpload(env.ctx, info.upload_id);
    const chunks = await listFileChunks(env.ctx.db, file.file_id);
    for (const chunk of chunks) {
      expect(chunk.storage_channel_id).toBe(info.part_assignments[chunk.part_number]?.channel_id);
    }
  });
});

describe("dashboard scheduler: one part in flight per bot", () => {
  it("parallelizes across bots, never within one bot, and re-schedules on re-placement", async () => {
    const file = new File([new Uint8Array(16 * 6)], "sched.bin");
    const assignments = new Map([
      [0, "ch_a"],
      [1, "ch_b"],
      [2, "ch_a"],
      [3, "ch_b"],
      [4, "ch_a"],
      [5, "ch_b"],
    ]);
    const inFlightByBot = new Map<string, number>();
    const maxByBot = new Map<string, number>();
    let maxTotal = 0;
    let total = 0;
    const resolvers = new Map<number, () => void>();
    const fetchStub = vi.fn((url: string) => {
      const part = Number(url.split("/").pop()?.split("?")[0]);
      const bot = assignments.get(part) ?? "default";
      total += 1;
      maxTotal = Math.max(maxTotal, total);
      const now = (inFlightByBot.get(bot) ?? 0) + 1;
      inFlightByBot.set(bot, now);
      maxByBot.set(bot, Math.max(maxByBot.get(bot) ?? 0, now));
      return new Promise<Response>((resolve) => {
        resolvers.set(part, () => {
          total -= 1;
          inFlightByBot.set(bot, (inFlightByBot.get(bot) ?? 1) - 1);
          // Part 0's PUT re-placed ch_a's remaining parts onto ch_b.
          const body =
            part === 0
              ? {
                  part_assignments: [2, 4].map((p) => ({
                    part_number: p,
                    channel_id: "ch_b",
                    channel: "b",
                  })),
                }
              : {};
          resolve(new Response(JSON.stringify(body), { status: 200 }));
        });
      });
    });
    vi.stubGlobal("fetch", fetchStub);
    try {
      const progress: number[] = [];
      const done = uploadParts(
        file,
        {
          uploadId: "upl_test",
          chunkSize: 16,
          totalParts: 6,
          parts: [0, 1, 2, 3, 4, 5],
          capability: "cap",
          assignments,
        },
        new AbortController(),
        (doneCount) => progress.push(doneCount),
      );
      // Let the scheduler launch, then drain parts as they appear.
      let finished = false;
      void done.then(
        () => {
          finished = true;
        },
        () => {
          finished = true;
        },
      );
      for (let guard = 0; guard < 200 && !finished; guard++) {
        await new Promise((r) => setTimeout(r, 1));
        for (const [part, resolve] of [...resolvers]) {
          resolvers.delete(part);
          resolve();
        }
      }
      await done;
      expect(maxTotal).toBe(2); // two bots, two in flight
      expect(maxByBot.get("ch_a")).toBe(1);
      expect(maxByBot.get("ch_b")).toBe(1);
      expect(progress[progress.length - 1]).toBe(6);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
