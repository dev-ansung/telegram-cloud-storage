// Worker existence, web build, deploy, secrets, health.
//
// The deployed URL is captured from Wrangler's output, never guessed
// from the Worker name. Secrets go to `wrangler secret put` on stdin
// (a piped stdin is what makes 3.99.0 read the value instead of
// prompting), never argv or env. An existing Worker is reused or
// redeployed only with explicit confirmation.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { expectOk, parseJsonOutput, stripAnsi, wrangler } from "./cloudflare.mjs";
import { SetupError, outputTail, redact } from "./redact.mjs";

/** True when a Worker with this name already has deployments. */
export async function workerExists(ctx) {
  const result = await wrangler(ctx, [
    "deployments",
    "list",
    "--name",
    ctx.state.workerName,
    "--json",
  ]);
  if (result.code !== 0) return false;
  try {
    const rows = parseJsonOutput(ctx, result.stdout, "wrangler deployments list");
    return Array.isArray(rows) ? rows.length > 0 : true;
  } catch {
    return true; // It answered; assume something is there and ask the user.
  }
}

/** Secret names on the Worker ([] when it does not exist). Values never. */
export async function listSecretNames(ctx) {
  const result = await wrangler(ctx, ["secret", "list", "--format", "json"], { config: true });
  if (result.code !== 0) return [];
  const rows = parseJsonOutput(ctx, result.stdout, "wrangler secret list");
  return (Array.isArray(rows) ? rows : []).map((row) => row.name).filter(Boolean);
}

/** The actual https workers.dev URL in deploy output, or null. */
export function captureWorkersDevUrl(text, workerName) {
  const urls = stripAnsi(text).match(/https:\/\/[A-Za-z0-9.-]+\.workers\.dev\b/g) ?? [];
  const unique = [...new Set(urls)];
  return (
    unique.find((url) => new URL(url).hostname.startsWith(`${workerName}.`)) ?? unique[0] ?? null
  );
}

async function buildWeb(ctx) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  if (!existsSync(join(ctx.root, "web/node_modules"))) {
    ctx.ui.log("Installing web dependencies (npm --prefix web ci)…");
    expectOk(
      ctx,
      await ctx.run(npm, ["--prefix", "web", "ci"], { cwd: ctx.root, inherit: true }),
      "npm --prefix web ci",
    );
  }
  ctx.ui.log("Building the web UI…");
  expectOk(ctx, await ctx.run(npm, ["run", "build:web"], { cwd: ctx.root }), "npm run build:web");
}

/** Build and deploy; capture and remember the real URL. */
export async function deployWorker(ctx) {
  await buildWeb(ctx);
  ctx.ui.log(`Deploying Worker "${ctx.state.workerName}"…`);
  const result = await wrangler(ctx, ["deploy"], { config: true });
  const output = `${result.stdout}\n${result.stderr}`;
  if (result.code !== 0 && /workers\.dev subdomain/i.test(output)) {
    throw new SetupError(
      `This Cloudflare account has no workers.dev subdomain yet. Enable one in the dashboard (https://dash.cloudflare.com/${ctx.state.accountId}/workers/onboarding), then rerun setup — everything so far is reused.\n${outputTail(output, ctx.secrets, 4)}`,
    );
  }
  expectOk(ctx, result, "wrangler deploy");
  const url = captureWorkersDevUrl(output, ctx.state.workerName);
  if (!url) {
    throw new SetupError(
      `Deploy succeeded but no workers.dev URL appeared in Wrangler's output, and setup will not guess one. Check the Worker in the Cloudflare dashboard, then rerun.\n${outputTail(output, ctx.secrets)}`,
    );
  }
  ctx.state.workerUrl = url;
  ctx.state.phase = "deployed";
  await ctx.save();
  return url;
}

/** Put each missing secret via stdin, then verify the names remotely. */
export async function putSecrets(ctx, toPut) {
  for (const [name, value] of Object.entries(toPut)) {
    ctx.ui.log(`Setting secret ${name}…`);
    expectOk(
      ctx,
      await wrangler(ctx, ["secret", "put", name], { config: true, input: `${value}\n` }),
      `wrangler secret put ${name}`,
    );
  }
  if (Object.keys(toPut).length === 0) return;
  const names = await listSecretNames(ctx);
  const missing = Object.keys(toPut).filter((name) => !names.includes(name));
  if (missing.length > 0) {
    throw new SetupError(`Secrets still missing after put: ${missing.join(", ")}`);
  }
}

/** Poll /healthz (bounded) until 200 { ok: true }. Health ≠ storage works. */
export async function waitForHealth(ctx, { timeoutMs = 60_000 } = {}) {
  const deadline = ctx.now() + timeoutMs;
  let last = "no response";
  while (ctx.now() < deadline) {
    try {
      const response = await ctx.fetch(`${ctx.state.workerUrl}/healthz`, { redirect: "error" });
      const body = await response.json().catch(() => null);
      if (response.status === 200 && body?.ok === true) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = redact(error.message, ctx.secrets);
    }
    await ctx.sleep(2000);
  }
  throw new SetupError(
    `${ctx.state.workerUrl}/healthz did not return { ok: true } within ${Math.round(timeoutMs / 1000)}s (last: ${last}). A 500 here usually means a missing or malformed secret. Rerun setup to resume; it reconciles remote state instead of starting over.`,
  );
}
