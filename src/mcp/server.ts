// MCP server factory and transport adapter (TECHNICAL.md §15).
// Stateless Streamable HTTP: a fresh McpServer + transport per POST,
// JSON responses, no session ID. GET/DELETE are 405 (no server-push
// stream, no session to terminate). Every POST requires a valid scoped
// bearer token, including initialize and tools/list. tools/list only
// shows tools the token's scopes allow; handlers still enforce scope.
// JSON-RPC bodies/arguments are never logged: telemetry records only
// the method/tool name, required scope, actor, and resource ID.

import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { type AuthContext, authenticate } from "../auth/middleware";
import type { AppContext } from "../context";
import { HttpError } from "../http/errors";
import { MCP_TOOL_META, isMcpToolName, registerMcpTools } from "./tools";

/** MCP bodies carry metadata only (largest: a bot token). 64 KiB is plenty. */
const MAX_MCP_BODY_BYTES = 65_536;

const INSTRUCTIONS =
  "Telegram-backed file storage. MCP tools never carry file bytes: create_upload returns a " +
  "signed part URL template to PUT raw part bytes over HTTP (one part in flight per bot; " +
  "parallelize only across bots), then complete_upload. get_download_url returns a signed " +
  "HTTP download URL. Signed URLs are bearer credentials until they expire. Pool/credential " +
  "tools need administrative scopes; bot tokens are secrets and are never returned.";

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function jsonRpcError(
  status: number,
  code: number,
  message: string,
  data: Record<string, unknown>,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code, message, data } },
    { status, headers },
  );
}

interface BodyPeek {
  method: string | null;
  toolName: string | null;
  resourceId: string | null;
}

const RESOURCE_KEYS = ["upload_id", "file_id", "channel_id", "cleanup_job_id"] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function resourceIdFrom(args: Record<string, unknown> | null): string | null {
  if (!args) return null;
  for (const key of RESOURCE_KEYS) {
    const value = args[key];
    if (typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value)) return value;
  }
  return null;
}

/** Read only method/tool/resource identifiers for telemetry attribution.
 * Arguments themselves (filenames, chat IDs, bot tokens) are not kept. */
function peekBody(parsed: unknown): BodyPeek {
  const peek: BodyPeek = { method: null, toolName: null, resourceId: null };
  const body = asRecord(parsed);
  if (!body) return peek;
  // Protocol-shaped only: a caller-invented method string must not
  // land in telemetry verbatim (events.ts truncates as a backstop).
  if (typeof body.method === "string" && /^[A-Za-z0-9_./-]{1,64}$/.test(body.method)) {
    peek.method = body.method;
  }
  const params = asRecord(body.params);
  if (peek.method === "tools/call" && params && typeof params.name === "string") {
    peek.toolName = params.name;
    peek.resourceId = resourceIdFrom(asRecord(params.arguments));
  }
  return peek;
}

/** Attribute the HTTP telemetry event: read-only MCP operations are not
 * audit mutations, mutating tool calls are. Scope detail is the tool's
 * required scope on tools/call. */
function attributeTelemetry(ctx: AppContext, peek: BodyPeek): void {
  if (peek.method === "tools/call" && peek.toolName && isMcpToolName(peek.toolName)) {
    const meta = MCP_TOOL_META[peek.toolName];
    ctx.telemetry.routeName = `${meta.readOnly ? "MCP" : "POST"} /mcp tools/call ${peek.toolName}`;
    ctx.telemetry.scope = meta.scope;
    ctx.telemetry.resourceId = peek.resourceId;
    return;
  }
  if (peek.method) {
    ctx.telemetry.routeName = `MCP /mcp ${peek.method}`;
    return;
  }
  ctx.telemetry.routeName = "POST /mcp";
}

/** Filter a tools/list JSON response to the token's scopes. Visibility
 * is not authorization: handlers enforce scope on every call. */
async function filterToolsList(response: Response, auth: AuthContext): Promise<Response> {
  if (response.status !== 200) return response;
  const text = await response.clone().text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return response;
  }
  if (typeof parsed !== "object" || parsed === null) return response;
  const result = (parsed as Record<string, unknown>).result;
  if (typeof result !== "object" || result === null) return response;
  const tools = (result as Record<string, unknown>).tools;
  if (!Array.isArray(tools)) return response;
  (result as Record<string, unknown>).tools = tools.filter((tool) => {
    if (typeof tool !== "object" || tool === null) return false;
    const name = (tool as Record<string, unknown>).name;
    return (
      typeof name === "string" &&
      isMcpToolName(name) &&
      auth.scopes.includes(MCP_TOOL_META[name].scope)
    );
  });
  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  return new Response(JSON.stringify(parsed), { status: response.status, headers });
}

export async function handleMcpRequest(
  request: Request,
  ctx: AppContext,
  requestId: string,
): Promise<Response> {
  if (request.method !== "POST") {
    ctx.telemetry.routeName = `${request.method} /mcp`;
    return jsonRpcError(
      405,
      -32000,
      "Method not allowed: MCP is stateless POST-only",
      { code: "method_not_allowed", request_id: requestId },
      { Allow: "POST, OPTIONS" },
    );
  }

  let auth: AuthContext;
  try {
    auth = await authenticate(request, ctx.db, ctx.now().toISOString());
  } catch (error) {
    ctx.telemetry.routeName = "POST /mcp";
    const code = error instanceof HttpError ? error.code : "unauthorized";
    return jsonRpcError(
      401,
      -32001,
      "Unauthorized: a valid scoped bearer token is required",
      { code, request_id: requestId },
      { "WWW-Authenticate": 'Bearer realm="telegram-cloud-storage"' },
    );
  }
  ctx.telemetry.actorTokenId = auth.tokenId;
  ctx.actor = auth;
  ctx.telemetry.authType = "bearer";

  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null && Number(contentLength) > MAX_MCP_BODY_BYTES) {
    ctx.telemetry.routeName = "POST /mcp";
    return jsonRpcError(413, -32000, "Request body is too large", {
      code: "too_large",
      request_id: requestId,
    });
  }
  const clone = request.clone();
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_MCP_BODY_BYTES) {
    ctx.telemetry.routeName = "POST /mcp";
    return jsonRpcError(413, -32000, "Request body is too large", {
      code: "too_large",
      request_id: requestId,
    });
  }
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(text) as unknown;
  } catch {
    parsedBody = undefined; // Let the SDK produce the protocol parse error.
  }
  const peek = peekBody(parsedBody);
  attributeTelemetry(ctx, peek);

  const server = new McpServer(
    { name: "telegram-cloud-storage", version: "0.1.0-beta" },
    { instructions: INSTRUCTIONS, logger: silentLogger },
  );
  registerMcpTools(server, { ctx, auth, origin: new URL(request.url).origin });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: MAX_MCP_BODY_BYTES,
  });
  transport.onerror = () => {};
  await server.connect(transport);
  try {
    const response = await transport.handleRequest(clone, { parsedBody });
    return peek.method === "tools/list" ? await filterToolsList(response, auth) : response;
  } finally {
    await server.close().catch(() => {});
  }
}
