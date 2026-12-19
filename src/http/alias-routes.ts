// Memorable sharing routes (TECHNICAL.md §12.5): authenticated mints
// and revoke, public resolvers. The alias is a bearer secret in a
// path — that is the feature — so nothing here adds it to telemetry
// (the route pattern is /s/:alias, the parameter is never a resource
// ID), the resolvers answer no-store/no-referrer, and mint/revoke
// carry the name in bodies, never paths.

import {
  type MintedAlias,
  mintDownloadAlias,
  mintGuestAlias,
  resolveDownloadAlias,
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
  ctx.telemetry.scope = "uploads:create";
  const body = await readJsonBody(request);
  const minted = await mintGuestAlias(ctx, auth, { alias: body.alias });
  return jsonResponse(mintedView(request, minted), 201);
}

/** POST /api/aliases/revoke — the name in a body, not a logged path. */
export async function revokeAliasRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  const auth = await authRequest(request, ctx);
  const body = await readJsonBody(request);
  if (typeof body.alias !== "string") throw badRequest("alias is required");
  await revokeAlias(ctx, auth, body.alias.trim().toLowerCase());
  return jsonResponse({ status: "revoked" });
}

/**
 * One resolver answer: a redirect into the existing signed path.
 * No auth type is claimed, on purpose — an unauthenticated 404 is
 * scanner noise (§17), so guessing names writes no telemetry rows,
 * while a link that resolves records only its route pattern.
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

export async function resolveDownloadAliasRoute({ ctx, params }: HandlerArgs): Promise<Response> {
  return redirect(await resolveDownloadAlias(ctx, routeParam(params, "alias")));
}

export async function resolveGuestAliasRoute({ ctx, params }: HandlerArgs): Promise<Response> {
  return redirect(await resolveGuestAlias(ctx, routeParam(params, "alias")));
}
