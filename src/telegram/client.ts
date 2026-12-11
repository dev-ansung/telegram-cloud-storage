// Typed Bot API client, retries, error classification (TECHNICAL.md §14).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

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

export class TelegramClient {
  readonly #token: string;

  constructor(token: string) {
    // The token is held only for building Bot API requests server-side.
    // It must never be logged or returned in any response.
    this.#token = token;
  }

  async call<T>(_method: string, _params: Record<string, unknown>): Promise<T> {
    throw new Error("not implemented: Telegram Bot API client (TECHNICAL.md §14)");
  }
}
