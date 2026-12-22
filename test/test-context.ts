// Shared test setup: a fresh D1 (real migration), a mock Telegram
// server, and an AppContext wired to both. Chunk size is deliberately
// tiny (16 bytes) so multi-chunk flows stay cheap; the production
// default is 16 MiB and is covered by the chunk-math tests.

import { createApiToken } from "../src/auth/api-tokens";
import { importMasterKeyMaterial } from "../src/config";
import type { AppContext } from "../src/context";
import { base64Encode, randomBytes } from "../src/crypto/utils";
import { RequestLog } from "../src/observability";
import { createChannel } from "../src/pool/service";
import type { EdgeCache } from "../src/storage/edge-cache";
import { createTestDb } from "./helpers";
import { MockTelegramServer } from "./mock-telegram";

export const TEST_BOT_TOKEN = "mock-bot-token-1";
export const TEST_BOT_TOKEN_V2 = "mock-bot-token-1-rotated";
export const TEST_BOT_ID = 1001;
export const TEST_CHAT_ID = "-1000000001";

/** In-memory Workers Cache API stand-in: one colo, clone on read/write. */
export function makeFakeEdgeCache(): EdgeCache & { entries: Map<string, Response> } {
  const entries = new Map<string, Response>();
  return {
    entries,
    async match(key) {
      return entries.get(key)?.clone();
    },
    async put(key, response) {
      entries.set(key, response.clone());
    },
    async delete(key) {
      return entries.delete(key);
    },
  };
}

export interface TestEnv {
  ctx: AppContext;
  edgeCache: ReturnType<typeof makeFakeEdgeCache>;
  mock: MockTelegramServer;
  db: D1Database;
  /** Base64 master key the ctx was built from, so router Envs can match it. */
  masterKeyB64: string;
}

export async function makeTestEnv(chunkSize = 16): Promise<TestEnv> {
  const db = createTestDb();
  const mock = new MockTelegramServer();
  mock.registerBot(TEST_BOT_TOKEN, { id: TEST_BOT_ID, username: "test_bot" });
  mock.registerBot(TEST_BOT_TOKEN_V2, { id: TEST_BOT_ID, username: "test_bot" });
  mock.registerChannel(TEST_CHAT_ID, TEST_BOT_ID);
  const masterKeyB64 = base64Encode(randomBytes(32));
  const master = await importMasterKeyMaterial(masterKeyB64);
  const log = new RequestLog(crypto.randomUUID());
  const edgeCache = makeFakeEdgeCache();
  const ctx: AppContext = {
    db,
    config: {
      chunkSize,
      maxFileSize: 1024 * 1024,
      uploadTtlSeconds: 3600,
      downloadTtlSeconds: 900,
      maxConcurrentTelegramOperations: 2,
      maxPartRetries: 3,
      cleanupBatchSize: 25,
      apiDocsEnabled: true,
      telegramPreserveFilenames: false,
    },
    signingSecret: "test-signing-secret-0123456789abcdef",
    masterKey: master.key,
    masterKeyBytes: master.bytes,
    masterKeyVersion: "1",
    log,
    actor: null,
    telegramFactory: (token, _maxConcurrent, options) =>
      mock.clientFor(
        token,
        (event) => {
          log.recordTelegram(event);
          options?.observer?.(event);
        },
        options?.channelId ?? null,
      ),
    now: () => new Date(),
    edgeCache,
  };
  return { ctx, mock, db, masterKeyB64, edgeCache };
}

export async function makeTestChannel(
  ctx: AppContext,
  name = "test-channel",
  chatId = TEST_CHAT_ID,
) {
  return createChannel(ctx, { name, chat_id: chatId, bot_token: TEST_BOT_TOKEN });
}

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Upload a whole buffer through the service layer, part by part. */
export async function uploadBuffer(
  ctx: AppContext,
  uploadId: string,
  data: Uint8Array,
  chunkSize: number,
): Promise<void> {
  const { acceptPart } = await import("../src/storage/upload-service");
  const total = Math.ceil(data.length / chunkSize);
  for (let part = 0; part < total; part++) {
    const start = part * chunkSize;
    const end = Math.min(start + chunkSize, data.length);
    await acceptPart(ctx, uploadId, part, data.slice(start, end));
  }
}

export async function makeAdminToken(ctx: AppContext): Promise<string> {
  const { plaintext } = await createApiToken(
    ctx.db,
    "test-admin",
    [
      "uploads:create",
      "uploads:read",
      "uploads:complete",
      "uploads:cancel",
      "files:read",
      "files:download",
      "files:delete",
      "channels:read",
      "channels:write",
      "channels:delete",
      "credentials:write",
      "stats:read",
    ],
    null,
    new Date().toISOString(),
  );
  return plaintext;
}
