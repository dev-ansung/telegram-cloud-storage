// Runtime configuration parsing and validation (TECHNICAL.md §16).
// Defaults are the starting points from the README / TECHNICAL.md §16.
//
// Validation choices (implementation decisions, §6.1/§16): the configured
// chunk size must fit BOTH the hosted Bot API sendDocument limit (50 MiB)
// and the getFile/download limit (20 MiB), so the hard cap is 20 MiB
// (20,971,520 bytes). Concurrency, retries, and batch sizes are bounded
// so a bad env value cannot exhaust Worker memory or subrequests.

import { base64Decode } from "./crypto/utils";

export const DEFAULT_CHUNK_SIZE = 16_777_216; // 16 MiB, in bytes
export const DEFAULT_MAX_FILE_SIZE = 10_737_418_240; // 10 GiB, in bytes
export const DEFAULT_UPLOAD_TTL_SECONDS = 3600;
export const DEFAULT_DOWNLOAD_TTL_SECONDS = 900;
export const DEFAULT_MAX_CONCURRENT_TELEGRAM_OPERATIONS = 2;
export const DEFAULT_MAX_PART_RETRIES = 3;
export const DEFAULT_CLEANUP_BATCH_SIZE = 25;

/** Hosted Bot API getFile/download limit: chunk size must stay under it. */
export const MAX_CHUNK_SIZE = 20 * 1024 * 1024; // 20 MiB
export const MAX_UPLOAD_TTL_SECONDS = 86_400; // 24 h
export const MAX_DOWNLOAD_TTL_SECONDS = 86_400;
export const MAX_CONCURRENT_TELEGRAM_OPERATIONS = 32;
export const MAX_PART_RETRIES = 10;
export const MAX_CLEANUP_BATCH_SIZE = 100;

export interface AppConfig {
  chunkSize: number;
  maxFileSize: number;
  uploadTtlSeconds: number;
  downloadTtlSeconds: number;
  maxConcurrentTelegramOperations: number;
  maxPartRetries: number;
  cleanupBatchSize: number;
  /** Public API docs (/docs, /openapi.json, /llms.txt); on unless
   *  ENABLE_API_DOCS is "false" or "0". */
  apiDocsEnabled: boolean;
  /** Send newly uploaded single-part user documents under their
   *  logical filename and MIME type (§8.9); off unless
   *  TELEGRAM_PRESERVE_FILENAMES is "true" or "1". */
  telegramPreserveFilenames: boolean;
}

function parsePositiveInt(
  value: string | undefined,
  fallback: number,
  name: string,
  max?: number,
): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid configuration: ${name} must be a positive integer`);
  }
  if (max !== undefined && parsed > max) {
    throw new Error(`Invalid configuration: ${name} must not exceed ${max}`);
  }
  return parsed;
}

/** Boolean vars: unset means the flag's own default, anything else
 *  unrecognised is a config error, like a bad integer — a typo must
 *  not silently publish or hide the docs, or expose filenames. */
function parseBooleanFlag(value: string | undefined, name: string, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error(`Invalid configuration: ${name} must be "true", "false", "1", or "0"`);
}

export function parseConfig(vars: Record<string, string | undefined>): AppConfig {
  const config: AppConfig = {
    chunkSize: parsePositiveInt(vars.CHUNK_SIZE, DEFAULT_CHUNK_SIZE, "CHUNK_SIZE", MAX_CHUNK_SIZE),
    maxFileSize: parsePositiveInt(vars.MAX_FILE_SIZE, DEFAULT_MAX_FILE_SIZE, "MAX_FILE_SIZE"),
    uploadTtlSeconds: parsePositiveInt(
      vars.UPLOAD_TTL_SECONDS,
      DEFAULT_UPLOAD_TTL_SECONDS,
      "UPLOAD_TTL_SECONDS",
      MAX_UPLOAD_TTL_SECONDS,
    ),
    downloadTtlSeconds: parsePositiveInt(
      vars.DOWNLOAD_TTL_SECONDS,
      DEFAULT_DOWNLOAD_TTL_SECONDS,
      "DOWNLOAD_TTL_SECONDS",
      MAX_DOWNLOAD_TTL_SECONDS,
    ),
    maxConcurrentTelegramOperations: parsePositiveInt(
      vars.MAX_CONCURRENT_TELEGRAM_OPERATIONS,
      DEFAULT_MAX_CONCURRENT_TELEGRAM_OPERATIONS,
      "MAX_CONCURRENT_TELEGRAM_OPERATIONS",
      MAX_CONCURRENT_TELEGRAM_OPERATIONS,
    ),
    maxPartRetries: parsePositiveInt(
      vars.MAX_PART_RETRIES,
      DEFAULT_MAX_PART_RETRIES,
      "MAX_PART_RETRIES",
      MAX_PART_RETRIES,
    ),
    cleanupBatchSize: parsePositiveInt(
      vars.CLEANUP_BATCH_SIZE,
      DEFAULT_CLEANUP_BATCH_SIZE,
      "CLEANUP_BATCH_SIZE",
      MAX_CLEANUP_BATCH_SIZE,
    ),
    apiDocsEnabled: parseBooleanFlag(vars.ENABLE_API_DOCS, "ENABLE_API_DOCS", true),
    telegramPreserveFilenames: parseBooleanFlag(
      vars.TELEGRAM_PRESERVE_FILENAMES,
      "TELEGRAM_PRESERVE_FILENAMES",
      false,
    ),
  };
  if (config.chunkSize > config.maxFileSize) {
    throw new Error("Invalid configuration: CHUNK_SIZE must not exceed MAX_FILE_SIZE");
  }
  return config;
}

/**
 * Import the 32-byte master encryption key (TECHNICAL.md §13).
 * MASTER_ENCRYPTION_KEY must be base64 of exactly 32 random bytes.
 */
export interface MasterKeyMaterial {
  key: CryptoKey;
  bytes: Uint8Array;
}

export async function importMasterKeyMaterial(
  encoded: string | undefined,
): Promise<MasterKeyMaterial> {
  if (!encoded) {
    throw new Error("Invalid configuration: MASTER_ENCRYPTION_KEY is required");
  }
  let bytes: Uint8Array;
  try {
    bytes = base64Decode(encoded.trim());
  } catch {
    throw new Error("Invalid configuration: MASTER_ENCRYPTION_KEY must be base64");
  }
  if (bytes.length !== 32) {
    throw new Error("Invalid configuration: MASTER_ENCRYPTION_KEY must decode to 32 bytes");
  }
  const key = await crypto.subtle.importKey("raw", bytes as BufferSource, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  return { key, bytes };
}

export async function importMasterKey(encoded: string | undefined): Promise<CryptoKey> {
  return (await importMasterKeyMaterial(encoded)).key;
}

/** Floor, not a target: setup generates 48 random bytes (64 base64
 *  characters). Anything shorter than this was typed by hand. */
export const MIN_SIGNING_SECRET_LENGTH = 32;

export function requireSigningSecret(secret: string | undefined): string {
  if (!secret) {
    throw new Error("Invalid configuration: SIGNING_SECRET is required");
  }
  if (secret.length < MIN_SIGNING_SECRET_LENGTH) {
    throw new Error(
      `Invalid configuration: SIGNING_SECRET must be at least ${MIN_SIGNING_SECRET_LENGTH} characters (generate one: openssl rand -base64 48)`,
    );
  }
  return secret;
}
