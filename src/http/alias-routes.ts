// Memorable sharing routes (TECHNICAL.md §12.5): authenticated mints
// and revoke, public resolvers. A generated alias is a bearer secret
// in a path — resolvers answer no-store/no-referrer and mint/revoke
// carry the name in bodies, never paths. A custom alias is published:
// bytes at /s/name, public caching, edge-cached (§12.5). Nothing
// here adds a name to a log line (route pattern /s/:alias only).

import { serveDownload } from "../storage/download-service";
import {
  PUBLIC_CACHE_MAX_AGE_SECONDS,
  PUBLIC_CACHE_MAX_BYTES,
  publicAliasCacheKey,
} from "../storage/edge-cache";
import { ifNoneMatchMatches } from "../storage/file-headers";
import {
  type MintedAlias,
  mintDownloadAlias,
  mintGuestAlias,
  resolveDownloadAliasTarget,
  resolveGuestAlias,
  revokeAlias,
} from "../storage/share-aliases";
import { badRequest } from "./errors";
import {
  type HandlerArgs,
  absoluteUrl,
  authRequest,
  jsonResponse,
  readJsonBody,
  requireAuth,
  routeParam,
} from "./route-helpers";

function mintedView(request: Request, minted: MintedAlias) {
  return {
    alias: minted.alias,
    url: absoluteUrl(request, minted.path),
    expires_at: minted.expires_at,
    custom: minted.custom,
    ...(minted.max_size_bytes === undefined ? {} : { max_size_bytes: minted.max_size_bytes }),
  };
}

/** POST /api/files/:id/share-alias — generated, or a chosen public name. */
export async function createDownloadAliasRoute({
  request,
  ctx,
  params,
}: HandlerArgs): Promise<Response> {
  const auth = await requireAuth(request, ctx, "files:download");
  const body = await readJsonBody(request);
  const minted = await mintDownloadAlias(ctx, auth, routeParam(params, "id"), {
    alias: body.alias,
    public: body.public,
  });
  return jsonResponse(mintedView(request, minted), 201);
}

/** POST /api/upload-invitations/alias — generated only, ever. */
export async function createGuestAliasRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  const auth = await authRequest(request, ctx);
  ctx.log.scope = "uploads:create";
  const body = await readJsonBody(request);
  const minted = await mintGuestAlias(ctx, auth, { alias: body.alias });
  return jsonResponse(mintedView(request, minted), 201);
}

/** POST /api/aliases/revoke — the name in a body, not a logged path. */
export async function revokeAliasRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  const auth = await authRequest(request, ctx);
  const body = await readJsonBody(request);
  if (typeof body.alias !== "string") throw badRequest("alias is required");
  await revokeAlias(ctx, auth, body.alias.trim().toLowerCase(), new URL(request.url).origin);
  return jsonResponse({ status: "revoked" });
}

/**
 * Generated names: one redirect into the signed path, no-store.
 * No auth type is claimed, on purpose — a guess and a real link log
 * the same route pattern (§17) and neither writes a D1 row.
 */
function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export async function resolveDownloadAliasRoute({
  request,
  ctx,
  params,
  url,
}: HandlerArgs): Promise<Response> {
  const alias = routeParam(params, "alias").toLowerCase();
  const range = request.headers.get("Range");
  const cacheable =
    request.method === "GET" && range === null && url.search === "" && ctx.edgeCache !== null;
  const cacheKey = publicAliasCacheKey(url.origin, alias);
  if (cacheable && ctx.edgeCache) {
    // Edge first: a hit skips D1 and Telegram entirely. That is the
    // point, and also the revocation bound — a name revoked in
    // another colo serves here until the TTL (§12.5). Only published
    // names are ever put, so a hit is proof of publication.
    const hit = await ctx.edgeCache.match(cacheKey).catch(() => undefined);
    if (hit) {
      const etag = hit.headers.get("ETag");
      const ifNoneMatch = request.headers.get("If-None-Match");
      if (etag && ifNoneMatch && ifNoneMatchMatches(ifNoneMatch, etag)) {
        return new Response(null, {
          status: 304,
          headers: {
            ETag: etag,
            "Cache-Control": hit.headers.get("Cache-Control") ?? "public",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          },
        });
      }
      return hit;
    }
  }
  const target = await resolveDownloadAliasTarget(ctx, alias);
  if (!target.custom || target.signedPath) return redirect(target.signedPath as string);
  // Published: bytes here, publicly cacheable for a day. Range
  // answers are never cached — a partial representation in a shared
  // cache is a poisoning and correctness hazard, and media clients
  // revalidate cheaply with the ETag instead.
  const response = await serveDownload(
    ctx,
    target.fileId,
    range,
    request.method,
    url.searchParams.get("download") === "1",
    request.headers.get("If-Range"),
    {
      ifNoneMatch: request.headers.get("If-None-Match"),
      cacheMaxAgeSeconds: PUBLIC_CACHE_MAX_AGE_SECONDS,
      cacheScope: range === null ? "public" : "no-store",
    },
  );
  const size = Number(response.headers.get("Content-Length") ?? "0");
  if (response.status === 200 && range === null && size > PUBLIC_CACHE_MAX_BYTES) {
    // Over the edge cap: browsers revalidate by ETag (304, one D1
    // read) instead of holding a day-old copy we cannot purge.
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "public, max-age=0, must-revalidate");
    return new Response(response.body, { status: 200, headers });
  }
  if (!cacheable || !ctx.edgeCache || response.status !== 200) return response;
  // Buffer before caching: a stream that truncates mid-Telegram-fetch
  // must never become a day-long cached partial file. At ≤10 MiB the
  // buffer is bounded and the first byte waits for verified bytes.
  const bytes = new Uint8Array(await response.arrayBuffer());
  const complete = new Response(bytes, { status: 200, headers: response.headers });
  const put = ctx.edgeCache.put(cacheKey, complete.clone()).catch(() => {});
  if (ctx.waitUntil) ctx.waitUntil(put);
  else await put;
  return complete;
}

export async function resolveGuestAliasRoute({ ctx, params }: HandlerArgs): Promise<Response> {
  return redirect(await resolveGuestAlias(ctx, routeParam(params, "alias")));
}
