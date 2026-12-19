// Shared MCP tool plumbing (TECHNICAL.md §15): scope metadata,
// handler-level scope enforcement, and safe structured results/errors.
// Tool visibility in tools/list is filtered by scope in server.ts, but
// every handler still enforces its own scope here.

import type { CallToolResult } from "@modelcontextprotocol/server";
import type { Scope } from "../auth/api-tokens";
import { type AuthContext, requireScope } from "../auth/middleware";
import type { AppContext } from "../context";
import { HttpError } from "../http/errors";
import { TelegramError } from "../telegram/errors";

export const MCP_TOOL_NAMES = [
  "create_upload",
  "get_upload_status",
  "preflight_upload",
  "complete_upload",
  "cancel_upload",
  "list_files",
  "get_file_info",
  "get_download_url",
  "delete_file",
  "get_cleanup_status",
  "get_storage_stats",
  "list_channels",
  "create_channel",
  "update_channel",
  "rotate_channel_credential",
  "retire_channel_credential",
  "disable_channel",
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export interface McpToolMeta {
  scope: Scope;
  readOnly: boolean;
}

/** Scope map mirrors the REST equivalents (§12.2, §15.2). */
export const MCP_TOOL_META: Record<McpToolName, McpToolMeta> = {
  create_upload: { scope: "uploads:create", readOnly: false },
  get_upload_status: { scope: "uploads:read", readOnly: true },
  preflight_upload: { scope: "uploads:create", readOnly: false },
  complete_upload: { scope: "uploads:complete", readOnly: false },
  cancel_upload: { scope: "uploads:cancel", readOnly: false },
  list_files: { scope: "files:read", readOnly: true },
  get_file_info: { scope: "files:read", readOnly: true },
  get_download_url: { scope: "files:download", readOnly: true },
  delete_file: { scope: "files:delete", readOnly: false },
  get_cleanup_status: { scope: "files:read", readOnly: true },
  get_storage_stats: { scope: "stats:read", readOnly: true },
  list_channels: { scope: "channels:read", readOnly: true },
  create_channel: { scope: "channels:write", readOnly: false },
  update_channel: { scope: "channels:write", readOnly: false },
  rotate_channel_credential: { scope: "credentials:write", readOnly: false },
  retire_channel_credential: { scope: "credentials:write", readOnly: false },
  disable_channel: { scope: "channels:delete", readOnly: false },
};

export function isMcpToolName(name: string): name is McpToolName {
  return (MCP_TOOL_NAMES as readonly string[]).includes(name);
}

export interface McpToolDeps {
  ctx: AppContext;
  auth: AuthContext;
  /** Public origin of this Worker, for absolute signed transfer URLs. */
  origin: string;
}

function textResult(data: Record<string, unknown>, isError = false): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
    ...(isError ? { isError: true } : {}),
  };
}

/** Safe stable error shape; upstream bodies and secrets never leak. */
function safeError(error: unknown): { code: string; message: string } {
  if (error instanceof HttpError) return { code: error.code, message: error.message };
  if (error instanceof TelegramError) {
    switch (error.kind) {
      case "invalid_resource":
        return {
          code: "invalid_resource",
          message:
            "Telegram could not find that bot or channel — check the chat ID and that the bot is an admin of the channel.",
        };
      case "authentication":
        return {
          code: "unauthorized",
          message: "Telegram rejected the bot token — check that it is still valid.",
        };
      case "permission":
        return {
          code: "forbidden",
          message:
            "Telegram refused: the bot does not have access to that channel — add it as an admin of the channel.",
        };
      case "rate_limited":
        return {
          code: "rate_limited",
          message: "Telegram rate-limited the request — try again shortly.",
        };
      case "transient":
      case "permanent":
        return {
          code: "upstream_error",
          message: "Telegram is temporarily unavailable — try again shortly.",
        };
    }
  }
  return { code: "internal_error", message: "Unexpected internal error" };
}

/**
 * Run one tool handler: enforce the tool's scope inside the handler,
 * return structured content plus a JSON text block, and map failures
 * to MCP isError results with a safe stable code/message.
 */
export async function runTool<T extends Record<string, unknown>>(
  deps: McpToolDeps,
  tool: McpToolName,
  handler: () => Promise<T>,
): Promise<CallToolResult> {
  try {
    requireScope(deps.auth, MCP_TOOL_META[tool].scope);
    return textResult(await handler());
  } catch (error) {
    return textResult({ error: safeError(error) }, true);
  }
}

export interface ToolAnnotationsInput {
  readOnly: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  openWorld?: boolean;
}

export function annotations(input: ToolAnnotationsInput) {
  return {
    readOnlyHint: input.readOnly,
    destructiveHint: input.destructive ?? false,
    idempotentHint: input.idempotent ?? false,
    openWorldHint: input.openWorld ?? false,
  };
}
