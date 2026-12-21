// Operation metadata for the bot pool, keyed by "METHOD /path" as
// route-table.ts dispatches it (see openapi.ts). The pool is
// instance-wide, not per owner. Telegram failures that propagate map
// by kind: 400 invalid_resource (unknown bot or channel), 401 (bot
// token rejected), 403 (bot not a channel admin), 429, 502.

import {
  AUTH_ERRORS,
  type JsonObject,
  arr,
  errs,
  jsonBody,
  jsonResponse,
  obj,
  op,
  pathParam,
  ref,
  scoped,
  str,
} from "./helpers";

const channelId = pathParam("id", "Internal destination ID (ch_…).");
const TELEGRAM_ERRORS = [400, 429, 502];

export const CHANNEL_OPERATIONS: Record<string, JsonObject> = {
  "GET /api/channels": op({
    id: "listChannels",
    tag: "Channels",
    summary: "List destinations",
    description: "Scope: channels:read. Safe metadata, chat_id included; never token material.",
    auth: scoped("channels:read"),
    responses: {
      "200": jsonResponse(obj({ channels: arr(ref("Channel")) })),
      ...errs(...AUTH_ERRORS),
    },
  }),
  "POST /api/channels": op({
    id: "createChannel",
    tag: "Channels",
    summary: "Add a bot destination",
    description:
      "Scope: channels:write. The bot token is proved with getMe and channel " +
      "access with getChat before anything is stored; a public channel is " +
      "refused, because anyone could read the chunks. One bot is enough to " +
      "start; more bots add parallelism and failover. 409 when the name exists. " +
      "A 401 or 403 here can also be Telegram rejecting the bot token or the " +
      "bot's channel access, not only your bearer token.",
    auth: scoped("channels:write"),
    requestBody: jsonBody(ref("CreateChannelRequest")),
    responses: {
      "201": jsonResponse(ref("Channel")),
      ...errs(...TELEGRAM_ERRORS, ...AUTH_ERRORS, 409, 413),
    },
  }),
  "GET /api/channels/{id}": op({
    id: "getChannel",
    tag: "Channels",
    summary: "One destination",
    description: "Scope: channels:read.",
    auth: scoped("channels:read"),
    parameters: [channelId],
    responses: { "200": jsonResponse(ref("Channel")), ...errs(...AUTH_ERRORS, 404) },
  }),
  "GET /api/channels/{id}/health": op({
    id: "getChannelHealth",
    tag: "Channels",
    summary: "Is this bot up right now",
    description:
      "Scope: channels:read. On-demand getMe plus getChat; 200 even when " +
      "unreachable, with reachable false and a short safe error.",
    auth: scoped("channels:read"),
    parameters: [channelId],
    responses: { "200": jsonResponse(ref("ChannelHealth")), ...errs(...AUTH_ERRORS, 404) },
  }),
  "PATCH /api/channels/{id}": op({
    id: "updateChannel",
    tag: "Channels",
    summary: "Rename, reweight, enable, or move a destination",
    description:
      "Scope: channels:write. A chat_id change is proved private first and " +
      "refused with 409 channel_in_use while live references remain; 409 also " +
      "for a taken name.",
    auth: scoped("channels:write"),
    parameters: [channelId],
    requestBody: jsonBody(ref("UpdateChannelRequest")),
    responses: {
      "200": jsonResponse(ref("Channel")),
      ...errs(...TELEGRAM_ERRORS, ...AUTH_ERRORS, 404, 409, 413),
    },
  }),
  "DELETE /api/channels/{id}": op({
    id: "disableChannel",
    tag: "Channels",
    summary: "Disable a destination",
    description:
      "Scope: channels:delete. Disable only: no new placement, historical " +
      "chunk references kept, downloads unaffected. There is no hard delete.",
    auth: scoped("channels:delete"),
    parameters: [channelId],
    responses: { "200": jsonResponse(ref("Channel")), ...errs(...AUTH_ERRORS, 404) },
  }),
  "POST /api/channels/{id}/credentials": op({
    id: "rotateChannelCredential",
    tag: "Channels",
    summary: "Rotate the bot token",
    description:
      "Scope: credentials:write. The new token must belong to the same bot " +
      "identity (422 bot_identity_mismatch otherwise). It becomes current; " +
      "chunk origins keep naming the version that wrote them.",
    auth: scoped("credentials:write"),
    parameters: [channelId],
    requestBody: jsonBody(obj({ bot_token: str("The replacement BotFather token.") })),
    responses: {
      "201": jsonResponse(ref("Credential")),
      ...errs(...TELEGRAM_ERRORS, ...AUTH_ERRORS, 404, 413, 422),
    },
  }),
  "POST /api/channels/{id}/credentials/{credentialId}/retire": op({
    id: "retireChannelCredential",
    tag: "Channels",
    summary: "Retire a credential version",
    description:
      "Scope: credentials:write. Refused while retained chunks, upload parts, " +
      "or active cleanup still reference it (409 credential_in_use); a " +
      "credential from another bot is 422. Already retired is a no-op. No body.",
    auth: scoped("credentials:write"),
    parameters: [channelId, pathParam("credentialId", "Credential version ID.")],
    responses: {
      "200": jsonResponse(obj({ credential_id: str(), status: str() })),
      ...errs(...AUTH_ERRORS, 404, 409, 422),
    },
  }),
};
