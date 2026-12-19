import { describe, expect, it } from "vitest";
import type { Env } from "../src/context";
import { base64Encode, randomBytes } from "../src/crypto/utils";
import { handleRequest } from "../src/http/router";
import type { TelegramApi } from "../src/telegram/client";
import {
  TEST_BOT_TOKEN,
  TEST_CHAT_ID,
  type TestEnv,
  makeAdminToken,
  makeTestEnv,
  utf8,
} from "./test-context";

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
  options: {
    token?: string;
    body?: unknown;
    rawBody?: Uint8Array;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; json: Record<string, unknown>; headers: Headers }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody as unknown as BodyInit;
    headers["Content-Type"] = "application/octet-stream";
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers["Content-Type"] = "application/json";
  }
  const request = new Request(`https://storage.example.com${path}`, { method, headers, body });
  const response = await handleRequest(request, env, { telegramFactory: factory });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { _raw: text };
  }
  return { status: response.status, json, headers: response.headers };
}

describe("router (TECHNICAL.md §11)", () => {
  it("runs the full HTTP lifecycle: channel -> upload -> parts -> complete -> download -> delete", async () => {
    const env = await makeTestEnv(16);
    const routerEnv = routerEnvFor(env);
    const factory: Factory = (token: string) => env.mock.clientFor(token);
    const admin = await makeAdminToken(env.ctx);

    const health = await call(routerEnv, factory, "GET", "/healthz");
    expect(health.status).toBe(200);
    expect(health.json.ok).toBe(true);

    // No token -> 401.
    const noAuth = await call(routerEnv, factory, "GET", "/api/files");
    expect(noAuth.status).toBe(401);

    const channel = await call(routerEnv, factory, "POST", "/api/channels", {
      token: admin,
      body: { name: "test-channel", chat_id: TEST_CHAT_ID, bot_token: TEST_BOT_TOKEN },
    });
    expect(channel.status).toBe(201);
    expect(channel.json.name).toBe("test-channel");
    expect(JSON.stringify(channel.json)).not.toContain("mock-bot-token");

    const data = utf8("hello http router, multi-chunk file content here");
    const created = await call(routerEnv, factory, "POST", "/api/uploads", {
      token: admin,
      body: { filename: "http.txt", mime_type: "text/plain", size: data.length },
    });
    expect(created.status).toBe(201);
    const uploadId = created.json.upload_id as string;
    const uploadUrl = new URL(created.json.upload_url as string);
    const capability = uploadUrl.searchParams.get("token") ?? "";
    expect(created.json.total_chunks).toBe(Math.ceil(data.length / 16));

    // Upload parts via the signed transfer URL (no bearer token).
    const total = Math.ceil(data.length / 16);
    for (let part = 0; part < total; part++) {
      const start = part * 16;
      const end = Math.min(start + 16, data.length);
      const put = await call(
        routerEnv,
        factory,
        "PUT",
        `/transfer/uploads/${uploadId}/${part}?token=${capability}`,
        { rawBody: data.slice(start, end) },
      );
      expect(put.status).toBe(200);
      expect(put.json.part_number).toBe(part);
    }

    const completed = await call(routerEnv, factory, "POST", `/api/uploads/${uploadId}/complete`, {
      token: admin,
    });
    expect(completed.status).toBe(200);
    expect(completed.json.file_id).toBe(uploadId);

    const listed = await call(routerEnv, factory, "GET", "/api/files", { token: admin });
    expect(listed.status).toBe(200);
    expect((listed.json.files as unknown[]).length).toBe(1);

    // Authenticated content download (full + range).
    const content = await call(routerEnv, factory, "GET", `/api/files/${uploadId}/content`, {
      token: admin,
    });
    expect(content.status).toBe(200);
    expect(content.json._raw).toBe(Buffer.from(data).toString());

    const ranged = await call(routerEnv, factory, "GET", `/api/files/${uploadId}/content`, {
      token: admin,
      headers: { Range: "bytes=6-10" },
    });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("Content-Range")).toBe(`bytes 6-10/${data.length}`);
    expect(ranged.json._raw).toBe("http ");

    // Signed download URL works without a bearer token.
    const urlResp = await call(routerEnv, factory, "POST", `/api/files/${uploadId}/download-url`, {
      token: admin,
    });
    expect(urlResp.status).toBe(200);
    const downloadUrl = new URL(urlResp.json.download_url as string);
    const signed = await call(routerEnv, factory, "GET", downloadUrl.pathname + downloadUrl.search);
    expect(signed.status).toBe(200);
    expect(signed.json._raw).toBe(Buffer.from(data).toString());

    // Stats + cleanup status.
    const stats = await call(routerEnv, factory, "GET", "/api/stats", { token: admin });
    expect(stats.status).toBe(200);
    expect((stats.json.files as { count: number }).count).toBe(1);

    const deleted = await call(routerEnv, factory, "DELETE", `/api/files/${uploadId}`, {
      token: admin,
    });
    expect(deleted.status).toBe(202);
    const jobId = deleted.json.cleanup_job_id as string;
    const job = await call(routerEnv, factory, "GET", `/api/cleanup-jobs/${jobId}`, {
      token: admin,
    });
    expect(job.status).toBe(200);
    expect((job.json.items as unknown[]).length).toBe(total);
  });

  it("rejects a tampered transfer capability and a wrong-scope token", async () => {
    const env = await makeTestEnv(16);
    const routerEnv = routerEnvFor(env);
    const factory: Factory = (token: string) => env.mock.clientFor(token);
    const admin = await makeAdminToken(env.ctx);
    await call(routerEnv, factory, "POST", "/api/channels", {
      token: admin,
      body: { name: "test-channel", chat_id: TEST_CHAT_ID, bot_token: TEST_BOT_TOKEN },
    });
    const data = utf8("0123456789abcdef");
    const created = await call(routerEnv, factory, "POST", "/api/uploads", {
      token: admin,
      body: { filename: "x.bin", size: data.length },
    });
    const uploadId = created.json.upload_id as string;
    const put = await call(
      routerEnv,
      factory,
      "PUT",
      `/transfer/uploads/${uploadId}/0?token=bad.token`,
      {
        rawBody: data,
      },
    );
    expect(put.status).toBe(401);

    // A files:read-only token cannot create uploads.
    const { createApiToken } = await import("../src/auth/api-tokens");
    const { plaintext } = await createApiToken(
      env.ctx.db,
      "reader",
      ["files:read"],
      null,
      new Date().toISOString(),
    );
    const forbidden = await call(routerEnv, factory, "POST", "/api/uploads", {
      token: plaintext,
      body: { filename: "x.bin", size: 4 },
    });
    expect(forbidden.status).toBe(403);
  });
});
