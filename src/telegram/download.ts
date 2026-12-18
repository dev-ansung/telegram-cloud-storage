// getFile and server-side file retrieval (TECHNICAL.md §9.1).
// The Telegram file URL stays server-side; callers only receive bytes
// for one bounded chunk.

import type { TelegramApi } from "./client";

export async function downloadFile(
  client: TelegramApi,
  fileId: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return client.downloadFileBytes(fileId, signal);
}
