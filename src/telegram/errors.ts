// Telegram error classification (TECHNICAL.md §14). Raw upstream
// descriptions never reach logs or responses: only the stable
// kind, error code, and retry_after are carried.

export type TelegramErrorKind =
  | "transient"
  | "rate_limited"
  | "authentication"
  | "permission"
  | "invalid_resource"
  | "permanent";

/** The one upstream description worth distinguishing, as a stable
 *  code rather than raw text: the message a delete targeted is
 *  already absent. Every other 400/404 stays plain invalid_resource. */
export type TelegramErrorDetail = "message_to_delete_not_found";

export class TelegramError extends Error {
  readonly kind: TelegramErrorKind;
  readonly errorCode: number | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly detail: TelegramErrorDetail | undefined;

  constructor(
    kind: TelegramErrorKind,
    message: string,
    errorCode?: number,
    retryAfterSeconds?: number,
    detail?: TelegramErrorDetail,
  ) {
    super(message);
    this.name = "TelegramError";
    this.kind = kind;
    this.errorCode = errorCode;
    this.retryAfterSeconds = retryAfterSeconds;
    this.detail = detail;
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

/**
 * True only for Telegram's already-absent delete answer: a 400 whose
 * description is exactly "message to delete not found" (the
 * "Bad Request:" prefix and case aside). Deliberately exact —
 * "message can't be deleted", "chat not found", and "not enough
 * rights" are also 400s, and they mean a message may still exist.
 * Telegram documents the numeric code as changeable and publishes
 * no description catalogue, so this string is observed Bot API
 * behaviour, not a contract: if Telegram rewords it, cleanup fails
 * safe (the item is reported unavailable, never deleted).
 */
export function isMessageToDeleteNotFound(
  errorCode: number | undefined,
  description: string | undefined,
): boolean {
  if (errorCode !== 400 || !description) return false;
  const text = description
    .trim()
    .toLowerCase()
    .replace(/^bad request:\s*/, "");
  return text === "message to delete not found";
}

export function sanitizeTelegramDescription(description: string | undefined): string {
  if (!description) return "Telegram request failed";
  return description.replace(/[\r\n]+/g, " ").slice(0, 200);
}
