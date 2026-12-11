// Runtime configuration parsing and validation (TECHNICAL.md §16).
// Defaults are the starting points from the README / TECHNICAL.md §16.

export const DEFAULT_CHUNK_SIZE = 16_777_216; // 16 MiB, in bytes
export const DEFAULT_MAX_FILE_SIZE = 10_737_418_240; // 10 GiB, in bytes
export const DEFAULT_UPLOAD_TTL_SECONDS = 3600;
export const DEFAULT_DOWNLOAD_TTL_SECONDS = 900;
export const DEFAULT_MAX_CONCURRENT_TELEGRAM_OPERATIONS = 2;
export const DEFAULT_MAX_PART_RETRIES = 3;
export const DEFAULT_CLEANUP_BATCH_SIZE = 25;

export interface AppConfig {
  chunkSize: number;
  maxFileSize: number;
  uploadTtlSeconds: number;
  downloadTtlSeconds: number;
  maxConcurrentTelegramOperations: number;
  maxPartRetries: number;
  cleanupBatchSize: number;
}

function parsePositiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid configuration: ${name} must be a positive integer`);
  }
  return parsed;
}

export function parseConfig(vars: Record<string, string | undefined>): AppConfig {
  const config: AppConfig = {
    chunkSize: parsePositiveInt(vars.CHUNK_SIZE, DEFAULT_CHUNK_SIZE, "CHUNK_SIZE"),
    maxFileSize: parsePositiveInt(vars.MAX_FILE_SIZE, DEFAULT_MAX_FILE_SIZE, "MAX_FILE_SIZE"),
    uploadTtlSeconds: parsePositiveInt(vars.UPLOAD_TTL_SECONDS, DEFAULT_UPLOAD_TTL_SECONDS, "UPLOAD_TTL_SECONDS"),
    downloadTtlSeconds: parsePositiveInt(vars.DOWNLOAD_TTL_SECONDS, DEFAULT_DOWNLOAD_TTL_SECONDS, "DOWNLOAD_TTL_SECONDS"),
    maxConcurrentTelegramOperations: parsePositiveInt(
      vars.MAX_CONCURRENT_TELEGRAM_OPERATIONS,
      DEFAULT_MAX_CONCURRENT_TELEGRAM_OPERATIONS,
      "MAX_CONCURRENT_TELEGRAM_OPERATIONS",
    ),
    maxPartRetries: parsePositiveInt(vars.MAX_PART_RETRIES, DEFAULT_MAX_PART_RETRIES, "MAX_PART_RETRIES"),
    cleanupBatchSize: parsePositiveInt(vars.CLEANUP_BATCH_SIZE, DEFAULT_CLEANUP_BATCH_SIZE, "CLEANUP_BATCH_SIZE"),
  };
  if (config.chunkSize > config.maxFileSize) {
    throw new Error("Invalid configuration: CHUNK_SIZE must not exceed MAX_FILE_SIZE");
  }
  return config;
}
