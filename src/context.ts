// Application context shared by all services (TECHNICAL.md §3).
// Built once per request from the Worker Env: validated config, the
// imported master encryption key, the signing secret, the D1 binding, and
// a Telegram client factory (real by default; injectable in tests).

import { type AppConfig, importMasterKey, parseConfig, requireSigningSecret } from "./config";
import type { TelegramClientFactory } from "./telegram/client";
import { createTelegramClient } from "./telegram/client";

export interface AppContext {
  db: D1Database;
  config: AppConfig;
  signingSecret: string;
  masterKey: CryptoKey;
  masterKeyVersion: string;
  telegramFactory: TelegramClientFactory;
  /** Clock, injectable in tests; defaults to the real current time. */
  now: () => Date;
}

export interface Env {
  DB: D1Database;
  SIGNING_SECRET: string;
  MASTER_ENCRYPTION_KEY: string;
  CHUNK_SIZE?: string;
  MAX_FILE_SIZE?: string;
  UPLOAD_TTL_SECONDS?: string;
  DOWNLOAD_TTL_SECONDS?: string;
  MAX_CONCURRENT_TELEGRAM_OPERATIONS?: string;
  MAX_PART_RETRIES?: string;
  CLEANUP_BATCH_SIZE?: string;
}

export async function buildContext(
  env: Env,
  overrides?: Partial<Pick<AppContext, "telegramFactory" | "now">>,
): Promise<AppContext> {
  const config = parseConfig({
    CHUNK_SIZE: env.CHUNK_SIZE,
    MAX_FILE_SIZE: env.MAX_FILE_SIZE,
    UPLOAD_TTL_SECONDS: env.UPLOAD_TTL_SECONDS,
    DOWNLOAD_TTL_SECONDS: env.DOWNLOAD_TTL_SECONDS,
    MAX_CONCURRENT_TELEGRAM_OPERATIONS: env.MAX_CONCURRENT_TELEGRAM_OPERATIONS,
    MAX_PART_RETRIES: env.MAX_PART_RETRIES,
    CLEANUP_BATCH_SIZE: env.CLEANUP_BATCH_SIZE,
  });
  const masterKey = await importMasterKey(env.MASTER_ENCRYPTION_KEY);
  return {
    db: env.DB,
    config,
    signingSecret: requireSigningSecret(env.SIGNING_SECRET),
    masterKey,
    masterKeyVersion: "1",
    telegramFactory: overrides?.telegramFactory ?? createTelegramClient,
    now: overrides?.now ?? (() => new Date()),
  };
}

export function nowIso(ctx: AppContext): string {
  return ctx.now().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}${crypto.randomUUID()}`;
}
