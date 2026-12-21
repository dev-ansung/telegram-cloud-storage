// Telegram Bot API shapes used by the application (TECHNICAL.md §14).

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
  /** Present only on a public chat: a private channel has no username. */
  username?: string;
  /** Collectible extra usernames, also public-only. */
  active_usernames?: string[];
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
  /** Always `sendDocument`, never a transcoding media method: the
   *  caller decides the transmitted name and MIME type (§8.9). */
  sendDocument(
    chatId: string,
    bytes: Uint8Array,
    filename: string,
    mimeType: string,
  ): Promise<BotMessage>;
  getFile(fileId: string, signal?: AbortSignal): Promise<BotFile>;
  /** Server-side file bytes for one chunk (bounded by the chunk size). */
  downloadFileBytes(fileId: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Forward a channel message; the returned Message's document
   *  file_id is valid for THIS bot (§9.4 sibling retrieval). */
  forwardMessage(
    chatId: string,
    fromChatId: string,
    messageId: number,
    signal?: AbortSignal,
  ): Promise<BotMessage>;
  /** True when Telegram confirms deletion; false when already gone. */
  deleteMessage(chatId: string, messageId: number): Promise<boolean>;
}

/** One Bot API attempt, reported to observability (§17). No token,
 * chat ID, filename, file ID/path, or raw upstream body is included. */
export interface TelegramAttemptEvent {
  method: string;
  attempt: number;
  durationMs: number;
  outcome: "ok" | "error";
  errorKind: string | null;
  errorCode: number | null;
  retryAfterSeconds: number | null;
  bytes: number | null;
  channelId: string | null;
  /** True when no retry follows: success, a non-retryable failure,
   *  or retries exhausted. Only final failures earn a D1 row. */
  final: boolean;
  /** Stable sub-classification where one exists (§14); never raw text. */
  detail?: string | null;
}

export type TelegramAttemptObserver = (event: TelegramAttemptEvent) => void;

export interface TelegramFactoryOptions {
  observer?: TelegramAttemptObserver;
  channelId?: string | null;
}

export type TelegramClientFactory = (
  token: string,
  maxConcurrent?: number,
  options?: TelegramFactoryOptions,
) => TelegramApi;
