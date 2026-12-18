// Pool and credential administration MCP tools (TECHNICAL.md §15.1).
// These require administrative scopes. Bot tokens are accepted only as
// create/rotate inputs, are validated against Telegram, encrypted at
// rest by the pool services, and are never returned or logged.

import type { McpServer } from "@modelcontextprotocol/server";
import { retireChannelCredential, rotateCredential } from "../pool/credentials";
import { createChannel, disableChannel, listChannels, updateChannel } from "../pool/service";
import {
  channelIdInput,
  channelInfoOutput,
  createChannelInput,
  emptyInput,
  listChannelsOutput,
  retireCredentialInput,
  retireCredentialOutput,
  rotateCredentialInput,
  rotateCredentialOutput,
  updateChannelInput,
} from "./schemas";
import { type McpToolDeps, annotations, runTool } from "./shared";

export function registerChannelTools(server: McpServer, deps: McpToolDeps): void {
  server.registerTool(
    "list_channels",
    {
      title: "List channels",
      description:
        "List bot pool destinations with safe metadata only (never bot tokens). " +
        "Requires channels:read.",
      inputSchema: emptyInput,
      outputSchema: listChannelsOutput,
      annotations: annotations({ readOnly: true, idempotent: true }),
    },
    async () =>
      runTool(deps, "list_channels", async () => ({
        channels: await listChannels(deps.ctx),
      })),
  );

  server.registerTool(
    "create_channel",
    {
      title: "Create channel",
      description:
        "Add a bot to the pool. Calls Telegram getMe/getChat to validate the bot token and " +
        "channel access, then stores the token encrypted. The bot token is a secret: it is " +
        "never returned. Blank name defaults to the bot username. Requires channels:write.",
      inputSchema: createChannelInput,
      outputSchema: channelInfoOutput,
      annotations: annotations({ readOnly: false, openWorld: true }),
    },
    async (args) =>
      runTool(deps, "create_channel", async () => ({
        ...(await createChannel(deps.ctx, {
          name: args.name,
          chat_id: args.chat_id,
          bot_token: args.bot_token,
          priority: args.priority,
          enabled: args.enabled,
        })),
      })),
  );

  server.registerTool(
    "update_channel",
    {
      title: "Update channel",
      description:
        "Update a bot destination's name, chat ID, priority (placement weight), or enabled " +
        "state. Changing chat_id calls Telegram getChat to verify access first, and is " +
        "refused (409) while the destination still stores chunks, upload parts, or " +
        "pending cleanup in its current chat. " +
        "Requires channels:write.",
      inputSchema: updateChannelInput,
      outputSchema: channelInfoOutput,
      annotations: annotations({ readOnly: false, idempotent: true, openWorld: true }),
    },
    async (args) =>
      runTool(deps, "update_channel", async () => ({
        ...(await updateChannel(deps.ctx, args.channel_id, {
          name: args.name,
          chat_id: args.chat_id,
          priority: args.priority,
          enabled: args.enabled,
        })),
      })),
  );

  server.registerTool(
    "rotate_channel_credential",
    {
      title: "Rotate channel credential",
      description:
        "Rotate a bot's token: calls Telegram getMe to confirm the new token is the same bot " +
        "identity, stores it encrypted as a new credential version, and makes it current. " +
        "Historical chunks keep their recorded credential version. The bot token is a secret: " +
        "it is never returned. Requires credentials:write.",
      inputSchema: rotateCredentialInput,
      outputSchema: rotateCredentialOutput,
      annotations: annotations({ readOnly: false, openWorld: true }),
    },
    async (args) =>
      runTool(deps, "rotate_channel_credential", async () => {
        const credential = await rotateCredential(deps.ctx, args.channel_id, args.bot_token);
        return {
          channel_id: args.channel_id,
          credential_id: credential.id,
          bot_identity_id: credential.bot_identity_id,
          version: credential.version,
          status: credential.status,
          created_at: credential.created_at,
        };
      }),
  );

  server.registerTool(
    "retire_channel_credential",
    {
      title: "Retire channel credential",
      description:
        "Retire one credential version of this channel's bot. Rejected while retained chunks, " +
        "upload parts, or active cleanup items still reference it, and rejected if the " +
        "credential belongs to a different bot. Destructive to that credential version. " +
        "Requires credentials:write.",
      inputSchema: retireCredentialInput,
      outputSchema: retireCredentialOutput,
      annotations: annotations({ readOnly: false, destructive: true, idempotent: true }),
    },
    async (args) =>
      runTool(deps, "retire_channel_credential", async () => {
        await retireChannelCredential(deps.ctx, args.channel_id, args.credential_id);
        return {
          channel_id: args.channel_id,
          credential_id: args.credential_id,
          status: "retired" as const,
        };
      }),
  );

  server.registerTool(
    "disable_channel",
    {
      title: "Disable channel",
      description:
        "Disable a bot destination: no new chunk placement to it, historical references kept " +
        "so existing files still download and clean up. Re-enable with update_channel. " +
        "Requires channels:delete.",
      inputSchema: channelIdInput,
      outputSchema: channelInfoOutput,
      annotations: annotations({ readOnly: false, idempotent: true }),
    },
    async (args) =>
      runTool(deps, "disable_channel", async () => ({
        ...(await disableChannel(deps.ctx, args.channel_id)),
      })),
  );
}
