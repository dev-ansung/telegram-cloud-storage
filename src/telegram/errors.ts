// Telegram error classification (TECHNICAL.md §14). Raw upstream
// descriptions never reach telemetry or responses: only the stable
// kind, error code, and retry_after are carried.

export type TelegramErrorKind =
  | "transient"
  | "rate_limited"
  | "authentication"
  | "permission"
  | "invalid_resource"
  | "permanent";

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
  return description.replace(/[\r\n]+/g, " ").slice(0, 200);
}
