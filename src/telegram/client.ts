// Typed Bot API client, retries, error classification (TECHNICAL.md §14).
// One typed abstraction over the Bot API. Token-bearing URLs and raw
// upstream error bodies are never logged or returned: callers only see a
// classified TelegramError with a stable kind and a sanitized message.
// Retries are bounded exponential backoff with jitter; `retry_after` is
// always respected. Per-bot concurrency is bounded by a semaphore.

import { CancelledError, isCancelled, sleep, throwIfCancelled, withTimeout } from "../cancellation";
import {
  TelegramError,
  classifyTelegramError,
  isMessageToDeleteNotFound,
  sanitizeTelegramDescription,
} from "./errors";
import { cachedFilePath, forgetFilePath, rememberFilePath } from "./file-path-cache";
import { Semaphore } from "./semaphore";
import type {
  BotChat,
  BotFile,
  BotMe,
  BotMessage,
  TelegramApi,
  TelegramAttemptEvent,
  TelegramAttemptObserver,
  TelegramFactoryOptions,
} from "./types";

export type {
  BotChat,
  BotDocument,
  BotFile,
  BotMe,
  BotMessage,
  TelegramApi,
  TelegramAttemptEvent,
  TelegramAttemptObserver,
  TelegramClientFactory,
  TelegramFactoryOptions,
} from "./types";

export {
  TelegramError,
  classifyTelegramError,
  sanitizeTelegramDescription,
} from "./errors";
export type { TelegramErrorKind } from "./errors";

export interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

/** Longest `retry_after` this client will sleep through in-request.
 *  A longer one is surfaced to the caller at once, never capped and
 *  retried early: Telegram named the wait, and retrying inside it
 *  only earns another 429. */
export const MAX_RETRY_AFTER_WAIT_SECONDS = 60;

function backoffDelayMs(attempt: number, retryAfterSeconds?: number): number {
  if (retryAfterSeconds !== undefined) {
    // The full wait Telegram asked for; #call only reaches here when
    // it is within MAX_RETRY_AFTER_WAIT_SECONDS.
    return Math.max(retryAfterSeconds, 0) * 1000;
  }
  const base = 250 * 2 ** attempt;
  const jitter = Math.random() * 250;
  return Math.min(base + jitter, 10_000);
}

function waitsTooLong(retryAfterSeconds: number | null | undefined): boolean {
  return retryAfterSeconds != null && retryAfterSeconds > MAX_RETRY_AFTER_WAIT_SECONDS;
}

export interface TelegramClientOptions {
  maxRetries?: number;
  maxConcurrent?: number;
  requestTimeoutMs?: number;
  apiBase?: string;
  observer?: TelegramAttemptObserver;
  channelId?: string | null;
}

export class TelegramClient implements TelegramApi {
  readonly #token: string;
  readonly #maxRetries: number;
  readonly #timeoutMs: number;
  readonly #semaphore: Semaphore;
  readonly #apiBase: string;
  readonly #observer: TelegramAttemptObserver | undefined;
  readonly #channelId: string | null;

  constructor(token: string, options: TelegramClientOptions = {}) {
    // The token is held only for building Bot API requests server-side.
    // It must never be logged or returned in any response.
    this.#token = token;
    this.#maxRetries = options.maxRetries ?? 3;
    this.#timeoutMs = options.requestTimeoutMs ?? 30_000;
    this.#semaphore = new Semaphore(options.maxConcurrent ?? 2);
    this.#apiBase = options.apiBase ?? "https://api.telegram.org";
    this.#observer = options.observer;
    this.#channelId = options.channelId ?? null;
  }

  #attempt(
    method: string,
    attempt: number,
    started: number,
    outcome: "ok" | "error",
    errorKind: string | null = null,
    errorCode: number | null = null,
    retryAfterSeconds: number | null = null,
    bytes: number | null = null,
    // #call retries transient/rate_limited up to maxRetries, unless
    // retry_after outlasts the in-request wait; every other outcome
    // is final. Callers outside #call pass true.
    final = outcome === "ok" ||
      waitsTooLong(retryAfterSeconds) ||
      !((errorKind === "transient" || errorKind === "rate_limited") && attempt < this.#maxRetries),
    detail: string | null = null,
  ): void {
    this.#observe({
      method,
      attempt,
      durationMs: Date.now() - started,
      outcome,
      errorKind,
      errorCode,
      retryAfterSeconds,
      bytes,
      final,
      detail,
    });
  }

  #observe(event: Omit<TelegramAttemptEvent, "channelId">): void {
    try {
      this.#observer?.({ ...event, channelId: this.#channelId });
    } catch {
      // Observability must never fail a Telegram call.
    }
  }

  /**
   * One attempt: fetch, parse, and return the result, or throw a
   * classified TelegramError (API failure or network/transient failure).
   * Retries are the caller's job.
   */
  async #attemptCall<T>(
    method: string,
    params: Record<string, unknown> | FormData,
    isMultipart = false,
    attempt = 0,
    bytes: number | null = null,
    signal?: AbortSignal,
  ): Promise<T> {
    throwIfCancelled(signal);
    const started = Date.now();
    const url = `${this.#apiBase}/bot${this.#token}/${method}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: isMultipart ? undefined : { "Content-Type": "application/json" },
        body: isMultipart ? (params as FormData) : JSON.stringify(params),
        signal: withTimeout(signal, this.#timeoutMs),
      });
    } catch (error) {
      if (isCancelled(signal, error)) {
        this.#attempt(method, attempt, started, "error", "cancelled", null, null, bytes);
        throw new CancelledError();
      }
      this.#attempt(method, attempt, started, "error", "transient", null, null, bytes);
      throw new TelegramError("transient", "Telegram request failed");
    }
    const parsed = (await response.json().catch(() => null)) as TelegramApiResponse<T> | null;
    throwIfCancelled(signal);
    if (!response.ok || !parsed || parsed.ok !== true) {
      const errorCode = parsed?.error_code ?? response.status;
      const retryAfter = parsed?.parameters?.retry_after;
      const kind = classifyTelegramError(errorCode, parsed?.description, retryAfter);
      const detail = isMessageToDeleteNotFound(errorCode, parsed?.description)
        ? ("message_to_delete_not_found" as const)
        : undefined;
      this.#attempt(
        method,
        attempt,
        started,
        "error",
        kind,
        errorCode,
        retryAfter ?? null,
        bytes,
        undefined,
        detail ?? null,
      );
      throw new TelegramError(
        kind,
        sanitizeTelegramDescription(parsed?.description),
        errorCode,
        retryAfter,
        detail,
      );
    }
    this.#attempt(method, attempt, started, "ok", null, null, null, bytes);
    return parsed.result as T;
  }

  async #call<T>(
    method: string,
    params: Record<string, unknown> | FormData,
    isMultipart = false,
    bytes: number | null = null,
    signal?: AbortSignal,
  ): Promise<T> {
    throwIfCancelled(signal);
    const release = await this.#semaphore.acquire();
    try {
      let lastError: TelegramError | undefined;
      for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
        try {
          return await this.#attemptCall<T>(method, params, isMultipart, attempt, bytes, signal);
        } catch (error) {
          if (isCancelled(signal, error)) throw new CancelledError();
          if (!(error instanceof TelegramError)) throw error;
          lastError = error;
          if (
            error.isRetryable &&
            attempt < this.#maxRetries &&
            !waitsTooLong(error.retryAfterSeconds)
          ) {
            await sleep(backoffDelayMs(attempt, error.retryAfterSeconds), signal);
            continue;
          }
          throw error;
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

  async sendDocument(
    chatId: string,
    bytes: Uint8Array,
    filename: string,
    mimeType: string,
  ): Promise<BotMessage> {
    const form = new FormData();
    form.append("chat_id", chatId);
    const part = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    form.append("document", new Blob([part], { type: mimeType }), filename);
    return this.#call<BotMessage>("sendDocument", form, true, bytes.length);
  }

  async getFile(fileId: string, signal?: AbortSignal): Promise<BotFile> {
    return this.#call<BotFile>("getFile", { file_id: fileId }, false, null, signal);
  }

  async downloadFileBytes(fileId: string, signal?: AbortSignal): Promise<Uint8Array> {
    const started = Date.now();
    // file_path cache (§9.1): a hit skips getFile. A stale path
    // fails the fetch, is forgotten, and retries once fresh.
    const cached = cachedFilePath(this.#token, fileId);
    if (cached !== null) {
      try {
        return await this.#fetchFilePath(cached, signal, started);
      } catch (error) {
        if (isCancelled(signal, error)) throw error;
        forgetFilePath(this.#token, fileId);
      }
    }
    const file = await this.getFile(fileId, signal);
    if (!file.file_path) {
      this.#attempt("downloadFileBytes", 0, started, "error", "invalid_resource");
      throw new TelegramError("invalid_resource", "Telegram file has no downloadable path");
    }
    rememberFilePath(this.#token, fileId, file.file_path);
    try {
      return await this.#fetchFilePath(file.file_path, signal, started);
    } catch (error) {
      if (!isCancelled(signal, error)) forgetFilePath(this.#token, fileId);
      throw error;
    }
  }

  /** Fetch bytes from one file_path. The URL carries the bot token
   *  and stays server-side (§2 rule 10); failures are classified,
   *  never raw. */
  async #fetchFilePath(
    filePath: string,
    signal: AbortSignal | undefined,
    started: number,
  ): Promise<Uint8Array> {
    const url = `${this.#apiBase}/file/bot${this.#token}/${filePath}`;
    let response: Response;
    try {
      response = await fetch(url, { signal: withTimeout(signal, this.#timeoutMs) });
    } catch (error) {
      if (isCancelled(signal, error)) {
        this.#attempt("downloadFileBytes", 0, started, "error", "cancelled");
        throw new CancelledError();
      }
      this.#attempt("downloadFileBytes", 0, started, "error", "transient", null, null, null, true);
      throw new TelegramError("transient", "Telegram file download failed");
    }
    if (!response.ok) {
      this.#attempt(
        "downloadFileBytes",
        0,
        started,
        "error",
        "transient",
        response.status,
        null,
        null,
        true,
      );
      throw new TelegramError("transient", "Telegram file download failed", response.status);
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (isCancelled(signal, error)) {
        this.#attempt("downloadFileBytes", 0, started, "error", "cancelled");
        throw new CancelledError();
      }
      this.#attempt("downloadFileBytes", 0, started, "error", "transient", null, null, null, true);
      throw new TelegramError("transient", "Telegram file download failed");
    }
    this.#attempt("downloadFileBytes", 0, started, "ok", null, null, null, bytes.length);
    return bytes;
  }

  async forwardMessage(
    chatId: string,
    fromChatId: string,
    messageId: number,
    signal?: AbortSignal,
  ): Promise<BotMessage> {
    return this.#call<BotMessage>(
      "forwardMessage",
      { chat_id: chatId, from_chat_id: fromChatId, message_id: messageId },
      false,
      null,
      signal,
    );
  }

  async deleteMessage(chatId: string, messageId: number): Promise<boolean> {
    try {
      await this.#call<true>("deleteMessage", { chat_id: chatId, message_id: messageId });
      return true;
    } catch (error) {
      if (error instanceof TelegramError && error.detail === "message_to_delete_not_found") {
        // Already absent, exactly: deletion is a no-op for the caller.
        // Any other 400/404 (chat not found, can't be deleted, rights)
        // throws — a message may still be there.
        return false;
      }
      throw error;
    }
  }
}

export function createTelegramClient(
  token: string,
  maxConcurrent = 2,
  options: TelegramFactoryOptions = {},
): TelegramApi {
  return new TelegramClient(token, { maxConcurrent, ...options });
}
