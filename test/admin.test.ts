import vm from "node:vm";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/context";
import { insertBotIdentity, insertStorageChannel } from "../src/db/repositories";
import { handleRequest } from "../src/http/router";
import { encryptAndStoreCredential } from "../src/pool/credentials";
import type { TelegramApi } from "../src/telegram/client";
import {
  TEST_BOT_TOKEN,
  TEST_CHAT_ID,
  type TestEnv,
  makeAdminToken,
  makeTestEnv,
} from "./test-context";

type Factory = (token: string) => TelegramApi;

function routerEnvFor(env: TestEnv): Env {
  return {
    DB: env.db,
    SIGNING_SECRET: "test-signing-secret",
    MASTER_ENCRYPTION_KEY: env.masterKeyB64,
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
  token?: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown>; text: string; headers: Headers }> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const request = new Request(`https://storage.example.com${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await handleRequest(request, env, { telegramFactory: factory });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { _raw: text };
  }
  return { status: response.status, json, text, headers: response.headers };
}

describe("admin dashboard (GET / and /admin)", () => {
  it("serves the same HTML page at / and /admin, with all six tabs", async () => {
    const env = await makeTestEnv(16);
    const routerEnv = routerEnvFor(env);
    const factory: Factory = (token: string) => env.mock.clientFor(token);
    for (const path of ["/", "/admin"]) {
      const res = await call(routerEnv, factory, "GET", path);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      for (const tab of ["Overview", "Upload", "Download", "API", "MCP", "Settings"]) {
        expect(res.text).toContain(tab);
      }
      expect(res.text).toContain("Admin API token");
      // Pool interaction: one "Add bot" button, per-row "Edit bot", one
      // pool "Refresh" that health-checks every bot. Both forms are
      // hidden until opened, and there is no per-channel Check button.
      expect(res.text).toContain("Add bot");
      expect(res.text).toContain("Edit bot");
      expect(res.text).toContain("Refresh");
      expect(res.text).toContain('id="addCard" style="display:none"');
      expect(res.text).toContain('id="editCard" style="display:none"');
      expect(res.text).not.toContain(">Check<");
      // Labels in the operator's words: bot, not destination; the
      // internal ch_… ID is not shown in the pool rows.
      expect(res.text).toContain("Each bot posts to one private channel.");
      expect(res.text).not.toContain("Destination name");
      expect(res.text).not.toContain(">Channel</th><th>Bot</th>");
      // Priority lives in both forms: default 100 on add, pre-filled
      // with the current value on edit.
      expect(res.text).toContain('id="chPriority" value="100"');
      expect(res.text).toContain('id="edPriority"');
      // Filetype-agnostic files: one primary "Open" action per file (the
      // browser plays video/audio/PDF/images inline and downloads the
      // rest). No Watch/Listen buttons, no in-page player.
      expect(res.text).toContain('textContent = "Open"');
      expect(res.text).not.toContain('textContent = "Watch"');
      expect(res.text).not.toContain('textContent = "Listen"');
      expect(res.text).not.toContain('id="playerOverlay"');
      expect(res.text).not.toContain('id="playerVideo"');
      // The Download button forces an attachment with ?download=1.
      expect(res.text).toContain('"&download=1"');
      // Regression test for the 2026-12-11 site outage: the dashboard's
      // inline script must actually parse. Biome only lints the TS
      // template literal as a string, so a broken regex escape inside it
      // ("/^https?:\\/\\//i" cooked to "/^https?:///i", whose "//"
      // commented out the rest of the line and left the IIFE unclosed)
      // passed `npm run check` and shipped a dead page. Parsing the
      // rendered script here makes that impossible to miss again.
      const script = res.text.match(/<script>([\s\S]*?)<\/script>/);
      expect(script).not.toBeNull();
      expect(() => new vm.Script(script?.[1] ?? "")).not.toThrow();
      // Signed URLs are absolute (the API returns the full origin), so
      // the player and Copy-signed-link must use them as-is: prepending
      // the origin again produced a doubled
      // "https://storage.ansung.devhttps://storage.ansung.dev/…" URL.
      expect(res.text).toContain("function absUrl(u)");
      expect(res.text).toContain("absUrl(res.download_url)");
      expect(res.text).not.toContain("window.location.origin + res.download_url");
      expect(res.text).not.toContain("mock-bot-token");
    }
  });
});

describe("channel health (GET /api/channels/:id/health)", () => {
  it("reports reachable when getMe and getChat succeed", async () => {
    const env = await makeTestEnv(16);
    const routerEnv = routerEnvFor(env);
    const factory: Factory = (token: string) => env.mock.clientFor(token);
    const admin = await makeAdminToken(env.ctx);
    // Create the channel through the router so its credential is
    // encrypted with the router's master key (the test ctx key differs).
    const created = await call(routerEnv, factory, "POST", "/api/channels", admin, {
      name: "test-channel",
      chat_id: TEST_CHAT_ID,
      bot_token: TEST_BOT_TOKEN,
    });
    expect(created.status).toBe(201);
    const channelId = created.json.id as string;
    const res = await call(routerEnv, factory, "GET", `/api/channels/${channelId}/health`, admin);
    expect(res.status).toBe(200);
    expect(res.json.reachable).toBe(true);
    expect(res.json.bot_username).toBe("test_bot");
    expect(res.json.telegram_bot_id).toBe("1001");
    expect(typeof res.json.last_checked_at).toBe("string");
    expect(JSON.stringify(res.json)).not.toContain(TEST_BOT_TOKEN);
  });

  it("reports unreachable when the stored credential no longer works", async () => {
    const env = await makeTestEnv(16);
    const routerEnv = routerEnvFor(env);
    const factory: Factory = (token: string) => env.mock.clientFor(token);
    const admin = await makeAdminToken(env.ctx);
    // A channel whose bot token was never registered with the mock
    // Telegram server: getMe fails with 401, so the check must report
    // unreachable instead of throwing.
    const identity = {
      id: "bot_deadbeef",
      telegram_bot_id: "9999",
      username: "dead_bot",
      created_at: new Date().toISOString(),
    };
    await insertBotIdentity(env.db, identity);
    const credential = await encryptAndStoreCredential(env.ctx, identity.id, "bad-token");
    const channelId = "ch_deadbeef";
    await insertStorageChannel(env.db, {
      id: channelId,
      name: "dead-channel",
      chat_id: TEST_CHAT_ID,
      bot_identity_id: identity.id,
      current_credential_id: credential.id,
      enabled: 1,
      priority: 100,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const res = await call(routerEnv, factory, "GET", `/api/channels/${channelId}/health`, admin);
    expect(res.status).toBe(200);
    expect(res.json.reachable).toBe(false);
    expect(typeof res.json.error).toBe("string");
    expect(JSON.stringify(res.json)).not.toContain("bad-token");
  });

  it("requires auth and 404s for an unknown channel", async () => {
    const env = await makeTestEnv(16);
    const routerEnv = routerEnvFor(env);
    const factory: Factory = (token: string) => env.mock.clientFor(token);
    const admin = await makeAdminToken(env.ctx);
    const noAuth = await call(routerEnv, factory, "GET", "/api/channels/ch_nope/health");
    expect(noAuth.status).toBe(401);
    const missing = await call(routerEnv, factory, "GET", "/api/channels/ch_nope/health", admin);
    expect(missing.status).toBe(404);
  });
});
