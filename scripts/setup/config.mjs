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
//
// Reruns merge, never clobber: docs/SETUP.md tells wizard users to
// add a custom-domain `routes` block (and tune vars) in this file,
// so a resumed or repeated setup must not silently drop that. The
// wizard re-asserts only what it owns — worker name, entry point,
// account, and the DB binding's database — and leaves routes,
// workers_dev, vars, cron, extra bindings, and unknown keys alone.

import { readFile, rename, writeFile } from "node:fs/promises";
import { SetupError } from "./redact.mjs";
import { ensureSetupDir } from "./state.mjs";

export const WORKER_NAME = "telegram-cloud-storage";
export const DATABASE_NAME = "telegram-cloud-storage";

export const TEMPLATE = {
  compatibility_date: "2025-12-01",
  triggers: { crons: ["*/5 * * * *"] },
  // Workers Logs on, invocation logs off: invocation logs carry
  // request URLs, which can hold a share alias or a filename (§17).
  observability: { enabled: true, logs: { enabled: true, invocation_logs: false } },
  vars: {
    CHUNK_SIZE: "16777216",
    MAX_FILE_SIZE: "10737418240",
    UPLOAD_TTL_SECONDS: "3600",
    DOWNLOAD_TTL_SECONDS: "900",
    MAX_CONCURRENT_TELEGRAM_OPERATIONS: "2",
    MAX_PART_RETRIES: "3",
    CLEANUP_BATCH_SIZE: "25",
    ENABLE_API_DOCS: "true",
    TELEGRAM_PRESERVE_FILENAMES: "false",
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
    observability: TEMPLATE.observability,
    vars: TEMPLATE.vars,
  };
}

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function corrupt(detail) {
  return new SetupError(
    `.setup/wrangler.json ${detail}. Setup will not overwrite it and lose your customizations: fix it, or move it aside to start from a fresh generated config, then rerun setup.`,
  );
}

/**
 * Merge a freshly generated config into the one already on disk.
 * Owned by the wizard (always updated): name, main, account_id, and
 * the DB binding's database_name/database_id/migrations_dir.
 * Everything else the user put there wins: routes/custom domains,
 * workers_dev (often false once a domain exists), each var, cron
 * triggers, other D1 bindings, and keys this version does not know.
 * Missing defaults are filled in, so new vars still arrive.
 * compatibility_date only ever moves forward.
 */
export function mergeConfig(existing, generated) {
  if (!isPlainObject(existing)) throw corrupt("is not a JSON object");
  if (existing.vars !== undefined && !isPlainObject(existing.vars)) {
    throw corrupt('has a "vars" that is not an object');
  }
  if (existing.d1_databases !== undefined && !Array.isArray(existing.d1_databases)) {
    throw corrupt('has a "d1_databases" that is not an array');
  }
  const databases = [...(existing.d1_databases ?? [])];
  const dbIndex = databases.findIndex((entry) => isPlainObject(entry) && entry.binding === "DB");
  // Extra fields on the DB entry (e.g. preview_database_id) survive.
  const db = { ...(dbIndex >= 0 ? databases[dbIndex] : {}), ...generated.d1_databases[0] };
  if (dbIndex >= 0) databases[dbIndex] = db;
  else databases.push(db);
  const date = existing.compatibility_date;
  return {
    ...generated,
    ...existing,
    name: generated.name,
    main: generated.main,
    account_id: generated.account_id,
    compatibility_date:
      typeof date === "string" && date > generated.compatibility_date
        ? date
        : generated.compatibility_date,
    d1_databases: databases,
    vars: { ...generated.vars, ...existing.vars },
  };
}

/** The existing generated config, or null. Corrupt is an error, never a reset. */
async function readExistingConfig(configPath) {
  let raw;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw corrupt("is not valid JSON");
  }
}

export async function writeConfig(ctx) {
  await ensureSetupDir(ctx.setupDir);
  const generated = buildConfig({
    accountId: ctx.state.accountId,
    workerName: ctx.state.workerName,
    databaseId: ctx.state.databaseId,
    databaseName: ctx.state.databaseName ?? DATABASE_NAME,
  });
  const existing = await readExistingConfig(ctx.configPath);
  const config = existing === null ? generated : mergeConfig(existing, generated);
  // Atomic (temp + rename), like state: an interrupted write must not
  // leave the corrupt file the next run would refuse to touch.
  const temp = `${ctx.configPath}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, ctx.configPath);
  return config;
}
