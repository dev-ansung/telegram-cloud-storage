// Cloudflare setup: whoami parsing, generated config, D1, deploy.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseJsonOutput, parseWhoami, selectAccount } from "../scripts/setup/cloudflare.mjs";
import { TEMPLATE, buildConfig } from "../scripts/setup/config.mjs";
import { ensureDatabase } from "../scripts/setup/d1.mjs";
import {
  captureWorkersDevUrl,
  deployWorker,
  putSecrets,
  waitForHealth,
} from "../scripts/setup/deploy.mjs";
import {
  ACCOUNT_ID,
  ROOT,
  WORKER_URL,
  fail,
  json,
  leakedText,
  makeCtx,
  ok,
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
const whoamiTable = (rows) =>
  [
    "Getting User settings…",
    "┌──────────────┬──────────────────────────────────┐",
    "│ Account Name │ Account ID                       │",
    ...rows.map(([name, id]) => `│ ${name} │ ${id} │`),
    "└──────────────┴──────────────────────────────────┘",
  ].join("\n");

describe("whoami (3.99.0 has no --json)", () => {
  it("parses the account table and the unauthenticated line", () => {
    expect(parseWhoami(whoamiTable([["Personal", ACCOUNT_ID]]))).toEqual([
      { id: ACCOUNT_ID, name: "Personal" },
    ]);
    // Wrangler exits 0 here; the line is the only signal.
    expect(parseWhoami("You are not authenticated. Please run `wrangler login`.")).toBeNull();
  });
  it("logs in, then makes the user pick among accounts", async () => {
    const calls = [];
    let loggedIn = false;
    const ctx = makeCtx({
      chooseIndex: 1,
      onWrangler: (args) => {
        calls.push(args[0]);
        if (args[0] === "login") loggedIn = true;
        return ok(
          loggedIn
            ? whoamiTable([
                ["A", "b".repeat(32)],
                ["B", ACCOUNT_ID],
              ])
            : "You are not authenticated.",
        );
      },
    });
    expect((await selectAccount(ctx)).id).toBe(ACCOUNT_ID);
    expect(calls).toEqual(["whoami", "login", "whoami"]);
  });
  it("never silently switches away from the remembered account", async () => {
    const ctx = makeCtx({
      state: { accountId: ACCOUNT_ID },
      onWrangler: () => ok(whoamiTable([["Other", "c".repeat(32)]])),
    });
    await expect(selectAccount(ctx)).rejects.toThrow(/cannot see/);
  });
});

describe("JSON output", () => {
  it("tolerates Wrangler banner and trailing log lines", () => {
    const ctx = makeCtx();
    expect(parseJsonOutput(ctx, 'wrangler 3.99.0\n[{"uuid":"db-1"}]\nDone.', "x")).toEqual([
      { uuid: "db-1" },
    ]);
  });
});

describe("generated config", () => {
  it("has not drifted from the tracked template", () => {
    const raw = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8");
    const template = JSON.parse(
      raw
        .split("\n")
        .filter((l) => !l.trim().startsWith("//"))
        .join("\n"),
    );
    expect(TEMPLATE.vars).toEqual(template.vars);
    expect(TEMPLATE.triggers).toEqual(template.triggers);
    expect(TEMPLATE.observability).toEqual(template.observability);
    expect(TEMPLATE.compatibility_date).toBe(template.compatibility_date);
  });
  it("is workers.dev only, account-pinned, with .setup-relative paths", () => {
    const config = buildConfig({
      accountId: ACCOUNT_ID,
      workerName: "tcs",
      databaseId: "db-1",
      databaseName: "tcs",
    });
    expect(config.workers_dev).toBe(true);
    expect(config.routes).toBeUndefined();
    expect(config.account_id).toBe(ACCOUNT_ID);
    expect(config.main).toBe("../src/index.ts");
    expect(config.d1_databases[0]).toMatchObject({
      binding: "DB",
      migrations_dir: "../migrations",
    });
    expect(JSON.stringify(config)).not.toMatch(/SECRET|ENCRYPTION/);
  });
});

/** Wrangler double for D1: scripted list/schema/migration answers. */
function d1Ctx({ databases, tables = [], applied = MIGRATIONS, ...rest }) {
  const state = { databases, created: false };
  const ctx = makeCtx({
    state: { accountId: ACCOUNT_ID, workerName: "telegram-cloud-storage" },
    ...rest,
    onWrangler: (args) => {
      const joined = args.join(" ");
      if (joined.startsWith("d1 list")) return ok(JSON.stringify(state.databases));
      if (joined.startsWith("d1 create")) {
        state.created = true;
        state.databases = [{ uuid: "db-new", name: "telegram-cloud-storage" }];
        return ok("Successfully created DB");
      }
      if (joined.startsWith("d1 migrations apply")) return ok("applied");
      if (joined.startsWith("d1 execute")) {
        const sql = args[args.indexOf("--command") + 1];
        const results = sql.includes("sqlite_master")
          ? tables.map((name) => ({ name }))
          : applied.map((name) => ({ name }));
        return ok(JSON.stringify([{ success: true, results }]));
      }
      throw new Error(`unexpected ${joined}`);
    },
  });
  return { ctx, state };
}

describe("D1", () => {
  it("creates when missing and reconciles the ID through list", async () => {
    const { ctx, state } = d1Ctx({ databases: [] });
    await ensureDatabase(ctx);
    expect(state.created).toBe(true);
    expect(ctx.state.databaseId).toBe("db-new");
    const config = JSON.parse(readFileSync(ctx.configPath, "utf8"));
    expect(config.d1_databases[0].database_id).toBe("db-new");
  });
  it("reuses an existing compatible database only with confirmation", async () => {
    const tables = ["files", "api_tokens", "d1_migrations", "_cf_KV"];
    const { ctx } = d1Ctx({
      databases: [{ uuid: "db-1", name: "telegram-cloud-storage" }],
      tables,
      queues: { confirm: [true] },
    });
    await ensureDatabase(ctx);
    expect(ctx.state.databaseId).toBe("db-1");
    const declined = d1Ctx({
      databases: [{ uuid: "db-1", name: "telegram-cloud-storage" }],
      tables,
      queues: { confirm: [false] },
    });
    await expect(ensureDatabase(declined.ctx)).rejects.toThrow(/not reused/);
  });
  it("rejects an unrelated database with the same name", async () => {
    const { ctx } = d1Ctx({
      databases: [{ uuid: "db-1", name: "telegram-cloud-storage" }],
      tables: ["customers", "orders"],
      queues: { confirm: [true] },
    });
    await expect(ensureDatabase(ctx)).rejects.toThrow(/does not own \(customers, orders\)/);
  });
  it("fails when migrations are still unapplied after apply", async () => {
    const { ctx } = d1Ctx({ databases: [], applied: MIGRATIONS.slice(0, 5) });
    await expect(ensureDatabase(ctx)).rejects.toThrow(/0006_ownership\.sql/);
  });
});

describe("deploy, secrets, health", () => {
  it("captures the real workers.dev URL, never a guess", () => {
    expect(captureWorkersDevUrl(`Deployed\n  ${WORKER_URL}\n`, "telegram-cloud-storage")).toBe(
      WORKER_URL,
    );
    expect(captureWorkersDevUrl("Deployed somewhere", "tcs")).toBeNull();
  });
  it("guides the user when no workers.dev subdomain exists", async () => {
    const ctx = makeCtx({
      state: { accountId: ACCOUNT_ID, workerName: "tcs" },
      onWrangler: () => fail("You need to register a workers.dev subdomain before publishing"),
    });
    await expect(deployWorker(ctx)).rejects.toThrow(/workers\/onboarding/);
  });
  it("sends secret values on stdin only — never argv, env, or logs", async () => {
    const secret = "super-secret-value-1234567890";
    const ctx = makeCtx({
      state: { accountId: ACCOUNT_ID, workerName: "tcs" },
      onWrangler: (args) =>
        args[1] === "list" ? ok(JSON.stringify([{ name: "SIGNING_SECRET" }])) : ok(),
    });
    ctx.secrets.add(secret);
    await putSecrets(ctx, { SIGNING_SECRET: secret });
    expect(leakedText(ctx)).not.toContain(secret);
    const put = ctx.commands.find((c) => c.args.includes("put"));
    expect(put.options.input).toBe(`${secret}\n`);
    expect(put.args).toContain("--config");
  });
  it("polls health with a bound and reports the last status", async () => {
    let calls = 0;
    const ctx = makeCtx({
      state: { workerUrl: WORKER_URL },
      fetch: async () => (++calls < 3 ? json({ error: 1 }, 500) : json({ ok: true })),
    });
    await waitForHealth(ctx);
    expect(calls).toBe(3);
    const dead = makeCtx({ state: { workerUrl: WORKER_URL }, fetch: async () => json({}, 500) });
    await expect(waitForHealth(dead, { timeoutMs: 5000 })).rejects.toThrow(/HTTP 500/);
  });
});
