// D1: locate/create/reuse, schema check, migrations, SQL queries.
//
// An existing database is reused only after explicit confirmation and
// a schema check — an unrelated database that happens to share the
// name is rejected, and nothing is ever dropped or reset. SQL goes
// through `d1 execute --command`, so it must contain constants and
// validated hashes only, never a raw credential (see admin.mjs).

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { expectOk, parseJsonOutput, wrangler } from "./cloudflare.mjs";
import { DATABASE_NAME, writeConfig } from "./config.mjs";
import { SetupError } from "./redact.mjs";

// Every table the bundled migrations create, plus Wrangler/SQLite's own.
export const KNOWN_TABLES = new Set([
  "bot_identities",
  "bot_credentials",
  "storage_channels",
  "files",
  "file_chunks",
  "upload_sessions",
  "upload_session_candidates",
  "upload_parts",
  "api_tokens",
  "idempotency_keys",
  "cleanup_jobs",
  "cleanup_job_items",
  "upload_part_assignments",
  // Pre-0012 tables stay known so an existing database is still
  // recognised before its migrations run.
  "telemetry_events",
  "telemetry_archives",
  "telegram_errors",
  "physical_chunks",
  "owners",
  "upload_invitations",
  "share_aliases",
  "d1_migrations",
  "sqlite_sequence",
]);

export async function listDatabases(ctx) {
  const result = expectOk(ctx, await wrangler(ctx, ["d1", "list", "--json"]), "wrangler d1 list");
  const rows = parseJsonOutput(ctx, result.stdout, "wrangler d1 list");
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    id: row.uuid ?? row.id,
    name: row.name,
  }));
}

/** One remote SQL statement; returns result rows. Constants/hashes only. */
export async function d1Query(ctx, sql) {
  const result = expectOk(
    ctx,
    await wrangler(
      ctx,
      [
        "d1",
        "execute",
        ctx.state.databaseName ?? DATABASE_NAME,
        "--remote",
        "--json",
        "--yes",
        "--command",
        sql,
      ],
      { config: true },
    ),
    "wrangler d1 execute",
  );
  const parsed = parseJsonOutput(ctx, result.stdout, "wrangler d1 execute");
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  if (first?.success === false) throw new SetupError("D1 rejected a setup query.");
  // Some Wrangler paths serialize SQL NULL as the string "null"; none
  // of setup's queries has a legitimate "null" value.
  return (first?.results ?? []).map((row) =>
    Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === "null" ? null : v])),
  );
}

export async function bundledMigrations(ctx) {
  const names = await readdir(join(ctx.root, "migrations"));
  return names.filter((name) => name.endsWith(".sql")).sort();
}

/** Reject a database holding tables or migrations that are not ours. */
export async function checkSchema(ctx) {
  const tables = (await d1Query(ctx, "SELECT name FROM sqlite_master WHERE type='table'")).map(
    (row) => row.name,
  );
  const foreign = tables.filter((name) => !KNOWN_TABLES.has(name) && !name.startsWith("_cf_"));
  if (foreign.length > 0) {
    throw new SetupError(
      `Database "${ctx.state.databaseName}" contains tables this project does not own (${foreign.join(", ")}). Refusing to reuse it. Rename or delete that database in Cloudflare, or delete .setup/state.json and choose a different setup.`,
    );
  }
  if (tables.includes("d1_migrations")) {
    const bundled = new Set(await bundledMigrations(ctx));
    const applied = (await d1Query(ctx, "SELECT name FROM d1_migrations")).map((r) => r.name);
    const unknown = applied.filter((name) => !bundled.has(name));
    if (unknown.length > 0) {
      throw new SetupError(
        `Database "${ctx.state.databaseName}" has migrations this checkout does not know (${unknown.join(", ")}). Update the checkout instead of running setup against a newer database.`,
      );
    }
  }
  return tables;
}

/**
 * Locate the database by exact name in the selected account, create
 * it if missing (reconciled through list — `d1 create` has no --json
 * in 3.99.0, and a timed-out create may still have succeeded), write
 * the generated config, check the schema, and apply migrations.
 */
export async function ensureDatabase(ctx) {
  const name = ctx.state.databaseName ?? DATABASE_NAME;
  ctx.state.databaseName = name;
  let database = (await listDatabases(ctx)).find((db) => db.name === name);
  if (database && ctx.state.databaseId && database.id !== ctx.state.databaseId) {
    throw new SetupError(
      `Database "${name}" now has ID ${database.id}, but setup previously ` +
        `used ${ctx.state.databaseId}. Refusing to guess which holds your data.`,
    );
  }
  if (!database) {
    ctx.ui.log(`Creating D1 database "${name}"…`);
    const created = await wrangler(ctx, ["d1", "create", name]);
    database = (await listDatabases(ctx)).find((db) => db.name === name);
    if (!database) expectOk(ctx, created, "wrangler d1 create");
    if (!database) throw new SetupError(`D1 database "${name}" did not appear after creation.`);
  } else if (!ctx.state.databaseId) {
    const ok = await ctx.ui.confirm(
      `D1 database "${name}" (${database.id}) already exists in this account. Reuse it? Setup never drops or resets data.`,
    );
    if (!ok) throw new SetupError("Existing database not reused. Nothing was changed.");
  }
  ctx.state.databaseId = database.id;
  await ctx.save();
  await writeConfig(ctx);
  await checkSchema(ctx);

  ctx.ui.log("Applying D1 migrations (remote)…");
  expectOk(
    ctx,
    await wrangler(ctx, ["d1", "migrations", "apply", name, "--remote"], { config: true }),
    "wrangler d1 migrations apply",
  );
  const applied = new Set(
    (await d1Query(ctx, "SELECT name FROM d1_migrations")).map((r) => r.name),
  );
  const missing = (await bundledMigrations(ctx)).filter((migration) => !applied.has(migration));
  if (missing.length > 0) {
    throw new SetupError(`Migrations still unapplied after apply: ${missing.join(", ")}`);
  }
  ctx.state.phase = "database";
  await ctx.save();
}
