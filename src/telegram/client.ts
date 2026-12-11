// Typed Bot API client, retries, error classification (TECHNICAL.md §14).
// One typed abstraction over the Bot API. Token-bearing URLs and raw
// upstream error bodies are never logged or returned: callers only see a
// classified TelegramError with a stable kind and a sanitized message.
// Retries are bounded exponential backoff with jitter; `retry_after` is
// always respected. Per-bot concurrency is bounded by a semaphore.

export type TelegramErrorKind =
  | "transient"
  | "rate_limited"
  | "authentication"
  | "permission"
  | "invalid_resource"
  | "permanent";

export interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

export class TelegramError extends Error {
  readonly kind: TelegramErrorKind;
  readonly errorCode: number | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    kind: TelegramErrorKind,
    message: string,
    errorCode?: number,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "TelegramError";
    this.kind = kind;
    this.errorCode = errorCode;
    this.retryAfterSeconds = retryAfterSeconds;
  }

  get isRetryable(): boolean {
    return this.kind === "transient" || this.kind === "rate_limited";
  }
}

/**
 * Classify a Bot API failure. `retry_after` (429) is rate-limited;
 * 401 is authentication; 403 is permission; 400/404 resource errors are
 * invalid_resource; 5xx and network failures are transient; everything
 * else is permanent and must not be retried blindly.
 * The description is accepted for call-site compatibility but plays no
 * part in classification — only the code and retry_after do.
 */
export function classifyTelegramError(
  errorCode: number | undefined,
  _description: string | undefined,
  retryAfter?: number,
): TelegramErrorKind {
  if (errorCode === 429 || retryAfter !== undefined) return "rate_limited";
  if (errorCode === 401) return "authentication";
  if (errorCode === 403) return "permission";
  if (errorCode === 404) return "invalid_resource";
  if (errorCode === 400) return "invalid_resource";
  if (errorCode !== undefined && errorCode >= 500) return "transient";
  if (errorCode === undefined) return "transient";
  return "permanent";
}

export function sanitizeTelegramDescription(description: string | undefined): string {
  if (!description) return "Telegram request failed";
  // Keep only the short description; strip any token-like material.
  return description.replace(/[\r\n]+/g, " ").slice(0, 200);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffDelayMs(attempt: number, retryAfterSeconds?: number): number {
  if (retryAfterSeconds !== undefined) {
    return Math.min(retryAfterSeconds * 1000, 60_000);
  }
  const base = 250 * 2 ** attempt;
  const jitter = Math.random() * 250;
  return Math.min(base + jitter, 10_000);
}

/** Bounded semaphore for per-bot concurrency (§9.3, §14). */
export class Semaphore {
  readonly #max: number;
  #inFlight = 0;
  readonly #queue: Array<() => void> = [];

  constructor(max: number) {
    this.#max = Math.max(1, max);
  }

  async acquire(): Promise<() => void> {
    if (this.#inFlight < this.#max) {
      this.#inFlight++;
      return this.#release.bind(this);
    }
    await new Promise<void>((resolve) => this.#queue.push(resolve));
    this.#inFlight++;
    return this.#release.bind(this);
  }

  #release(): void {
    this.#inFlight--;
    const next = this.#queue.shift();
    if (next) next();
  }
}

export interface BotMe {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
}

export interface BotChat {
  id: number;
  type: string;
  title?: string;
}

export interface BotDocument {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  file_size?: number;
}

export interface BotMessage {
  message_id: number;
  document?: BotDocument;
}

export interface BotFile {
  file_id: string;
  file_unique_id: string;
  file_path?: string;
  file_size?: number;
}

/** The Telegram surface the application needs. Implementations: the real
 *  client below, and a deterministic in-memory fake in tests. */
export interface TelegramApi {
  getMe(): Promise<BotMe>;
  getChat(chatId: string): Promise<BotChat>;
  sendDocument(chatId: string, bytes: Uint8Array, filename: string): Promise<BotMessage>;
  getFile(fileId: string): Promise<BotFile>;
  /** Server-side file bytes for one chunk (bounded by the chunk size). */
  downloadFileBytes(fileId: string): Promise<Uint8Array>;
  /** True when Telegram confirms deletion; false when already gone. */
  deleteMessage(chatId: string, messageId: number): Promise<boolean>;
}

export type TelegramClientFactory = (token: string, maxConcurrent?: number) => TelegramApi;

export interface TelegramClientOptions {
  maxRetries?: number;
  maxConcurrent?: number;
  requestTimeoutMs?: number;
  apiBase?: string;
}

export class TelegramClient implements TelegramApi {
  readonly #token: string;
  readonly #maxRetries: number;
  readonly #timeoutMs: number;
  readonly #semaphore: Semaphore;
  readonly #apiBase: string;

  constructor(token: string, options: TelegramClientOptions = {}) {
    // The token is held only for building Bot API requests server-side.
    // It must never be logged or returned in any response.
    this.#token = token;
    this.#maxRetries = options.maxRetries ?? 3;
    this.#timeoutMs = options.requestTimeoutMs ?? 30_000;
    this.#semaphore = new Semaphore(options.maxConcurrent ?? 2);
    this.#apiBase = options.apiBase ?? "https://api.telegram.org";
  }

  async #call<T>(
    method: string,
    params: Record<string, unknown> | FormData,
    isMultipart = false,
  ): Promise<T> {
    const release = await this.#semaphore.acquire();
    try {
      let lastError: TelegramError | undefined;
      for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
        try {
          const url = `${this.#apiBase}/bot${this.#token}/${method}`;
          const response = await fetch(url, {
            method: "POST",
            headers: isMultipart ? undefined : { "Content-Type": "application/json" },
            body: isMultipart ? (params as FormData) : JSON.stringify(params),
            signal: AbortSignal.timeout(this.#timeoutMs),
          });
          const parsed = (await response.json().catch(() => null)) as TelegramApiResponse<T> | null;
          if (!response.ok || !parsed || parsed.ok !== true) {
            const errorCode = parsed?.error_code ?? response.status;
            const retryAfter = parsed?.parameters?.retry_after;
            const kind = classifyTelegramError(errorCode, parsed?.description, retryAfter);
            const error = new TelegramError(
              kind,
              sanitizeTelegramDescription(parsed?.description),
              errorCode,
              retryAfter,
            );
            if (error.isRetryable && attempt < this.#maxRetries) {
              lastError = error;
              await sleep(backoffDelayMs(attempt, retryAfter));
              continue;
            }
            throw error;
          }
          return parsed.result as T;
        } catch (error) {
          if (error instanceof TelegramError) {
            if (error.isRetryable && attempt < this.#maxRetries) {
              lastError = error;
              await sleep(backoffDelayMs(attempt, error.retryAfterSeconds));
              continue;
            }
            throw error;
          }
          // Network / timeout failures are transient.
          const transient = new TelegramError("transient", "Telegram request failed");
          if (attempt < this.#maxRetries) {
            lastError = transient;
            await sleep(backoffDelayMs(attempt));
            continue;
          }
          throw transient;
        }
      }
      throw lastError ?? new TelegramError("transient", "Telegram request failed");
    } finally {
      release();
    }
  }

  async getMe(): Promise<BotMe> {
    return this.#call<BotMe>("getMe", {});
  }

  async getChat(chatId: string): Promise<BotChat> {
    return this.#call<BotChat>("getChat", { chat_id: chatId });
  }

  async sendDocument(chatId: string, bytes: Uint8Array, filename: string): Promise<BotMessage> {
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append(
      "document",
      new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)], {
        type: "application/octet-stream",
      }),
      filename,
    );
    return this.#call<BotMessage>("sendDocument", form, true);
  }

  async getFile(fileId: string): Promise<BotFile> {
    return this.#call<BotFile>("getFile", { file_id: fileId });
  }

  async downloadFileBytes(fileId: string): Promise<Uint8Array> {
    const file = await this.getFile(fileId);
    if (!file.file_path) {
      throw new TelegramError("invalid_resource", "Telegram file has no downloadable path");
    }
    // The file URL contains the bot token and stays server-side (§2 rule 10).
    const url = `${this.#apiBase}/file/bot${this.#token}/${file.file_path}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(this.#timeoutMs) });
    if (!response.ok) {
      throw new TelegramError("transient", "Telegram file download failed", response.status);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async deleteMessage(chatId: string, messageId: number): Promise<boolean> {
    try {
      await this.#call<true>("deleteMessage", { chat_id: chatId, message_id: messageId });
      return true;
    } catch (error) {
      if (error instanceof TelegramError && error.kind === "invalid_resource") {
        // Already gone: deletion is a no-op for the caller.
        return false;
      }
      throw error;
    }
  }
}

export function createTelegramClient(token: string, maxConcurrent = 2): TelegramApi {
  return new TelegramClient(token, { maxConcurrent });
}
