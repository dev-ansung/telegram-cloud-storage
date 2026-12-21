// The / + /dashboard split: the simple page carries no admin code, old
// bookmarks redirect, and a limited token can move files but not delete.

import vm from "node:vm";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/context";
import { handleRequest } from "../src/http/router";
import { makeAdminToken, makeTestChannel, makeTestEnv } from "./test-context";

async function setup() {
  const env = await makeTestEnv(16);
  await makeTestChannel(env.ctx);
  const admin = await makeAdminToken(env.ctx);
  const workerEnv: Env = {
    DB: env.db,
    SIGNING_SECRET: "test-signing-secret-0123456789abcdef",
    MASTER_ENCRYPTION_KEY: env.masterKeyB64,
    CHUNK_SIZE: "16",
  };
  const call = async (request: Request) => {
    const response = await handleRequest(request, workerEnv, {
      telegramFactory: (t, _m, options) =>
        env.mock.clientFor(t, options?.observer, options?.channelId ?? null),
    });
    return { response, text: await response.clone().text() };
  };
  const api = (method: string, path: string, token?: string, body?: unknown) =>
    call(
      new Request(`https://storage.example.com${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  return { ...env, admin, call, api };
}

describe("root page and dashboard split", () => {
  it("serves the simple page at /, the dashboard at /dashboard, and redirects /admin", async () => {
    const { api } = await setup();
    const root = await api("GET", "/");
    expect(root.response.status).toBe(200);
    expect(root.text).toContain("Password or token");
    expect(root.text).toContain("Drop a file here, or click to pick one");
    expect(root.text).toContain("Dashboard →");
    // Separate build: no admin tabs, bot or token management,
    // and it never calls the admin-only endpoints a limited token lacks.
    for (const adminOnly of [
      "Recent Telegram errors",
      "Add bot",
      "Load balancing",
      "Create token",
      "Interrupted uploads",
      "/api/channels",
      "/api/stats",
      "/api/telegram-errors",
      "/api/tokens",
    ]) {
      expect(root.text).not.toContain(adminOnly);
    }
    // Same saved-token key as the dashboard, and the inline script parses
    // (the 2026-12-11 outage regression, for this page too).
    expect(root.text).toContain("tcs_admin_token");
    const blocks = [...root.text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
    const script = blocks
      .map((b) => b[1] ?? "")
      .reduce((a, b) => (a.length >= b.length ? a : b), "");
    expect(script.length).toBeGreaterThan(50_000);
    expect(() => new vm.Script(script)).not.toThrow();

    const dashboard = await api("GET", "/dashboard");
    expect(dashboard.response.status).toBe(200);
    expect(dashboard.text).toContain("Recent Telegram errors");
    expect(dashboard.text).toContain("Create token");

    const old = await api("GET", "/admin");
    expect(old.response.status).toBe(302);
    expect(old.response.headers.get("Location")).toBe("/dashboard");
  });

  it("lets an upload & download token move files, and 403s delete", async () => {
    const { admin, call, api } = await setup();
    const made = await api("POST", "/api/tokens", admin, {
      name: "phone",
      preset: "upload_download",
    });
    const limited = (JSON.parse(made.text) as { token: string }).token;

    const created = await api("POST", "/api/uploads", limited, {
      filename: "note.txt",
      size: 20,
    });
    expect(created.response.status).toBe(201);
    const upload = JSON.parse(created.text) as { upload_id: string; upload_url: string };
    const capability = new URL(upload.upload_url).searchParams.get("token") ?? "";
    for (const [part, bytes] of [
      [0, new Uint8Array(16).fill(65)],
      [1, new Uint8Array(4).fill(66)],
    ] as const) {
      const put = await call(
        new Request(
          `https://storage.example.com/transfer/uploads/${upload.upload_id}/${part}?token=${capability}`,
          { method: "PUT", body: bytes as BodyInit },
        ),
      );
      expect(put.response.status).toBe(200);
    }
    expect(
      (await api("POST", `/api/uploads/${upload.upload_id}/complete`, limited, {})).response.status,
    ).toBe(200);

    const list = await api("GET", "/api/files", limited);
    expect(list.response.status).toBe(200);
    expect(list.text).toContain("note.txt");
    const signed = await api("POST", `/api/files/${upload.upload_id}/download-url`, limited, {});
    expect(signed.response.status).toBe(200);
    const url = (JSON.parse(signed.text) as { download_url: string }).download_url;
    const download = await call(new Request(url));
    expect(download.response.status).toBe(200);
    expect(download.text).toBe(`${"A".repeat(16)}BBBB`);

    expect((await api("DELETE", `/api/files/${upload.upload_id}`, limited)).response.status).toBe(
      403,
    );
    expect((await api("GET", "/api/channels", limited)).response.status).toBe(403);
    expect((await api("GET", "/api/stats", limited)).response.status).toBe(403);
  });
});
