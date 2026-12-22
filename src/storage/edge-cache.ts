// Workers Cache API for published files (TECHNICAL.md §12.5).
// Only custom public aliases land here: bytes a caller explicitly
// published under a chosen name. The cache is per-colo — a put in
// one datacenter serves that datacenter, a delete purges only the
// colo that ran it — so revocation is bounded by the response TTL
// everywhere else, never instant globally. That bound is the price
// of the edge, stated in SECURITY.md where publishers will see it.

/** The slice of the Cache API this project uses; injectable in tests. */
export interface EdgeCache {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
  delete(key: string): Promise<boolean>;
}

/** Largest published file the edge holds. Covers and contact sheets
 *  are kilobytes; 10 MiB also admits a short public clip while
 *  keeping one colo entry from evicting everything else. */
export const PUBLIC_CACHE_MAX_BYTES = 10 * 1024 * 1024;

/** How long a published response may live at the edge and in
 *  browsers. One day caps the revocation lag (§12.5). */
export const PUBLIC_CACHE_MAX_AGE_SECONDS = 86_400;

/**
 * The live Workers cache, or null where there is none (tests, local
 * dev without workerd). Absence is not an error: publishing still
 * serves bytes, just from Telegram every time.
 */
export function defaultEdgeCache(): EdgeCache | null {
  const caches = (globalThis as { caches?: { default?: EdgeCache } }).caches;
  return caches?.default ?? null;
}

/** Cache key for one published name on one origin. The name is the
 *  whole key: no query, no headers — a published file is one
 *  representation, and variants (Range, attachment) bypass. */
export function publicAliasCacheKey(origin: string, alias: string): string {
  return `${origin}/s/${alias.toLowerCase()}`;
}

/** Best-effort purge of one published name in this colo. Failure is
 *  swallowed: the TTL bound already covers a missed purge. */
export async function purgePublicAlias(
  cache: EdgeCache | null,
  origin: string,
  alias: string,
): Promise<void> {
  if (!cache) return;
  try {
    await cache.delete(publicAliasCacheKey(origin, alias));
  } catch {
    // TTL is the guarantee; this is only the fast path.
  }
}
