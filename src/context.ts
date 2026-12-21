// Application context shared by all services (TECHNICAL.md §3).
// Built once per request/cron run from the Worker Env: validated
// config, master key material, signing secret, the D1 binding, the
// in-memory request log (§17), and a Telegram client factory that
// reports every Bot API attempt to that log.

import type { AuthContext } from "./auth/middleware";
import {
  type AppConfig,
  importMasterKeyMaterial,
  parseConfig,
  requireSigningSecret,
} from "./config";
import type { InvocationBudget } from "./invocation-budget";
import { RequestLog } from "./observability";
import type { TelegramClientFactory } from "./telegram/client";
import { createTelegramClient } from "./telegram/client";

export interface AppContext {
  db: D1Database;
  config: AppConfig;
  signingSecret: string;
  masterKey: CryptoKey;
  masterKeyBytes: Uint8Array;
  masterKeyVersion: string;
  telegramFactory: TelegramClientFactory;
  log: RequestLog;
  /** Authenticated token (and its owner) for this request; null for
   *  cron/system work and signed transfer routes (auth/ownership.ts). */
  actor: AuthContext | null;
  /** Clock, injectable in tests; defaults to the real current time. */
  now: () => Date;
  /** Per-invocation D1/external budget, set on the clone background
   *  work runs under (invocation-budget.ts); absent on HTTP requests. */
  invocationBudget?: InvocationBudget;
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
  ENABLE_API_DOCS?: string;
  TELEGRAM_PRESERVE_FILENAMES?: string;
}

export interface ContextOverrides {
  telegramFactory?: TelegramClientFactory;
  now?: () => Date;
  requestId?: string;
}

export async function buildContext(env: Env, overrides?: ContextOverrides): Promise<AppContext> {
  const config = parseConfig({
    CHUNK_SIZE: env.CHUNK_SIZE,
    MAX_FILE_SIZE: env.MAX_FILE_SIZE,
    UPLOAD_TTL_SECONDS: env.UPLOAD_TTL_SECONDS,
    DOWNLOAD_TTL_SECONDS: env.DOWNLOAD_TTL_SECONDS,
    MAX_CONCURRENT_TELEGRAM_OPERATIONS: env.MAX_CONCURRENT_TELEGRAM_OPERATIONS,
    MAX_PART_RETRIES: env.MAX_PART_RETRIES,
    CLEANUP_BATCH_SIZE: env.CLEANUP_BATCH_SIZE,
    ENABLE_API_DOCS: env.ENABLE_API_DOCS,
    TELEGRAM_PRESERVE_FILENAMES: env.TELEGRAM_PRESERVE_FILENAMES,
  });
  const master = await importMasterKeyMaterial(env.MASTER_ENCRYPTION_KEY);
  const now = overrides?.now ?? (() => new Date());
  const log = new RequestLog(overrides?.requestId ?? crypto.randomUUID());
  const baseFactory = overrides?.telegramFactory ?? createTelegramClient;
  const telegramFactory: TelegramClientFactory = (token, maxConcurrent, options) =>
    baseFactory(token, maxConcurrent, {
      channelId: options?.channelId ?? null,
      observer: (event) => {
        log.recordTelegram(event);
        options?.observer?.(event);
      },
    });
  return {
    db: env.DB,
    config,
    signingSecret: requireSigningSecret(env.SIGNING_SECRET),
    masterKey: master.key,
    masterKeyBytes: master.bytes,
    masterKeyVersion: "1",
    telegramFactory,
    log,
    actor: null,
    now,
  };
}

export function nowIso(ctx: AppContext): string {
  return ctx.now().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}${crypto.randomUUID()}`;
}
