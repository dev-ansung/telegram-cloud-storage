// Rerunning setup must keep the user's .setup/wrangler.json
// customizations, and `npm run deploy` must find that config itself.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deployArgs } from "../scripts/deploy.mjs";
import { buildConfig, mergeConfig, writeConfig } from "../scripts/setup/config.mjs";
import { ACCOUNT_ID, makeCtx } from "./setup-helpers.mjs";

const generated = (databaseId = "db-2") =>
  buildConfig({ accountId: ACCOUNT_ID, workerName: "tcs", databaseId, databaseName: "tcs" });

/** A wizard config after docs/SETUP.md: custom domain, tuned vars. */
const customized = () => ({
  ...generated("db-1"),
  workers_dev: false,
  routes: [{ pattern: "storage.example.com", custom_domain: true }],
  vars: { CHUNK_SIZE: "8388608", MY_OWN_VAR: "keep-me" },
  triggers: { crons: ["*/15 * * * *"] },
  observability: { enabled: true },
  d1_databases: [
    {
      binding: "DB",
      database_name: "tcs",
      database_id: "db-1",
      migrations_dir: "../migrations",
      preview_database_id: "db-preview",
    },
    { binding: "OTHER", database_name: "other", database_id: "db-other" },
  ],
});

describe("config merge on rerun", () => {
  it("preserves routes, workers_dev, vars, cron, and unknown keys", () => {
    const merged = mergeConfig(customized(), generated());
    expect(merged.routes).toEqual([{ pattern: "storage.example.com", custom_domain: true }]);
    expect(merged.workers_dev).toBe(false);
    expect(merged.vars.CHUNK_SIZE).toBe("8388608"); // tuned value wins
    expect(merged.vars.MY_OWN_VAR).toBe("keep-me");
    expect(merged.vars.MAX_FILE_SIZE).toBe("10737418240"); // missing default filled
    expect(merged.triggers).toEqual({ crons: ["*/15 * * * *"] });
    expect(merged.observability).toEqual({ enabled: true });
  });

  it("still updates what the wizard owns: D1 id, account, name, entry", () => {
    const stale = {
      ...customized(),
      name: "renamed-by-hand",
      main: "../elsewhere.ts",
      account_id: "b".repeat(32),
    };
    const merged = mergeConfig(stale, generated("db-2"));
    expect(merged.d1_databases[0]).toMatchObject({
      binding: "DB",
      database_id: "db-2",
      preview_database_id: "db-preview", // extra DB fields survive
    });
    expect(merged.d1_databases[1].binding).toBe("OTHER");
    expect(merged.name).toBe("tcs");
    expect(merged.main).toBe("../src/index.ts");
    expect(merged.account_id).toBe(ACCOUNT_ID);
  });

  it("keeps an explicit filename-preservation choice, fills the off default", () => {
    // Issue #16 B: rerunning setup must neither turn the flag off for
    // an operator who enabled it nor on for one who never saw it.
    const chosen = { ...customized(), vars: { TELEGRAM_PRESERVE_FILENAMES: "true" } };
    expect(mergeConfig(chosen, generated()).vars.TELEGRAM_PRESERVE_FILENAMES).toBe("true");
    expect(mergeConfig(customized(), generated()).vars.TELEGRAM_PRESERVE_FILENAMES).toBe("false");
    expect(generated().vars.TELEGRAM_PRESERVE_FILENAMES).toBe("false");
  });

  it("only moves compatibility_date forward", () => {
    expect(mergeConfig({ compatibility_date: "2020-01-01" }, generated()).compatibility_date).toBe(
      generated().compatibility_date,
    );
    expect(mergeConfig({ compatibility_date: "2999-01-01" }, generated()).compatibility_date).toBe(
      "2999-01-01",
    );
  });

  it("writeConfig round-trips a customized file instead of clobbering it", async () => {
    const ctx = makeCtx({
      state: { accountId: ACCOUNT_ID, workerName: "tcs", databaseId: "db-2", databaseName: "tcs" },
    });
    writeFileSync(ctx.configPath, JSON.stringify(customized(), null, 2));
    await writeConfig(ctx);
    const onDisk = JSON.parse(readFileSync(ctx.configPath, "utf8"));
    expect(onDisk.routes).toHaveLength(1);
    expect(onDisk.vars.MY_OWN_VAR).toBe("keep-me");
    expect(onDisk.d1_databases[0].database_id).toBe("db-2");
  });

  it("refuses a corrupt existing config and leaves it byte-for-byte alone", async () => {
    const ctx = makeCtx({
      state: { accountId: ACCOUNT_ID, workerName: "tcs", databaseId: "db-2", databaseName: "tcs" },
    });
    for (const corrupt of ['{ "routes": [', '["not", "an", "object"]', '{"vars": "oops"}']) {
      writeFileSync(ctx.configPath, corrupt);
      await expect(writeConfig(ctx)).rejects.toThrow(/will not overwrite it/);
      expect(readFileSync(ctx.configPath, "utf8")).toBe(corrupt);
    }
  });
});

describe("npm run deploy config detection", () => {
  const root = join("some", "checkout");
  const wizardConfig = join(root, ".setup", "wrangler.json");

  it("uses the wizard config when it exists, forwarding extra args", () => {
    expect(deployArgs({ root, exists: (path) => path === wizardConfig })).toEqual([
      "deploy",
      "--config",
      wizardConfig,
    ]);
    expect(
      deployArgs({ root, args: ["--dry-run"], exists: (path) => path === wizardConfig }),
    ).toEqual(["deploy", "--config", wizardConfig, "--dry-run"]);
  });

  it("falls back to Wrangler's own lookup for a manual install", () => {
    expect(deployArgs({ root, exists: () => false })).toEqual(["deploy"]);
  });

  it("never overrides an explicit --config", () => {
    for (const args of [["--config", "mine.json"], ["-c", "mine.json"], ["--config=mine.json"]]) {
      expect(deployArgs({ root, args, exists: () => true })).toEqual(["deploy", ...args]);
    }
  });
});
