import { describe, expect, it } from "vitest";
import type { Env } from "../src/context";
import { base64Encode, randomBytes } from "../src/crypto/utils";
import { handleRequest } from "../src/http/router";
import type { TelegramApi } from "../src/telegram/client";
import { type TestEnv, makeAdminToken, makeTestEnv } from "./test-context";

type Factory = (token: string) => TelegramApi;

function routerEnvFor(env: TestEnv): Env {
  return {
    DB: env.db,
    SIGNING_SECRET: "test-signing-secret-0123456789abcdef",
    MASTER_ENCRYPTION_KEY: base64Encode(randomBytes(32)),
    CHUNK_SIZE: "16",
    MAX_FILE_SIZE: String(1024 * 1024),
    UPLOAD_TTL_SECONDS: "3600",
    DOWNLOAD_TTL_SECONDS: "900",
    MAX_CONCURRENT_TELEGRAM_OPERATIONS: "2",
    MAX_PART_RETRIES: "3",
    CLEANUP_BATCH_SIZE: "25",
  };
}

async function call(
  env: Env,
  factory: Factory,
  method: string,
  path: string,
  options: { token?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Headers; text: string }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const request = new Request(`https://storage.example.com${path}`, { method, headers });
  const response = await handleRequest(request, env, { telegramFactory: factory });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

function expectCors(headers: Headers): void {
  expect(headers.get("Access-Control-Allow-Origin")).toBe("*");
  expect(headers.get("Access-Control-Allow-Methods")).toContain("OPTIONS");
  expect(headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
  expect(headers.get("Access-Control-Allow-Headers")).toContain("Content-Type");
  expect(headers.get("Access-Control-Max-Age")).toBe("86400");
  expect(headers.get("Access-Control-Allow-Credentials")).toBeNull();
}

describe("CORS (admin dashboard in the browser)", () => {
  it("answers preflights on /api/* with 204 and CORS headers, no auth", async () => {
    const env = await makeTestEnv(16);
    const routerEnv = routerEnvFor(env);
    const factory: Factory = (token: string) => env.mock.clientFor(token);
    const preflight = await call(routerEnv, factory, "OPTIONS", "/api/stats", {
      headers: {
        Origin: "https://example.com",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "Authorization",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.text).toBe("");
    expectCors(preflight.headers);
  });

  it("answers preflights on /healthz and /transfer/*, and 404s unknown paths", async () => {
    const env = await makeTestEnv(16);
    const routerEnv = routerEnvFor(env);
    const factory: Factory = (token: string) => env.mock.clientFor(token);
    const health = await call(routerEnv, factory, "OPTIONS", "/healthz", {
      headers: { Origin: "https://example.com" },
    });
    expect(health.status).toBe(204);
    expectCors(health.headers);

    const transfer = await call(routerEnv, factory, "OPTIONS", "/transfer/uploads/x/0", {
      headers: { Origin: "https://example.com" },
    });
    expect(transfer.status).toBe(204);
    expectCors(transfer.headers);

    const unknown = await call(routerEnv, factory, "OPTIONS", "/nope", {
      headers: { Origin: "https://example.com" },
    });
    expect(unknown.status).toBe(404);
    expectCors(unknown.headers);
  });

  it("attaches CORS headers to success, 401, and 404 responses", async () => {
    const env = await makeTestEnv(16);
    const routerEnv = routerEnvFor(env);
    const factory: Factory = (token: string) => env.mock.clientFor(token);
    const admin = await makeAdminToken(env.ctx);

    const health = await call(routerEnv, factory, "GET", "/healthz");
    expect(health.status).toBe(200);
    expectCors(health.headers);

    const noAuth = await call(routerEnv, factory, "GET", "/api/stats");
    expect(noAuth.status).toBe(401);
    expectCors(noAuth.headers);

    const authed = await call(routerEnv, factory, "GET", "/api/stats", { token: admin });
    expect(authed.status).toBe(200);
    expectCors(authed.headers);

    const missing = await call(routerEnv, factory, "GET", "/api/files/nope", { token: admin });
    expect(missing.status).toBe(404);
    expectCors(missing.headers);
  });
});
