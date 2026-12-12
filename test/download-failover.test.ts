// Download failover via forward-retrieval (TECHNICAL.md §9.4): when a
// chunk's own bot hard-fails, a sibling bot in the same channel
// forwards the chunk message, downloads via the fresh file_id, and
// best-effort deletes the copy. The mock enforces per-bot file_ids,
// so these tests only pass if retrieval really goes through
// forwarding. All bots post to one shared channel, like the live pool.

import { describe, expect, it } from "vitest";
import { listFileChunks } from "../src/db/repositories";
import { createChannel } from "../src/pool/service";
import { serveDownload } from "../src/storage/download-service";
import { completeUpload, createUpload } from "../src/storage/upload-service";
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
): Promise<BotSpec[]> {
  const bots: BotSpec[] = [];
  for (let i = 0; i < count; i++) {
    const botId = 3001 + i;
    const token = `mock-failover-token-${i + 1}`;
    env.mock.registerBot(token, { id: botId, username: `failover_bot_${i + 1}` });
    env.mock.registerChannel(TEST_CHAT_ID, botId);
    const channel = await createChannel(env.ctx, {
      name: `failover-bot-${i + 1}`,
      chat_id: TEST_CHAT_ID,
      bot_token: token,
    });
    bots.push({ botId, channelId: channel.id, name: channel.name });
  }
  return bots;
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

/** Upload `data` pinned to `owner` so every chunk's own bot is known. */
async function uploadPinned(
  env: Awaited<ReturnType<typeof makeTestEnv>>,
  owner: BotSpec,
  data: Uint8Array,
): Promise<string> {
  const info = await createUpload(env.ctx, {
    filename: "failover.bin",
    size: data.length,
    channel: owner.name,
  });
  await uploadBuffer(env.ctx, info.upload_id, data, 16);
  const file = await completeUpload(env.ctx, info.upload_id);
  return file.file_id;
}

describe("download failover via forward-retrieval (§9.4)", () => {
  it("retrieves a dead bot's chunks through a sibling bot, bytes identical", async () => {
    const env = await makeTestEnv(16);
    const [owner, sibling] = (await makeBots(env, 2)) as [BotSpec, BotSpec];
    const data = utf8("0123456789abcdef".repeat(4));
    const fileId = await uploadPinned(env, owner, data);
    const chunks = await listFileChunks(env.ctx.db, fileId);
    expect(chunks.every((c) => c.storage_channel_id === owner.channelId)).toBe(true);

    env.mock.failDownload(owner.botId, "authentication");
    const response = await serveDownload(env.ctx, fileId, null, "GET");
    expect(Buffer.from(await readResponse(response)).toString()).toBe(Buffer.from(data).toString());
    // Every chunk was forwarded by the sibling, then the copy deleted.
    expect(env.mock.forwardCalls).toHaveLength(chunks.length);
    expect(env.mock.forwardCalls.every((c) => c.bot_id === sibling.botId)).toBe(true);
    expect(env.mock.forwardCalls.map((c) => c.message_id).sort()).toEqual(
      chunks.map((c) => c.telegram_message_id).sort(),
    );
    expect(env.mock.deleteCalls).toHaveLength(chunks.length);
    expect(env.mock.deleteCalls.every((c) => c.bot_id === sibling.botId)).toBe(true);
    // Originals untouched; forwarded copies cleaned up.
    expect(env.mock.messageCount()).toBe(chunks.length);
  });

  it("fails over for Range reads intersecting a dead bot's chunk", async () => {
    const env = await makeTestEnv(16);
    const [owner] = (await makeBots(env, 2)) as [BotSpec, BotSpec];
    const data = utf8("0123456789abcdef".repeat(4));
    const fileId = await uploadPinned(env, owner, data);
    env.mock.failDownload(owner.botId, "permission");
    const response = await serveDownload(env.ctx, fileId, "bytes=16-31", "GET");
    expect(response.status).toBe(206);
    expect(Buffer.from(await readResponse(response)).toString()).toBe(
      Buffer.from(data.slice(16, 32)).toString(),
    );
    expect(env.mock.forwardCalls).toHaveLength(1);
  });

  it("transient failure retries the own bot and does not fail over", async () => {
    const env = await makeTestEnv(16);
    const [owner] = (await makeBots(env, 2)) as [BotSpec, BotSpec];
    const data = utf8("0123456789abcdef");
    const fileId = await uploadPinned(env, owner, data);
    env.mock.failDownload(owner.botId, "transient", 1);
    const response = await serveDownload(env.ctx, fileId, null, "GET");
    expect(Buffer.from(await readResponse(response)).toString()).toBe(Buffer.from(data).toString());
    expect(env.mock.forwardCalls).toHaveLength(0);
  });

  it("transient failure past bounded retries fails over to a sibling", async () => {
    const env = await makeTestEnv(16);
    const [owner] = (await makeBots(env, 2)) as [BotSpec, BotSpec];
    const data = utf8("0123456789abcdef");
    const fileId = await uploadPinned(env, owner, data);
    env.mock.failDownload(owner.botId, "transient");
    const response = await serveDownload(env.ctx, fileId, null, "GET");
    expect(Buffer.from(await readResponse(response)).toString()).toBe(Buffer.from(data).toString());
    expect(env.mock.forwardCalls).toHaveLength(1);
  });

  it("rate limiting never fails over", async () => {
    const env = await makeTestEnv(16);
    const [owner] = (await makeBots(env, 2)) as [BotSpec, BotSpec];
    const data = utf8("0123456789abcdef");
    const fileId = await uploadPinned(env, owner, data);
    env.mock.failDownload(owner.botId, "rate_limited");
    const response = await serveDownload(env.ctx, fileId, null, "GET");
    await expect(readResponse(response)).rejects.toThrow(/rate_limited/);
    expect(env.mock.forwardCalls).toHaveLength(0);
  });

  it("no sibling destination: clear error, as before", async () => {
    const env = await makeTestEnv(16);
    const [owner] = (await makeBots(env, 1)) as [BotSpec];
    const data = utf8("0123456789abcdef");
    const fileId = await uploadPinned(env, owner, data);
    env.mock.failDownload(owner.botId, "authentication");
    const response = await serveDownload(env.ctx, fileId, null, "GET");
    await expect(readResponse(response)).rejects.toThrow(/no sibling bot/);
    expect(env.mock.forwardCalls).toHaveLength(0);
  });

  it("first sibling hard-fails, second sibling succeeds", async () => {
    const env = await makeTestEnv(16);
    const [owner, first, second] = (await makeBots(env, 3)) as [BotSpec, BotSpec, BotSpec];
    const data = utf8("0123456789abcdef");
    const fileId = await uploadPinned(env, owner, data);
    env.mock.failDownload(owner.botId, "authentication");
    env.mock.failForward(first.botId, "permission");
    const response = await serveDownload(env.ctx, fileId, null, "GET");
    expect(Buffer.from(await readResponse(response)).toString()).toBe(Buffer.from(data).toString());
    expect(env.mock.forwardCalls.map((c) => c.bot_id)).toEqual([first.botId, second.botId]);
  });

  it("forwarded-copy delete is best-effort: failure is ignored", async () => {
    const env = await makeTestEnv(16);
    const [owner, sibling] = (await makeBots(env, 2)) as [BotSpec, BotSpec];
    const data = utf8("0123456789abcdef");
    const fileId = await uploadPinned(env, owner, data);
    env.mock.failDownload(owner.botId, "authentication");
    env.mock.failDelete(sibling.botId, "permission");
    const response = await serveDownload(env.ctx, fileId, null, "GET");
    expect(Buffer.from(await readResponse(response)).toString()).toBe(Buffer.from(data).toString());
    expect(env.mock.deleteCalls).toHaveLength(1);
    // The copy remains visible in the channel — accepted for v1.
    expect(env.mock.messageCount()).toBe(2);
  });

  it("missing chunk credential fails over to a sibling", async () => {
    const env = await makeTestEnv(16);
    const [owner] = (await makeBots(env, 2)) as [BotSpec, BotSpec];
    const data = utf8("0123456789abcdef");
    const fileId = await uploadPinned(env, owner, data);
    const [chunk] = await listFileChunks(env.ctx.db, fileId);
    await env.db
      .prepare("UPDATE bot_credentials SET token_ciphertext = ? WHERE id = ?")
      .bind("not-a-ciphertext", chunk?.credential_version_id)
      .run();
    const response = await serveDownload(env.ctx, fileId, null, "GET");
    expect(Buffer.from(await readResponse(response)).toString()).toBe(Buffer.from(data).toString());
    expect(env.mock.forwardCalls).toHaveLength(1);
  });
});
