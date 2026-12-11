// Document upload to a specific bot/channel (TECHNICAL.md §8.3).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

export interface UploadedDocument {
  fileId: string;
  messageId: number;
}

export async function uploadDocument(
  _client: unknown,
  _chatId: string,
  _bytes: Uint8Array,
  _filename: string,
): Promise<UploadedDocument> {
  throw new Error("not implemented: Telegram document upload (TECHNICAL.md §8.3)");
}
