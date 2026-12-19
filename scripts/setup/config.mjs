// The generated .setup/wrangler.json.
//
// The tracked wrangler.jsonc is a template with comments and a
// placeholder route; setup never overwrites it and never strips JSONC
// comments with a regex. Instead the deployable settings live here as
// a plain object. Drift risk: if the template's vars, cron, or
// compatibility date change, this file must change too —
// test/setup-cloudflare.test.mjs compares the two and fails on drift.
//
// Paths are relative to .setup/, where the generated config lives:
// Wrangler resolves `main` and `migrations_dir` against the config
// file's directory (verified with a 3.99.0 dry run).

import { writeFile } from "node:fs/promises";
import { ensureSetupDir } from "./state.mjs";

export const WORKER_NAME = "telegram-cloud-storage";
export const DATABASE_NAME = "telegram-cloud-storage";

export const TEMPLATE = {
  compatibility_date: "2025-12-01",
  triggers: { crons: ["*/5 * * * *"] },
  vars: {
    CHUNK_SIZE: "16777216",
    MAX_FILE_SIZE: "10737418240",
    UPLOAD_TTL_SECONDS: "3600",
    DOWNLOAD_TTL_SECONDS: "900",
    MAX_CONCURRENT_TELEGRAM_OPERATIONS: "2",
    MAX_PART_RETRIES: "3",
    CLEANUP_BATCH_SIZE: "25",
  },
};

/** Workers.dev only in v1: no routes, account pinned, no secrets. */
export function buildConfig({ accountId, workerName, databaseId, databaseName }) {
  return {
    $schema: "../node_modules/wrangler/config-schema.json",
    name: workerName,
    main: "../src/index.ts",
    compatibility_date: TEMPLATE.compatibility_date,
    account_id: accountId,
    workers_dev: true,
    d1_databases: [
      {
        binding: "DB",
        database_name: databaseName,
        database_id: databaseId,
        migrations_dir: "../migrations",
      },
    ],
    triggers: TEMPLATE.triggers,
    vars: TEMPLATE.vars,
  };
}

export async function writeConfig(ctx) {
  await ensureSetupDir(ctx.setupDir);
  const config = buildConfig({
    accountId: ctx.state.accountId,
    workerName: ctx.state.workerName,
    databaseId: ctx.state.databaseId,
    databaseName: ctx.state.databaseName ?? DATABASE_NAME,
  });
  await writeFile(ctx.configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return config;
}
