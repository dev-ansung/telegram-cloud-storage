// Shared MCP test harness: real router + mock Telegram + fake D1.
// Tokens here are local test tokens only.

import { type Scope, createApiToken } from "../src/auth/api-tokens";
import type { Env } from "../src/context";
import { handleRequest } from "../src/http/router";
import type { TelegramClientFactory } from "../src/telegram/client";
import { type TestEnv, makeAdminToken, makeTestEnv } from "./test-context";

export interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown>;
}

export interface McpHarness {
  testEnv: TestEnv;
  env: Env;
  factory: TelegramClientFactory;
  admin: string;
  call: (
    method: string,
    path: string,
    options?: {
      token?: string;
      body?: unknown;
      rawBody?: Uint8Array | string;
      headers?: Record<string, string>;
    },
  ) => Promise<HttpResult>;
  mcp: (
    token: string | undefined,
    method: string,
    params?: Record<string, unknown>,
    id?: number | null,
  ) => Promise<HttpResult>;
  tool: (
    token: string,
    name: string,
    args?: Record<string, unknown>,
  ) => Promise<{ http: HttpResult; result: Record<string, unknown> }>;
  scopedToken: (scopes: Scope[]) => Promise<string>;
}

export async function makeMcpHarness(): Promise<McpHarness> {
  const testEnv = await makeTestEnv(16);
  const env: Env = {
    DB: testEnv.db,
    SIGNING_SECRET: "test-signing-secret-0123456789abcdef",
    MASTER_ENCRYPTION_KEY: testEnv.masterKeyB64,
    CHUNK_SIZE: "16",
    MAX_FILE_SIZE: String(1024 * 1024),
    UPLOAD_TTL_SECONDS: "3600",
    DOWNLOAD_TTL_SECONDS: "900",
    MAX_CONCURRENT_TELEGRAM_OPERATIONS: "2",
    MAX_PART_RETRIES: "3",
    CLEANUP_BATCH_SIZE: "25",
  };
  const factory: TelegramClientFactory = (token, _maxConcurrent, options) =>
    testEnv.mock.clientFor(token, options?.observer, options?.channelId ?? null);
  const admin = await makeAdminToken(testEnv.ctx);

  const call: McpHarness["call"] = async (method, path, options = {}) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.rawBody !== undefined) {
      body = options.rawBody as BodyInit;
      headers["Content-Type"] ??= "application/octet-stream";
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers["Content-Type"] ??= "application/json";
    }
    const request = new Request(`https://storage.example.com${path}`, { method, headers, body });
    const response = await handleRequest(request, env, {
      telegramFactory: factory,
      edgeCache: testEnv.edgeCache,
    });
    const text = await response.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { _raw: text };
    }
    return { status: response.status, headers: response.headers, text, json };
  };

  const mcp: McpHarness["mcp"] = async (token, method, params, id = 1) =>
    call("POST", "/mcp", {
      token,
      headers: {
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-03-26",
      },
      body: {
        jsonrpc: "2.0",
        ...(id === null ? {} : { id }),
        method,
        ...(params === undefined ? {} : { params }),
      },
    });

  const tool: McpHarness["tool"] = async (token, name, args = {}) => {
    const http = await mcp(token, "tools/call", { name, arguments: args });
    const result = (http.json.result ?? {}) as Record<string, unknown>;
    return { http, result };
  };

  const scopedToken = async (scopes: Scope[]): Promise<string> => {
    const { plaintext } = await createApiToken(
      testEnv.ctx.db,
      `scoped-${scopes.join("-")}`,
      scopes,
      null,
      new Date().toISOString(),
    );
    return plaintext;
  };

  return { testEnv, env, factory, admin, call, mcp, tool, scopedToken };
}

export function structured(result: Record<string, unknown>): Record<string, unknown> {
  return (result.structuredContent ?? {}) as Record<string, unknown>;
}

export async function initialize(harness: McpHarness, token: string): Promise<HttpResult> {
  const init = await harness.mcp(token, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "0.0.0" },
  });
  await harness.mcp(token, "notifications/initialized", undefined, null);
  return init;
}
