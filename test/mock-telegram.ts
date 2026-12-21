// Deterministic in-memory mock of the Telegram Bot API (§18.2).
// file_ids are per-bot, as on Telegram. No network; synthetic fixtures.

import { throwIfCancelled } from "../src/cancellation";
import type { TelegramAttemptObserver } from "../src/telegram/client";
import { TelegramError } from "../src/telegram/errors";
import type { BotChat, BotFile, BotMe, BotMessage, TelegramApi } from "../src/telegram/types";

export interface MockBot {
  id: number;
  username: string;
}

export interface StoredMessage {
  message_id: number;
  chat_id: string;
  bot_id: number;
  file_id: string;
  filename: string;
  mime_type: string;
  bytes: Uint8Array;
}

export class MockTelegramServer {
  readonly #bots = new Map<string, MockBot>();
  readonly #channels = new Map<string, Set<number>>(); // chat_id -> admin bot ids
  readonly #publicUsernames = new Map<string, string>(); // chat_id -> public username
  readonly #messages = new Map<number, StoredMessage>();
  readonly #files = new Map<string, StoredMessage>();
  readonly #sendFailures = new Map<
    number,
    { kind: string; remaining: number; retryAfterSeconds?: number }
  >();
  readonly #downloadFailures = new Map<number, { kind: string; remaining: number }>();
  readonly #forwardFailures = new Map<number, { kind: string; remaining: number }>();
  readonly #deleteFailures = new Map<
    number,
    { kind: string; remaining: number; retryAfterSeconds?: number }
  >();
  readonly sendCalls: Array<{
    bot_id: number;
    filename: string;
    mime_type: string;
    bytes: Uint8Array;
  }> = [];
  readonly forwardCalls: Array<{ bot_id: number; message_id: number }> = [];
  readonly deleteCalls: Array<{ bot_id: number; message_id: number }> = [];
  #nextMessageId = 1;
  #nextFileId = 1;

  registerBot(token: string, bot: MockBot): void {
    this.#bots.set(token, bot);
  }

  registerChannel(chatId: string, botId: number): void {
    const admins = this.#channels.get(chatId) ?? new Set<number>();
    admins.add(botId);
    this.#channels.set(chatId, admins);
  }

  /** Make a registered channel public, as getChat would report it. */
  makePublic(chatId: string, username: string): void {
    this.#publicUsernames.set(chatId, username);
  }

  failSend(
    botId: number,
    kind: string,
    times = Number.POSITIVE_INFINITY,
    retryAfterSeconds?: number,
  ): void {
    this.#sendFailures.set(botId, { kind, remaining: times, retryAfterSeconds });
  }

  clearSendFailure(botId: number): void {
    this.#sendFailures.delete(botId);
  }

  failDownload(botId: number, kind: string, times = Number.POSITIVE_INFINITY): void {
    this.#downloadFailures.set(botId, { kind, remaining: times });
  }

  failForward(botId: number, kind: string, times = Number.POSITIVE_INFINITY): void {
    this.#forwardFailures.set(botId, { kind, remaining: times });
  }

  failDelete(
    botId: number,
    kind: string,
    times = Number.POSITIVE_INFINITY,
    retryAfterSeconds?: number,
  ): void {
    this.#deleteFailures.set(botId, { kind, remaining: times, retryAfterSeconds });
  }

  clientFor(
    token: string,
    observer?: TelegramAttemptObserver,
    channelId: string | null = null,
  ): TelegramApi {
    const server = this;
    const bot = this.#bots.get(token);
    const observe = (
      method: string,
      outcome: "ok" | "error",
      error?: TelegramError,
      bytes: number | null = null,
    ) => {
      observer?.({
        method,
        attempt: 0,
        durationMs: 0,
        outcome,
        errorKind: error?.kind ?? null,
        errorCode: error?.errorCode ?? null,
        retryAfterSeconds: error?.retryAfterSeconds ?? null,
        bytes,
        channelId,
        final: true, // the mock never retries
        detail: error?.detail ?? null,
      });
    };
    const wrap = async <T>(
      method: string,
      run: () => Promise<T>,
      bytesOf?: (result: T) => number | null,
    ): Promise<T> => {
      try {
        const result = await run();
        observe(method, "ok", undefined, bytesOf?.(result) ?? null);
        return result;
      } catch (error) {
        observe(method, "error", error instanceof TelegramError ? error : undefined);
        throw error;
      }
    };
    const api: TelegramApi = {
      async getMe(): Promise<BotMe> {
        if (!bot) throw new TelegramError("authentication", "Unauthorized", 401);
        return { id: bot.id, is_bot: true, first_name: "Mock Bot", username: bot.username };
      },
      async getChat(chatId: string): Promise<BotChat> {
        if (!bot) throw new TelegramError("authentication", "Unauthorized", 401);
        const admins = server.#channels.get(chatId);
        if (admins === undefined)
          throw new TelegramError("invalid_resource", "Bad Request: chat not found", 400);
        if (!admins.has(bot.id))
          throw new TelegramError("permission", "Forbidden: bot is not a member of the chat", 403);
        const username = server.#publicUsernames.get(chatId);
        return {
          id: Number(chatId) || 0,
          type: "channel",
          title: "Mock Channel",
          ...(username ? { username } : {}),
        };
      },
      async sendDocument(
        chatId: string,
        bytes: Uint8Array,
        filename: string,
        mimeType: string,
      ): Promise<BotMessage> {
        if (!bot) throw new TelegramError("authentication", "Unauthorized", 401);
        server.sendCalls.push({
          bot_id: bot.id,
          filename,
          mime_type: mimeType,
          bytes: new Uint8Array(bytes),
        });
        const failure = server.#sendFailures.get(bot.id);
        if (failure && failure.remaining > 0) {
          failure.remaining -= 1;
          throw new TelegramError(
            failure.kind as ConstructorParameters<typeof TelegramError>[0],
            `Mock ${failure.kind} failure`,
            failure.kind === "rate_limited" ? 429 : undefined,
            failure.retryAfterSeconds,
          );
        }
        const admins = server.#channels.get(chatId);
        if (admins === undefined)
          throw new TelegramError("invalid_resource", "Bad Request: chat not found", 400);
        if (!admins.has(bot.id))
          throw new TelegramError("permission", "Forbidden: bot is not a member of the chat", 403);
        const messageId = server.#nextMessageId++;
        const fileId = `mockfile_${server.#nextFileId++}`;
        const stored: StoredMessage = {
          message_id: messageId,
          chat_id: chatId,
          bot_id: bot.id,
          file_id: fileId,
          filename,
          mime_type: mimeType,
          bytes: new Uint8Array(bytes),
        };
        server.#messages.set(messageId, stored);
        server.#files.set(fileId, stored);
        return {
          message_id: messageId,
          document: {
            file_id: fileId,
            file_unique_id: `unique_${fileId}`,
            file_name: filename,
            file_size: bytes.length,
          },
        };
      },
      async getFile(fileId: string, signal?: AbortSignal): Promise<BotFile> {
        throwIfCancelled(signal);
        if (!bot) throw new TelegramError("authentication", "Unauthorized", 401);
        const stored = server.#files.get(fileId);
        // file_ids are per-bot: another bot's file_id is unusable.
        if (!stored || stored.bot_id !== bot.id)
          throw new TelegramError("invalid_resource", "Bad Request: wrong file_id", 400);
        return {
          file_id: fileId,
          file_unique_id: `unique_${fileId}`,
          file_path: `mock/${fileId}`,
          file_size: stored.bytes.length,
        };
      },
      async downloadFileBytes(fileId: string, signal?: AbortSignal): Promise<Uint8Array> {
        throwIfCancelled(signal);
        if (!bot) throw new TelegramError("authentication", "Unauthorized", 401);
        const failure = server.#downloadFailures.get(bot.id);
        if (failure && failure.remaining > 0) {
          failure.remaining -= 1;
          throw new TelegramError(
            failure.kind as ConstructorParameters<typeof TelegramError>[0],
            `Mock ${failure.kind} failure`,
          );
        }
        const stored = server.#files.get(fileId);
        if (!stored || stored.bot_id !== bot.id)
          throw new TelegramError("invalid_resource", "Bad Request: wrong file_id", 400);
        return new Uint8Array(stored.bytes);
      },
      async forwardMessage(
        chatId: string,
        fromChatId: string,
        messageId: number,
        signal?: AbortSignal,
      ): Promise<BotMessage> {
        throwIfCancelled(signal);
        if (!bot) throw new TelegramError("authentication", "Unauthorized", 401);
        server.forwardCalls.push({ bot_id: bot.id, message_id: messageId });
        const failure = server.#forwardFailures.get(bot.id);
        if (failure && failure.remaining > 0) {
          failure.remaining -= 1;
          throw new TelegramError(
            failure.kind as ConstructorParameters<typeof TelegramError>[0],
            `Mock ${failure.kind} failure`,
          );
        }
        const admins = server.#channels.get(fromChatId);
        if (admins === undefined)
          throw new TelegramError("invalid_resource", "Bad Request: chat not found", 400);
        if (!admins.has(bot.id))
          throw new TelegramError("permission", "Forbidden: bot is not a member of the chat", 403);
        const original = server.#messages.get(messageId);
        if (!original || original.chat_id !== fromChatId)
          throw new TelegramError("invalid_resource", "Bad Request: message not found", 400);
        // New message, fresh file_id valid for the forwarding bot.
        const copyId = server.#nextMessageId++;
        const fileId = `mockfile_${server.#nextFileId++}`;
        const copy: StoredMessage = {
          message_id: copyId,
          chat_id: chatId,
          bot_id: bot.id,
          file_id: fileId,
          filename: original.filename,
          mime_type: original.mime_type,
          bytes: new Uint8Array(original.bytes),
        };
        server.#messages.set(copyId, copy);
        server.#files.set(fileId, copy);
        return {
          message_id: copyId,
          document: {
            file_id: fileId,
            file_unique_id: `unique_${fileId}`,
            file_name: original.filename,
            file_size: original.bytes.length,
          },
        };
      },
      async deleteMessage(chatId: string, messageId: number): Promise<boolean> {
        if (bot) server.deleteCalls.push({ bot_id: bot.id, message_id: messageId });
        if (bot) {
          const failure = server.#deleteFailures.get(bot.id);
          if (failure && failure.remaining > 0) {
            failure.remaining -= 1;
            throw new TelegramError(
              failure.kind as ConstructorParameters<typeof TelegramError>[0],
              `Mock ${failure.kind} failure`,
              failure.kind === "rate_limited" ? 429 : undefined,
              failure.retryAfterSeconds,
            );
          }
        }
        const stored = server.#messages.get(messageId);
        if (!stored || stored.chat_id !== chatId) return false;
        server.#messages.delete(messageId);
        server.#files.delete(stored.file_id);
        return true;
      },
    };
    return {
      getMe: () => wrap("getMe", () => api.getMe()),
      getChat: (chatId) => wrap("getChat", () => api.getChat(chatId)),
      sendDocument: (chatId, bytes, filename, mimeType) =>
        wrap(
          "sendDocument",
          () => api.sendDocument(chatId, bytes, filename, mimeType),
          () => bytes.length,
        ),
      getFile: (fileId, signal) => wrap("getFile", () => api.getFile(fileId, signal)),
      downloadFileBytes: (fileId, signal) =>
        wrap(
          "downloadFileBytes",
          () => api.downloadFileBytes(fileId, signal),
          (b) => b.length,
        ),
      forwardMessage: (chatId, fromChatId, messageId, signal) =>
        wrap("forwardMessage", () => api.forwardMessage(chatId, fromChatId, messageId, signal)),
      deleteMessage: (chatId, messageId) =>
        wrap("deleteMessage", () => api.deleteMessage(chatId, messageId)),
    };
  }

  messageCountByBot(botId: number): number {
    let count = 0;
    for (const m of this.#messages.values()) if (m.bot_id === botId) count++;
    return count;
  }

  messageCount(chatId?: string): number {
    let count = 0;
    for (const m of this.#messages.values())
      if (chatId === undefined || m.chat_id === chatId) count++;
    return count;
  }

  /** Corrupt stored bytes for one file (integrity-verification tests). */
  tamperFile(fileId: string): void {
    const stored = this.#files.get(fileId);
    if (stored && stored.bytes.length > 0) {
      const firstByte = stored.bytes[0];
      if (firstByte !== undefined) stored.bytes[0] = firstByte ^ 0xff;
    }
  }
}
