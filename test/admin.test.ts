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
    SIGNING_SECRET: "test-signing-secret-0123456789abcdef",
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

describe("admin dashboard (GET /dashboard)", () => {
  it("serves the React app at /dashboard, with all six tabs", async () => {
    const env = await makeTestEnv(16);
    const routerEnv = routerEnvFor(env);
    const factory: Factory = (token: string) => env.mock.clientFor(token);
    for (const path of ["/dashboard"]) {
      const res = await call(routerEnv, factory, "GET", path);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      // The page is a React root plus one inlined bundle; tab labels and
      // UI copy live in that bundle as string literals.
      expect(res.text).toContain('<div id="root">');
      for (const tab of ["Overview", "Upload", "Download", "API", "MCP", "Settings"]) {
        expect(res.text).toContain(tab);
      }
      expect(res.text).not.toContain("/api/telemetry");
      expect(res.text).toContain("Recent Telegram errors");
      expect(res.text).toContain("Admin API token");
      // Pool interaction: one "Add bot" button, per-row "Edit bot", one
      // pool "Refresh" that health-checks every bot. Both forms live in
      // Dialogs that open only on demand.
      expect(res.text).toContain("Add bot");
      expect(res.text).toContain("Edit bot");
      expect(res.text).toContain("Refresh");
      // Priority is edited inline in the Load balancing legend (2026-12-11):
      // one number input per bot, saved on blur/Enter; the add/edit
      // dialogs no longer have a priority field.
      expect(res.text).not.toContain("Priority (1–1000");
      expect(res.text).toContain("Priority for ");
      expect(res.text).toContain("Saving…");
      // Labels in the operator's words: bot, not destination; the
      // internal ch_… ID is not shown in the pool rows.
      expect(res.text).not.toContain("Each bot posts to one private channel.");
      expect(res.text).not.toContain("Destination name");
      // Filetype-agnostic files: one primary "Open" action per file (the
      // browser plays video/audio/PDF/images inline and downloads the
      // rest). No Watch/Listen buttons, no in-page player.
      // Sharing is one dialog (link, QR, native share), both directions.
      expect(res.text).toContain("Request a file");
      expect(res.text).toContain("Copy link");
      expect(res.text).not.toContain('"Watch"');
      expect(res.text).not.toContain('"Listen"');
      expect(res.text).not.toContain("playerOverlay");
      // The Download action forces an attachment with ?download=1.
      expect(res.text).toContain("&download=1");
      // Download tab is a paginated admin file table (2026-12-18):
      // Name, Type, Size, Chunks, Bots, Uploaded, server-side sort and
      // filter, deleted toggle, and a Details drawer. No Owner column
      // yet (ownership is designed, not built). The sort
      // buttons carry aria-labels "Sort by …" with the label filled in
      // at runtime, so only the shared "Sort by " prefix is assertable.
      expect(res.text).toContain("Uploaded");
      expect(res.text).toContain("Sort by ");
      expect(res.text).toContain("Chunks");
      expect(res.text).toContain("Show deleted");
      expect(res.text).toContain("Page ");
      // Load balancing is a real shadcn pie chart (2026-12-11): one
      // slice per bot, sized by placement weight (priority ÷ total
      // priority), labelled with the bot's share, every slice the
      // same explicit gray (#808080, the Recharts default, pinned so a
      // library bump can't change it) with matching legend swatches.
      // The old
      // Bot/Priority/Weight/Files table is gone. The legend under the
      // chart has one priority input per bot (typing updates the pie
      // immediately; blur/Enter saves via PATCH) and no "%" — the pie
      // labels already show the share. The note is explicit that the
      // chart shows placement weight — where the next upload goes —
      // not the actual stored distribution, which the API does not
      // expose per bot.
      expect(res.text).toContain("Load balancing");
      expect(res.text).toContain("Placement weight for new parts");
      expect(res.text).toContain("priority ");
      expect(res.text).toContain("#808080");
      expect(res.text).toContain("not where files are stored");
      expect(res.text).not.toContain("Files / chunks / bytes");
      expect(res.text).not.toContain("Not available");
      // No "Owner" assertion: the string occurs once inside Radix's
      // `ownerDocument` helper in the bundled library code, so a global
      // not.toContain("Owner") would always fail; the Type column comes
      // from the file's own mime type, not an uploader.
      // Simplified upload flow (2026-12-11): one action — drop or pick
      // a file and it uploads. The channel picker and failover live in
      // a collapsed "Advanced" section; session lookup lives in a
      // collapsed "Interrupted uploads" section. Both are native
      // <details> elements with no open attribute, so browsers render
      // them collapsed; the served-HTML test can only assert the
      // sections exist and the old prominent copy is gone.
      expect(res.text).toContain("Drop a file here, or click to pick one");
      expect(res.text).toContain("Interrupted uploads");
      // Upload resume (2026-12-11): picking a file that matches a
      // remembered session (same browser, name + size + lastModified,
      // within the 1-hour session window) prompts to Resume — sending
      // only the missing parts — with a quiet Start over beside it.
      expect(res.text).toContain("Interrupted upload found");
      expect(res.text).toContain("parts already uploaded");
      expect(res.text).toContain("Resume");
      expect(res.text).toContain("Start over");
      expect(res.text).toContain("Advanced");
      expect(res.text).toContain("View in Download");
      // The old prominent lookup card and main-flow internals are gone:
      // no upload IDs or part numbers in the happy path.
      expect(res.text).not.toContain("Look up an upload session");
      expect(res.text).not.toContain("File ID:");
      expect(res.text).not.toContain(" uploaded (");
      // Regression test for the 2026-12-11 site outage: the served
      // inline script must actually parse. The old dashboard embedded
      // its JS in a TS template literal, which Biome only lints as a
      // string — a broken regex escape inside it passed `npm run check`
      // and shipped a dead page. Parsing the rendered script here makes
      // that impossible to miss again, for the React build too.
      const blocks = [...res.text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
      expect(blocks.length).toBeGreaterThan(0);
      const appScript = blocks
        .map((b) => b[1] ?? "")
        .reduce((a, b) => (a.length >= b.length ? a : b), "");
      expect(appScript.length).toBeGreaterThan(100_000);
      expect(() => new vm.Script(appScript)).not.toThrow();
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
