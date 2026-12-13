// Channel and credential administration routes (TECHNICAL.md §11.1).
// Scoped bearer token required; responses carry safe metadata only.

import { retireChannelCredential, rotateCredential } from "../pool/credentials";
import { checkChannelHealth } from "../pool/health";
import {
  createChannel,
  disableChannel,
  getChannel,
  listChannels,
  updateChannel,
} from "../pool/service";
import { badRequest } from "./errors";
import {
  type HandlerArgs,
  jsonResponse,
  readJsonBody,
  requireAuth,
  routeParam,
} from "./route-helpers";

export async function listChannelsRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "channels:read");
  return jsonResponse({ channels: await listChannels(ctx) });
}

export async function createChannelRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "channels:write");
  const body = await readJsonBody(request);
  const channel = await createChannel(ctx, {
    name: body.name as string | undefined,
    chat_id: body.chat_id as string,
    bot_token: body.bot_token as string,
    priority: body.priority as number | undefined,
    enabled: body.enabled as boolean | undefined,
  });
  return jsonResponse(channel, 201);
}

export async function getChannelRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "channels:read");
  return jsonResponse(await getChannel(ctx, routeParam(params, "id")));
}

export async function getChannelHealthRoute({
  request,
  ctx,
  params,
}: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "channels:read");
  return jsonResponse(await checkChannelHealth(ctx, routeParam(params, "id")));
}

export async function updateChannelRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "channels:write");
  const body = await readJsonBody(request);
  return jsonResponse(
    await updateChannel(ctx, routeParam(params, "id"), {
      name: body.name as string | undefined,
      chat_id: body.chat_id as string | undefined,
      priority: body.priority as number | undefined,
      enabled: body.enabled as boolean | undefined,
    }),
  );
}

export async function disableChannelRoute({
  request,
  ctx,
  params,
}: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "channels:delete");
  return jsonResponse(await disableChannel(ctx, routeParam(params, "id")));
}

export async function rotateCredentialRoute({
  request,
  ctx,
  params,
}: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "credentials:write");
  const body = await readJsonBody(request);
  if (typeof body.bot_token !== "string" || !body.bot_token) {
    throw badRequest("bot_token is required");
  }
  const credential = await rotateCredential(ctx, routeParam(params, "id"), body.bot_token);
  return jsonResponse(
    {
      credential_id: credential.id,
      bot_identity_id: credential.bot_identity_id,
      version: credential.version,
      status: credential.status,
      created_at: credential.created_at,
    },
    201,
  );
}

export async function retireCredentialRoute({
  request,
  ctx,
  params,
}: HandlerArgs): Promise<Response> {
  await requireAuth(request, ctx, "credentials:write");
  const credentialId = routeParam(params, "credentialId");
  await retireChannelCredential(ctx, routeParam(params, "id"), credentialId);
  return jsonResponse({ credential_id: credentialId, status: "retired" });
}
