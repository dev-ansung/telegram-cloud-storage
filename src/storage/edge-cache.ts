// Workers Cache API, two tenants (TECHNICAL.md §9.2, §12.5):
// published custom aliases (bytes a caller explicitly published
// under a chosen name, served edge-first) and the private byte
// cache below (signed/bearer downloads, served only after the
// auth + plan check, so it can never widen access). The cache is
// per-colo — a put in one datacenter serves that datacenter, a
// delete purges only the colo that ran it — so a published name's
// revocation is bounded by the response TTL everywhere else,
// never instant globally. That bound is the price of the edge,
// stated in SECURITY.md where publishers will see it.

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

/** Largest file the private byte cache holds (§9.2). Preview-sized:
 *  covers, images, short clips. Buffering a miss is bounded by this,
 *  and one entry cannot evict everything else in the colo. */
export const BYTE_CACHE_MAX_BYTES = 10 * 1024 * 1024;

/** Byte-cache TTL. Content is immutable and every serve re-runs the
 *  auth + plan check first, so this only bounds how long an orphan
 *  (deleted file, cold colo) copy may sit unserved. One day matches
 *  the published-alias TTL. */
export const BYTE_CACHE_MAX_AGE_SECONDS = 86_400;

/** The plan fields the byte cache keys and validates on. */
export interface ByteCachePlan {
  fileId: string;
  etag: string;
  fileSize: number;
  mimeType: string;
  range: unknown;
  cacheScope?: "private" | "public" | "no-store";
}

/**
 * Key for one file's bytes: file ID + ETag on this origin, never the
 * request URL — a signed token or bearer header must not fragment
 * (or leak into) the key, and the same bytes serve every authorized
 * door. The path is not a route; nothing serves it without the plan
 * check in serveDownload.
 */
export function byteCacheKey(origin: string, fileId: string, etag: string): string {
  return `${origin}/__byte-cache/v1/${encodeURIComponent(fileId)}/${encodeURIComponent(etag)}`;
}

/** Drain a verified chunk stream into one bounded buffer. */
export async function collectBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.length;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/**
 * Serve a small signed/bearer download from the edge byte cache, or
 * fill it from `produce` (the verified Telegram stream, buffered).
 * Returns null when ineligible — caller streams as before. The
 * caller has already authorized and planned: a deleted or invisible
 * file 404s before this runs, so a hit can never leak past the
 * plan. Range, HEAD, published (`public`), and `no-store` plans
 * bypass: a partial representation must never enter a shared cache,
 * and published aliases have their own edge entry (§12.5).
 *
 * The stored entry carries internal headers only — no filename, no
 * disposition, and a `public` Cache-Control the Cache API will
 * actually store (it refuses `private`/`no-store`). It is never
 * served as-is: hits and misses alike answer with the caller's
 * per-request headers, so disposition, CSP, and the signed link's
 * private max-age stay exactly what that door would have sent.
 * Cache failures degrade to a miss, never to a failed download.
 */
export async function serveByteCached(
  cache: EdgeCache | null,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  origin: string | undefined,
  method: string,
  plan: ByteCachePlan,
  headers: Record<string, string>,
  produce: () => Promise<Uint8Array>,
): Promise<Response | null> {
  if (
    !cache ||
    !origin ||
    method !== "GET" ||
    plan.range !== null ||
    plan.fileSize > BYTE_CACHE_MAX_BYTES ||
    plan.cacheScope === "public" ||
    plan.cacheScope === "no-store"
  ) {
    return null;
  }
  const key = byteCacheKey(origin, plan.fileId, plan.etag);
  const hit = await cache.match(key).catch(() => undefined);
  if (
    hit &&
    hit.status === 200 &&
    hit.headers.get("ETag") === plan.etag &&
    Number(hit.headers.get("Content-Length")) === plan.fileSize &&
    hit.body
  ) {
    return new Response(hit.body, { status: 200, headers });
  }
  const bytes = await produce();
  if (bytes.length !== plan.fileSize) {
    throw new Error(`Byte cache fill for ${plan.fileId}: ${bytes.length} != ${plan.fileSize}`);
  }
  const stored = new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": plan.mimeType,
      "Content-Length": String(plan.fileSize),
      ETag: plan.etag,
      "Cache-Control": `public, max-age=${BYTE_CACHE_MAX_AGE_SECONDS}`,
      "X-Content-Type-Options": "nosniff",
    },
  });
  const put = cache.put(key, stored).catch(() => {});
  if (waitUntil) waitUntil(put);
  else await put;
  return new Response(bytes, { status: 200, headers });
}
