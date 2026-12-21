// Application context shared by all services (TECHNICAL.md §3).
// Built once per request/cron run from the Worker Env: validated
// config, master key material, signing secret, wrapped D1 binding
// (every DB call folds into telemetry), raw D1 binding (telemetry sink
// and archive manifest), telemetry buffer, and a Telegram client
// factory that reports every Bot API attempt to the buffer.

import type { AuthContext } from "./auth/middleware";
import {
  type AppConfig,
  importMasterKeyMaterial,
  parseConfig,
  requireSigningSecret,
} from "./config";
import type { TelegramClientFactory } from "./telegram/client";
import { createTelegramClient } from "./telegram/client";
import { wrapDb } from "./telemetry/db";
import { TelemetryBuffer } from "./telemetry/events";

export interface AppContext {
  db: D1Database;
  rawDb: D1Database;
  config: AppConfig;
  signingSecret: string;
  masterKey: CryptoKey;
  masterKeyBytes: Uint8Array;
  masterKeyVersion: string;
  telegramFactory: TelegramClientFactory;
  telemetry: TelemetryBuffer;
  /** Authenticated token (and its owner) for this request; null for
   *  cron/system work and signed transfer routes (auth/ownership.ts). */
  actor: AuthContext | null;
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
  const telemetry = new TelemetryBuffer(overrides?.requestId ?? crypto.randomUUID(), now);
  const baseFactory = overrides?.telegramFactory ?? createTelegramClient;
  const telegramFactory: TelegramClientFactory = (token, maxConcurrent, options) =>
    baseFactory(token, maxConcurrent, {
      channelId: options?.channelId ?? null,
      observer: (event) => {
        telemetry.record({
          category: "telegram",
          name: event.method,
          outcome: event.outcome,
          durationMs: event.durationMs,
          statusCode: event.errorCode,
          errorCode: event.errorKind,
          channelId: event.channelId,
          bytes: event.bytes,
          detail: {
            attempt: event.attempt,
            retry_after_seconds: event.retryAfterSeconds,
          },
        });
        options?.observer?.(event);
      },
    });
  return {
    db: wrapDb(env.DB, telemetry),
    rawDb: env.DB,
    config,
    signingSecret: requireSigningSecret(env.SIGNING_SECRET),
    masterKey: master.key,
    masterKeyBytes: master.bytes,
    masterKeyVersion: "1",
    telegramFactory,
    telemetry,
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
