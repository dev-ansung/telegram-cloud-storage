#!/usr/bin/env node
// Interactive setup wizard: `npm run setup`.
//
// One bot, one private channel, workers.dev, D1 migrations, secrets,
// bootstrap admin, registration, and a verified test transfer —
// resumable at every step. Node built-ins only; the pinned local
// Wrangler does all Cloudflare work. Implementation lives in
// scripts/setup/*.mjs with injected dependencies (command runner,
// fetch, prompts, paths, clock) so tests mock the CLI and the APIs.
// This file only wires the real dependencies and the process contract:
// preflight, lock, Ctrl-C, exit codes, redacted errors.

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runSetup } from "./setup/flow.mjs";
import { InterruptedError, createUi } from "./setup/prompt.mjs";
import { SetupError, redact } from "./setup/redact.mjs";
import { runCommand } from "./setup/run.mjs";
import { acquireLock, loadState, saveState } from "./setup/state.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const setupDir = join(root, ".setup");
const ui = createUi();
const secrets = new Set();

function preflight() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 24) {
    throw new SetupError(`Setup needs Node.js 24 or newer (you have ${process.version}).`);
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new SetupError(
      "Setup is interactive (masked token entry, confirmations) and needs " +
        "a real terminal. There is no non-interactive mode yet.",
    );
  }
  if (!existsSync(join(root, "node_modules/wrangler/bin/wrangler.js"))) {
    throw new SetupError("Dependencies are not installed. Run `npm ci` first.");
  }
  if (!existsSync(join(root, "migrations")) || !existsSync(join(root, "src/index.ts"))) {
    throw new SetupError("Run setup from a full checkout of this repository.");
  }
}

async function main() {
  preflight();
  let release = await acquireLock(setupDir);
  if (!release) {
    ui.log("Another setup run holds .setup/lock (or one crashed and left it).");
    if (!(await ui.confirm("No other setup is running — break the lock?"))) {
      throw new SetupError("Stopped. Rerun when the other setup finishes.");
    }
    release = await acquireLock(setupDir, { force: true });
  }
  const state = await loadState(setupDir);
  const ctx = {
    root,
    setupDir,
    configPath: join(setupDir, "wrangler.json"),
    execPath: process.execPath,
    state,
    secrets,
    ui,
    run: runCommand,
    fetch: (...args) => fetch(...args),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    now: () => Date.now(),
    random: (bytes) => randomBytes(bytes),
    save: () => saveState(setupDir, state),
  };
  // Ctrl-C outside raw-mode prompts: children get SIGINT from the
  // runner, echo was never disabled here, checkpoints are already on
  // disk (non-secret only), and the lock must not outlive us.
  const onSigint = async () => {
    await release?.().catch(() => {});
    ui.log("\nInterrupted. Rerun `npm run setup` to resume.");
    process.exit(130);
  };
  process.once("SIGINT", onSigint);
  try {
    await runSetup(ctx);
  } finally {
    process.removeListener("SIGINT", onSigint);
    await release?.();
  }
}

main().catch((error) => {
  if (error instanceof InterruptedError) {
    ui.log(error.message);
    process.exit(130);
  }
  ui.log(`\n${redact(error instanceof Error ? error.message : String(error), secrets)}`);
  if (!(error instanceof SetupError)) {
    ui.log("Unexpected error. Rerun `npm run setup` to resume; remote state is reconciled.");
  }
  process.exit(1);
});
