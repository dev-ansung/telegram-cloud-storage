// Stable error mapping and response envelope (TECHNICAL.md §11.2).
// Internal details and upstream (Telegram) error bodies are never leaked:
// unknown failures map to a generic 500; known HttpErrors pass through.
// A classified TelegramError maps by kind instead of falling through
// to 500, so a bad chat ID or a revoked token is reported as a 4xx
// with an actionable message rather than "Unexpected internal error".

import { TelegramError } from "../telegram/client";

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    request_id: string;
    /** Present only when Telegram named a retry_after: the same
     *  wait the Retry-After header carries, for body parsers. */
    retry_after_seconds?: number;
  };
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  /** Telegram's retry_after, when the failure that produced this
   *  error named one (a rate-limited part PUT remapped to 502):
   *  errorResponseFor preserves it as header + body field. */
  readonly retryAfterSeconds: number | undefined;

  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export const badRequest = (message: string, code = "invalid_request") =>
  new HttpError(400, code, message);
export const unauthorized = (message = "Missing or invalid authentication") =>
  new HttpError(401, "unauthorized", message);
export const forbidden = (message = "Insufficient scope for this operation") =>
  new HttpError(403, "forbidden", message);
export const notFound = (message = "Resource not found or not visible") =>
  new HttpError(404, "not_found", message);
export const conflict = (message: string, code = "conflict") => new HttpError(409, code, message);
export const unprocessable = (message: string, code = "unprocessable") =>
  new HttpError(422, code, message);
export const tooLarge = (message: string) => new HttpError(413, "too_large", message);
export const rateLimited = (message = "Rate limited") =>
  new HttpError(429, "rate_limited", message);
export const upstreamError = (
  message = "Upstream Telegram service failure",
  retryAfterSeconds?: number,
) => new HttpError(502, "upstream_error", message, retryAfterSeconds);
export const unavailable = (message = "Temporary service failure") =>
  new HttpError(503, "unavailable", message);
export const internalError = (message = "Unexpected internal error") =>
  new HttpError(500, "internal_error", message);

export function errorResponse(
  status: number,
  code: string,
  message: string,
  requestId: string,
  retryAfterSeconds?: number,
): Response {
  const wait =
    retryAfterSeconds !== undefined && retryAfterSeconds > 0
      ? Math.ceil(retryAfterSeconds)
      : undefined;
  const body: ErrorEnvelope = {
    error: {
      code,
      message,
      request_id: requestId,
      ...(wait !== undefined ? { retry_after_seconds: wait } : {}),
    },
  };
  return Response.json(body, {
    status,
    headers: wait !== undefined ? { "Retry-After": String(wait) } : undefined,
  });
}

export function errorResponseFor(error: unknown, requestId: string): Response {
  if (error instanceof HttpError) {
    return errorResponse(
      error.status,
      error.code,
      error.message,
      requestId,
      error.retryAfterSeconds,
    );
  }
  if (error instanceof TelegramError) {
    // Fixed messages per kind: the upstream description is never used,
    // so no upstream body or token material can leak into the response.
    switch (error.kind) {
      case "invalid_resource":
        return errorResponse(
          400,
          "invalid_resource",
          "Telegram could not find that bot or channel — check the chat ID and that the bot is an admin of the channel.",
          requestId,
        );
      case "authentication":
        return errorResponse(
          401,
          "unauthorized",
          "Telegram rejected the bot token — check that it is still valid.",
          requestId,
        );
      case "permission":
        return errorResponse(
          403,
          "forbidden",
          "Telegram refused: the bot does not have access to that channel — add it as an admin of the channel.",
          requestId,
        );
      case "rate_limited":
        return errorResponse(
          429,
          "rate_limited",
          "Telegram rate-limited the request — wait for the Retry-After interval when present.",
          requestId,
          error.retryAfterSeconds,
        );
      case "transient":
      case "permanent":
        return errorResponse(
          502,
          "upstream_error",
          "Telegram is temporarily unavailable — try again shortly.",
          requestId,
        );
    }
  }
  // Never leak internal or upstream details.
  return errorResponse(500, "internal_error", "Unexpected internal error", requestId);
}

export function notImplementedResponse(requestId: string): Response {
  return errorResponse(501, "not_implemented", "This endpoint is not implemented yet.", requestId);
}

/** Strip CR/LF and non-printable characters from a header value. */
export function sanitizeHeaderValue(value: string): string {
  // No regex control-character classes: drop code points < 0x20 and DEL.
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code !== undefined && code >= 0x20 && code !== 0x7f) out += ch;
  }
  return out.trim();
}

/**
 * Sanitize a user-supplied filename for use in metadata and response
 * headers (TECHNICAL.md §17). Filenames are metadata only: path
 * separators, traversal segments, and control characters are removed,
 * the result is capped at 255 characters, and an empty result falls back
 * to "file".
 */
export function sanitizeFilename(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/\.{2,}/g, ".")
    .replace(/[^\p{L}\p{N}._\- ]/gu, "_")
    .replace(/^\.+/, "")
    .trim();
  const trimmed = cleaned.slice(0, 255);
  return trimmed.length > 0 ? trimmed : "file";
}

/**
 * Content-Disposition for a file download, with a sanitized filename.
 * Browser-playable types (video, audio, image, PDF, text) are served
 * `inline` so a signed link pasted in a browser tab plays instead of
 * downloading; everything else is `attachment`. `download: true` forces
 * `attachment` for any type (the Download button's `?download=1`).
 */
export function contentDisposition(
  filename: string,
  options: { mimeType?: string; download?: boolean } = {},
): string {
  const safe = sanitizeFilename(filename).replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(safe);
  const mime = (options.mimeType ?? "").toLowerCase();
  const playable =
    mime.startsWith("video/") ||
    mime.startsWith("audio/") ||
    mime.startsWith("image/") ||
    mime === "application/pdf" ||
    mime.startsWith("text/");
  const disposition = !options.download && playable ? "inline" : "attachment";
  return `${disposition}; filename="${safe}"; filename*=UTF-8''${encoded}`;
}
