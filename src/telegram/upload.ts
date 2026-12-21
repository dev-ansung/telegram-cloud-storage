// Document upload to a specific bot/channel (TECHNICAL.md §8.3).

import type { TelegramApi } from "./client";

export interface UploadedDocument {
  fileId: string;
  messageId: number;
}

export async function uploadDocument(
  client: TelegramApi,
  chatId: string,
  bytes: Uint8Array,
  filename: string,
  mimeType: string,
): Promise<UploadedDocument> {
  const message = await client.sendDocument(chatId, bytes, filename, mimeType);
  if (!message.document?.file_id) {
    throw new Error("Telegram sendDocument returned no document file_id");
  }
  return { fileId: message.document.file_id, messageId: message.message_id };
}
