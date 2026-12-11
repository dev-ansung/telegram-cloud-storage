// Telegram chat ID validation (shared by channel create and update).
// A Telegram channel is addressed by its numeric ID (e.g. -100…) or a
// @username. The Worker's own internal IDs (ch_…, bot_…, cred_…, tok_…)
// are not Telegram chat IDs — pasting one into a chat-ID field used to
// reach Telegram's getChat, which failed as a generic 500.

import { badRequest } from "../http/errors";

const INTERNAL_ID_PREFIXES = ["ch_", "bot_", "cred_", "tok_"];

/** Validate a user-supplied chat ID and return the trimmed value. */
export function validateChatId(raw: string | undefined): string {
  const chatId = raw?.trim() ?? "";
  if (!chatId) throw badRequest("chat_id is required");
  for (const prefix of INTERNAL_ID_PREFIXES) {
    if (chatId.startsWith(prefix)) {
      throw badRequest(
        `That looks like an internal destination ID (it starts with "${prefix}"), not a Telegram channel ID. Use the Telegram channel ID (e.g. -100…) — not the ${prefix}… value from the pool list.`,
      );
    }
  }
  const isNumericId = /^-?\d+$/.test(chatId);
  const isUsername = /^@[A-Za-z0-9_]{5,}$/.test(chatId);
  if (!isNumericId && !isUsername) {
    throw badRequest("chat_id must be a Telegram channel ID (a number, e.g. -100…) or a @username");
  }
  return chatId;
}
