// Whole-wizard tests: a fresh setup, then a resumed one that must
// reconcile instead of recreating, rotating, or redeploying anything.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SCOPES } from "../scripts/setup/admin.mjs";
import { runSetup } from "../scripts/setup/flow.mjs";
import { loadState } from "../scripts/setup/state.mjs";
import {
  ACCOUNT_ID,
  BOT_TOKEN,
  WORKER_URL,
  fail,
  json,
  makeCtx,
  ok,
  tgOk,
} from "./setup-helpers.mjs";

const MIGRATIONS = [
  "0001_init.sql",
  "0002_part_assignments.sql",
  "0003_telemetry.sql",
  "0004_chunk_dedup.sql",
  "0005_upload_creator.sql",
  "0006_ownership.sql",
  "0007_guest_uploads.sql",
  "0008_share_aliases.sql",
  "0009_alias_key_generation.sql",
  "0010_token_suffix.sql",
  "0011_telemetry_indexes.sql",
  "0012_telegram_errors.sql",
  "0013_rows_read_indexes.sql",
];

/** One fake world (Cloudflare + Telegram + Worker) shared across runs. */
function world({ publicChannel = false } = {}) {
  const db = {
    databases: [],
    admin: null,
    secrets: [],
    deployed: false,
    channels: [],
    bytes: null,
    inserts: 0,
  };
  const onWrangler = (args) => {
    const joined = args.join(" ");
    if (args[0] === "whoami") return ok(`│ Personal │ ${ACCOUNT_ID} │`);
    if (joined.startsWith("d1 list")) return ok(JSON.stringify(db.databases));
    if (joined.startsWith("d1 create")) {
      db.databases = [{ uuid: "db-1", name: "telegram-cloud-storage" }];
      return ok("created");
    }
    if (joined.startsWith("d1 migrations")) return ok("applied");
    if (joined.startsWith("deployments")) return db.deployed ? ok("[{}]") : fail("no worker");
    if (joined.startsWith("secret list"))
      return ok(JSON.stringify(db.secrets.map((name) => ({ name }))));
    if (joined.startsWith("secret put")) {
      db.secrets.push(args[2]);
      return ok();
    }
    if (args[0] === "deploy") {
      db.deployed = true;
      return ok(`Deployed telegram-cloud-storage\n  ${WORKER_URL}\n`);
    }
    if (joined.startsWith("d1 execute")) {
      const sql = args[args.indexOf("--command") + 1];
      let results = [];
      if (sql.includes("sqlite_master")) results = [{ name: "files" }, { name: "d1_migrations" }];
      else if (sql.includes("FROM d1_migrations")) results = MIGRATIONS.map((name) => ({ name }));
      else if (sql.includes("bot_credentials")) results = [{ n: db.channels.length }];
      else if (sql.startsWith("INSERT")) {
        db.inserts++;
        db.admin = {
          id: "tok_admin",
          token_hash: sql.match(/'([0-9a-f]{64})'/)[1],
          scopes_json: JSON.stringify(SCOPES),
          owner_id: "owner_default",
          revoked_at: null,
        };
      } else if (sql.includes("tok_admin")) results = db.admin ? [db.admin] : [];
      return ok(JSON.stringify([{ success: true, results }]));
    }
    throw new Error(`unexpected wrangler ${joined}`);
  };
  const fetchFor =
    (ctx) =>
    async (url, init = {}) => {
      const parsed = new URL(url);
      if (parsed.hostname === "api.telegram.org") {
        const method = parsed.pathname.split("/").pop();
        const params = JSON.parse(init.body ?? "{}");
        if (method === "getMe") return tgOk({ id: 42, is_bot: true, username: "files_bot" });
        if (method === "getWebhookInfo") return tgOk({ url: "" });
        if (method === "getChat") {
          return tgOk({
            type: "channel",
            title: "My Files",
            ...(publicChannel ? { username: "my_files_public" } : {}),
          });
        }
        if (method === "getChatMember") {
          return tgOk({
            status: "administrator",
            can_post_messages: true,
            can_delete_messages: true,
          });
        }
        if (method === "sendMessage") return tgOk({ message_id: 5 });
        if (method === "deleteMessage") return tgOk(true);
        if (method === "getUpdates" && params.allowed_updates) {
          const marker = ctx.logs.join("\n").match(/tcs-setup-[0-9a-f]+/)[0];
          return tgOk([
            {
              update_id: 3,
              channel_post: {
                text: marker,
                date: 1_700_000_010,
                chat: { id: -100123, type: "channel", title: "My Files" },
              },
            },
          ]);
        }
        return tgOk([]);
      }
      const { pathname: path } = parsed;
      if (path === "/healthz") return json({ ok: true });
      if (path === "/api/me") return json({ id: "tok_admin", scopes: SCOPES });
      if (path === "/api/channels" && init.method === "GET") return json({ channels: db.channels });
      if (path === "/api/channels") {
        db.channels = [
          {
            id: "ch_1",
            name: "files_bot",
            chat_id: "-100123",
            telegram_bot_id: "42",
            enabled: true,
          },
        ];
        return json(db.channels[0], 201);
      }
      if (path.endsWith("/health")) return json({ reachable: true });
      if (path === "/api/uploads") {
        return json(
          {
            upload_id: "up_1",
            status: "created",
            file_id: null,
            chunk_size: 16777216,
            total_chunks: 1,
            upload_url: `${WORKER_URL}/transfer/uploads/up_1?token=cap-123456789`,
          },
          201,
        );
      }
      if (path.startsWith("/transfer/")) {
        db.bytes = Buffer.from(init.body);
        return json({ sha256: createHash("sha256").update(init.body).digest("hex") });
      }
      if (path.endsWith("/complete")) return json({ file_id: "up_1" });
      if (path.endsWith("/content")) return new Response(db.bytes, { status: 200 });
      if (init.method === "DELETE")
        return json({ cleanup_job_id: "job_1", status: "deleting" }, 202);
      throw new Error(`unexpected fetch ${path}`);
    };
  return { db, onWrangler, fetchFor };
}

describe("setup flow", () => {
  it("fresh setup end to end, then a resume that changes nothing", async () => {
    const { db, onWrangler, fetchFor } = world();
    const first = makeCtx({ onWrangler, queues: { secret: [BOT_TOKEN] } });
    first.fetch = fetchFor(first);
    await runSetup(first);

    expect(first.state).toMatchObject({
      accountId: ACCOUNT_ID,
      databaseId: "db-1",
      workerUrl: WORKER_URL,
      chatId: -100123,
      botId: 42,
      channelId: "ch_1",
      phase: "complete",
    });
    expect(db.secrets.sort()).toEqual(["MASTER_ENCRYPTION_KEY", "SIGNING_SECRET"]);
    const banner = first.logs.join("\n");
    expect(banner).toContain("Test upload and download: passed");
    expect(banner).toContain("storage cleanup is asynchronous");
    expect(banner).not.toContain(BOT_TOKEN);
    expect(banner).not.toContain("cap-123456789");
    // State and config on disk hold no credential of any kind.
    const adminToken = banner.match(/ADMIN_TOKEN: (\S+)/)[1];
    for (const file of ["state.json", "wrangler.json"]) {
      const text = readFileSync(join(first.setupDir, file), "utf8");
      expect(text).not.toContain(adminToken);
      expect(text).not.toContain(BOT_TOKEN);
      expect(text).not.toMatch(/MASTER_ENCRYPTION_KEY|SIGNING_SECRET/);
    }
    // Secrets only ever travelled on stdin.
    for (const command of first.commands) {
      expect(command.args.join(" ")).not.toContain(adminToken);
      expect(command.args.join(" ")).not.toContain(BOT_TOKEN);
    }

    const second = makeCtx({
      setupDir: first.setupDir,
      state: await loadState(first.setupDir),
      onWrangler,
      queues: { secret: [BOT_TOKEN, adminToken] },
    });
    second.fetch = fetchFor(second);
    await runSetup(second);
    const ran = second.commands.map((c) => c.args.slice(1).join(" "));
    expect(ran.some((a) => a.startsWith("deploy "))).toBe(false);
    expect(ran.some((a) => a.startsWith("secret put"))).toBe(false);
    expect(ran.some((a) => a.startsWith("d1 create"))).toBe(false);
    expect(db.inserts).toBe(1);
    expect(db.channels).toHaveLength(1);
    expect(second.logs.join("\n")).toContain("already registered");
    expect(second.logs.join("\n")).toContain("already passed");
  });
  it("hard-stops a resume whose remembered channel has gone public", async () => {
    const { db, onWrangler, fetchFor } = world({ publicChannel: true });
    const ctx = makeCtx({
      state: { workerName: "telegram-cloud-storage", botId: 42, chatId: -100123 },
      onWrangler,
      queues: { secret: [BOT_TOKEN] },
    });
    ctx.fetch = fetchFor(ctx);
    // Not swallowed into discovery, and nothing billable was touched.
    await expect(runSetup(ctx)).rejects.toThrow(/public channel/);
    expect(db.databases).toEqual([]);
    expect(db.deployed).toBe(false);
  });
});
