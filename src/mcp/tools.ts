// Tool-to-service bindings (TECHNICAL.md §15.1, §15.2).
// File/transfer tools live in file-tools.ts, pool/credential tools in
// channel-tools.ts, schemas in schemas.ts, scope metadata and safe
// result/error plumbing in shared.ts. Handlers call the same services
// as REST and enforce the same scopes.

import type { McpServer } from "@modelcontextprotocol/server";
import { registerChannelTools } from "./channel-tools";
import { registerFileTools } from "./file-tools";
import type { McpToolDeps } from "./shared";

export { MCP_TOOL_META, MCP_TOOL_NAMES, isMcpToolName } from "./shared";
export type { McpToolDeps, McpToolMeta, McpToolName } from "./shared";

/** Register all 16 tools. tools/list visibility is filtered by scope
 * in server.ts; handlers still enforce scope on every call. */
export function registerMcpTools(server: McpServer, deps: McpToolDeps): void {
  registerFileTools(server, deps);
  registerChannelTools(server, deps);
}
