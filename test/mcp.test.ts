// MCP transport/protocol tests (TECHNICAL.md §15): stateless
// Streamable HTTP, auth on every POST, GET/DELETE 405, CORS preflight,
// scope-filtered tools/list with handler scope enforcement, protocol
// errors, concurrency, and the official MCP client over the real router.

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/http/router";
import { MCP_TOOL_NAMES } from "../src/mcp/tools";
import { initialize, makeMcpHarness, structured } from "./mcp-helpers";

describe("MCP transport and protocol", () => {
  it("requires auth, answers 405/preflight, and runs initialize/ping/list", async () => {
    const h = await makeMcpHarness();

    const unauth = await h.mcp(undefined, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "mcp-test", version: "0.0.0" },
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("WWW-Authenticate")).toContain("Bearer");
    expect(unauth.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(JSON.stringify(unauth.json)).not.toContain("not_implemented");

    for (const method of ["GET", "DELETE"]) {
      const res = await h.call(method, "/mcp", { token: h.admin });
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toContain("POST");
      expect(res.headers.get("Allow")).toContain("OPTIONS");
    }

    const preflight = await h.call("OPTIONS", "/mcp", {
      headers: {
        Origin: "https://example.com",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "Authorization, MCP-Protocol-Version",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("MCP-Protocol-Version");
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Mcp-Session-Id");
    expect(preflight.headers.get("Access-Control-Expose-Headers")).toContain("Mcp-Session-Id");

    const init = await initialize(h, h.admin);
    expect(init.status).toBe(200);
    const initResult = init.json.result as Record<string, unknown>;
    expect(initResult.protocolVersion).toBe("2025-03-26");
    expect((initResult.serverInfo as Record<string, unknown>).name).toBe("telegram-cloud-storage");
    expect(init.headers.get("Mcp-Session-Id")).toBeNull();

    const ping = await h.mcp(h.admin, "ping");
    expect(ping.status).toBe(200);
    expect(ping.json.result).toEqual({});

    const list = await h.mcp(h.admin, "tools/list");
    expect(list.status).toBe(200);
    const tools = (list.json.result as Record<string, unknown>).tools as Array<
      Record<string, unknown>
    >;
    expect(tools.map((t) => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    for (const tool of tools) {
      expect(tool.description).toBeTypeOf("string");
      expect((tool.inputSchema as Record<string, unknown>).type).toBe("object");
      expect((tool.inputSchema as Record<string, unknown>).additionalProperties).toBe(false);
      expect(tool.outputSchema).toBeTypeOf("object");
      const annotations = tool.annotations as Record<string, unknown>;
      expect(annotations).toHaveProperty("readOnlyHint");
      expect(annotations).toHaveProperty("destructiveHint");
      expect(annotations).toHaveProperty("idempotentHint");
      expect(annotations).toHaveProperty("openWorldHint");
    }
    const deleteTool = tools.find((t) => t.name === "delete_file");
    expect((deleteTool?.annotations as Record<string, unknown>).destructiveHint).toBe(true);
  });

  it("filters tools/list by scope and enforces scope in handlers", async () => {
    const h = await makeMcpHarness();
    await initialize(h, h.admin);
    const reader = await h.scopedToken(["files:read"]);

    const list = await h.mcp(reader, "tools/list");
    const tools = (list.json.result as Record<string, unknown>).tools as Array<
      Record<string, unknown>
    >;
    expect(tools.map((t) => t.name).sort()).toEqual([
      "get_cleanup_status",
      "get_file_info",
      "list_files",
    ]);

    // Hidden from the list, and the handler still denies the call.
    const denied = await h.tool(reader, "delete_file", { file_id: "upl_nope" });
    expect(denied.http.status).toBe(200);
    expect(denied.result.isError).toBe(true);
    expect((structured(denied.result).error as Record<string, unknown>).code).toBe("forbidden");

    const allowed = await h.tool(reader, "list_files", { limit: 5 });
    expect(allowed.result.isError).toBeUndefined();
    expect(structured(allowed.result).files).toEqual([]);
  });

  it("returns safe protocol/tool errors without echoing secrets", async () => {
    const h = await makeMcpHarness();
    await initialize(h, h.admin);

    const unknown = await h.tool(h.admin, "no_such_tool", {});
    expect(unknown.http.json.error).toBeTypeOf("object");
    expect(JSON.stringify(unknown.http.json)).toContain("not found");

    const secret = "super-secret-bot-token-value";
    const invalid = await h.tool(h.admin, "create_channel", {
      chat_id: "-1000000001",
      bot_token: secret,
      priority: 0,
    });
    expect(invalid.result.isError).toBe(true);
    expect(invalid.http.text).not.toContain(secret);

    const extra = await h.tool(h.admin, "list_files", { limit: 1, surprise: secret });
    expect(extra.result.isError).toBe(true);
    expect(extra.http.text).not.toContain(secret);

    const badJson = await h.call("POST", "/mcp", {
      token: h.admin,
      rawBody: "{not json",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
    });
    expect(badJson.status).toBe(400);
    expect(badJson.json.error).toBeTypeOf("object");

    const oversized = await h.call("POST", "/mcp", {
      token: h.admin,
      rawBody: "x".repeat(65_537),
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
    });
    expect(oversized.status).toBe(413);
  });

  it("handles concurrent calls", async () => {
    const h = await makeMcpHarness();
    await initialize(h, h.admin);
    const results = await Promise.all([
      h.tool(h.admin, "get_storage_stats"),
      h.tool(h.admin, "list_files", { limit: 1 }),
      h.tool(h.admin, "list_channels"),
      h.mcp(h.admin, "tools/list"),
      h.mcp(h.admin, "ping"),
    ]);
    for (const result of results) {
      const http = "http" in result ? result.http : result;
      expect(http.status).toBe(200);
    }
  });

  it("works with the official MCP client over Streamable HTTP", async () => {
    const h = await makeMcpHarness();
    const transport = new StreamableHTTPClientTransport(
      new URL("https://storage.example.com/mcp"),
      {
        authProvider: { token: async () => h.admin },
        fetch: async (url, init) =>
          handleRequest(new Request(url, init), h.env, { telegramFactory: h.factory }),
      },
    );
    const client = new Client({ name: "mcp-test-client", version: "0.0.0" });
    await client.connect(transport);
    try {
      await client.ping();
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
      const stats = await client.callTool({ name: "get_storage_stats", arguments: {} });
      expect(stats.isError).toBeUndefined();
      expect(stats.structuredContent).toMatchObject({
        files: { count: 0, bytes: 0 },
        channels: { total: 0, enabled: 0 },
      });
    } finally {
      await client.close();
    }
  });
});
