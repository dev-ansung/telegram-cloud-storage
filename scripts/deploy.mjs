#!/usr/bin/env node
// `npm run deploy`: deploy with the right Wrangler config.
//
// A wizard install keeps its real config in .setup/wrangler.json;
// the tracked wrangler.jsonc is still the placeholder template, so a
// bare `wrangler deploy` would read placeholders (or fail) instead
// of deploying the instance. If the generated config exists it is
// used automatically; otherwise Wrangler's own lookup applies, which
// is the manual install that edited wrangler.jsonc. An explicit
// --config always wins, and every other argument is forwarded
// (`npm run deploy -- --dry-run`).
//
// Node runs Wrangler's JS entry point directly — no shell, no .cmd
// shim — so this behaves the same on Windows.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * The Wrangler arguments for a deploy: `deploy`, the detected
 * `--config` (if any), then the user's own arguments unchanged.
 */
export function deployArgs({ root, args = [], exists = existsSync }) {
  const explicit = args.some(
    (arg) => arg === "--config" || arg === "-c" || arg.startsWith("--config="),
  );
  const wizardConfig = join(root, ".setup", "wrangler.json");
  if (explicit || !exists(wizardConfig)) return ["deploy", ...args];
  return ["deploy", "--config", wizardConfig, ...args];
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const wrangler = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  if (!existsSync(wrangler)) {
    console.error("Dependencies are not installed. Run `npm ci` first.");
    process.exit(1);
  }
  const args = deployArgs({ root, args: process.argv.slice(2) });
  if (args[1] === "--config" && args[2] === join(root, ".setup", "wrangler.json")) {
    console.log("Using the setup wizard config (.setup/wrangler.json).");
  }
  const child = spawn(process.execPath, [wrangler, ...args], {
    cwd: root,
    shell: false,
    stdio: "inherit",
  });
  child.once("error", (error) => {
    console.error(`Could not start Wrangler: ${error.message}`);
    process.exit(1);
  });
  child.once("close", (code, signal) => {
    // Mirror the child: its exit code, or the same signal.
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
