// Message deletion (TECHNICAL.md §10.2).
// Returns true when Telegram confirms deletion, false when the message
// was already gone. Permanent failures throw a classified TelegramError.

import type { TelegramApi } from "./client";

export async function deleteMessage(
  client: TelegramApi,
  chatId: string,
  messageId: number,
): Promise<boolean> {
  return client.deleteMessage(chatId, messageId);
}
