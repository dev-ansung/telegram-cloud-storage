// Secret redaction for everything the setup wizard prints or throws.
//
// The Telegram Bot API puts the bot token in the URL path, signed
// transfer URLs carry a capability in the query string, and child
// processes (Wrangler, fetch) happily echo URLs back in errors. So no
// error text reaches the terminal without passing through redact():
// first the exact secret values this run knows about, then patterns
// for values it may not (a token from a previous run, a signed URL).

/** A user-facing setup failure. Message must already be redacted. */
export class SetupError extends Error {
  constructor(message) {
    super(message);
    this.name = "SetupError";
  }
}

const PATTERNS = [
  // Telegram bot token in a URL path: /bot123456:ABC.../getMe
  [/\/bot[0-9]+:[A-Za-z0-9_-]+/g, "/bot[redacted]"],
  // Bare Telegram bot token: 123456789:AAE... (35 chars after colon)
  [/\b[0-9]{5,}:[A-Za-z0-9_-]{30,}\b/g, "[redacted-bot-token]"],
  // Signed capability / any token query parameter
  [/([?&](?:token|capability|signature|sig)=)[^&\s"']+/gi, "$1[redacted]"],
  // This project's admin/API tokens
  [/\btcs_[A-Za-z0-9_-]{16,}\b/g, "[redacted-token]"],
  // Authorization headers, however they were serialized
  [/(authorization["']?\s*[:=]\s*["']?bearer\s+)[^\s"',}]+/gi, "$1[redacted]"],
  [/\bBearer\s+[A-Za-z0-9._-]{16,}/g, "Bearer [redacted]"],
  // JSON fields that hold credentials
  [
    /("(?:bot_token|token|secret|password|MASTER_ENCRYPTION_KEY|SIGNING_SECRET)"\s*:\s*")[^"]*(")/g,
    "$1[redacted]$2",
  ],
];

/**
 * Redact known secret values and known secret shapes from text.
 * `secrets` is any iterable of exact values (bot token, generated
 * keys, admin token, signed URLs); short values are ignored so a
 * stray "yes" can never blank out ordinary output.
 */
export function redact(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 8) {
      out = out.split(secret).join("[redacted]");
      // URL-encoded copies (query strings) of the same value.
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) out = out.split(encoded).join("[redacted]");
    }
  }
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Wrap an unknown error as a SetupError with a redacted message. */
export function safeError(error, secrets, prefix) {
  if (error instanceof SetupError) return error;
  const detail = redact(error instanceof Error ? error.message : String(error), secrets);
  return new SetupError(prefix ? `${prefix}: ${detail}` : detail);
}

/** Last `maxLines` non-empty lines of child output, redacted. */
export function outputTail(text, secrets, maxLines = 12) {
  const lines = redact(text, secrets)
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  return lines.slice(-maxLines).join("\n");
}
