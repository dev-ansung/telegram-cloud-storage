// Telegram file_path cache (TECHNICAL.md §9.1). getFile + download
// are two serial round trips; the path Telegram returns stays valid
// about an hour, so caching it for 30 minutes halves the latency of
// every repeat chunk fetch — the cover-image case (§12.5) most of
// all. Module-level because clients are built per request; the key
// is bot ID (the public prefix of a bot token, never the secret)
// plus file ID, since paths are scoped to the bot that minted them.
// A stale path fails the download, the entry is dropped, and the
// caller retries once with a fresh getFile.

const TTL_MS = 30 * 60 * 1000;
const MAX_ENTRIES = 1_000;

const entries = new Map<string, { path: string; expiresAt: number }>();

function key(botToken: string, fileId: string): string {
  return `${botToken.split(":")[0]}:${fileId}`;
}

export function cachedFilePath(botToken: string, fileId: string): string | null {
  const entry = entries.get(key(botToken, fileId));
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    entries.delete(key(botToken, fileId));
    return null;
  }
  return entry.path;
}

export function rememberFilePath(botToken: string, fileId: string, path: string): void {
  if (entries.size >= MAX_ENTRIES) {
    // Oldest first: Map iteration is insertion order.
    for (const oldest of entries.keys()) {
      entries.delete(oldest);
      if (entries.size < MAX_ENTRIES) break;
    }
  }
  entries.set(key(botToken, fileId), { path, expiresAt: Date.now() + TTL_MS });
}

export function forgetFilePath(botToken: string, fileId: string): void {
  entries.delete(key(botToken, fileId));
}
