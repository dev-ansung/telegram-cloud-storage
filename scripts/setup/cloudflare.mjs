// Wrangler invocation and Cloudflare identity.
//
// Pinned Wrangler 3.99.0, flags verified against its own --help:
// `whoami` has NO --json (only --account) and exits 0 even when
// unauthenticated, so the account table is parsed and the
// "not authenticated" line is checked explicitly. `d1 list --json`,
// `d1 execute --json`, `secret list --format json`, and
// `deployments list --json` do exist; `d1 create` has no --json, so
// creation is reconciled through `d1 list --json` instead of parsing
// prose. Wrangler runs through Node (node_modules/wrangler/bin/
// wrangler.js) so no shell or .bin shim is involved on any platform.

import { join } from "node:path";
import { SetupError, outputTail } from "./redact.mjs";

export function stripAnsi(text) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes
  return String(text).replace(/\u001b\[[0-9;]*m/g, "");
}

/**
 * Run Wrangler. `config: true` appends the generated config; the
 * selected account is pinned via CLOUDFLARE_ACCOUNT_ID for commands
 * that run before a config exists (it is an ID, not a secret).
 */
export async function wrangler(ctx, args, options = {}) {
  const full = [...args];
  if (options.config) full.push("--config", ctx.configPath);
  return ctx.run(ctx.execPath, [join(ctx.root, "node_modules/wrangler/bin/wrangler.js"), ...full], {
    cwd: ctx.root,
    input: options.input,
    inherit: options.inherit,
    env: ctx.state.accountId ? { CLOUDFLARE_ACCOUNT_ID: ctx.state.accountId } : {},
  });
}

/** Throw a redacted, useful error unless the child succeeded. */
export function expectOk(ctx, result, what) {
  if (result.code === 0) return result;
  const tail = outputTail(`${result.stdout}\n${result.stderr}`, ctx.secrets);
  throw new SetupError(`${what} failed (exit ${result.code}).\n${tail}`);
}

/** Parse JSON from Wrangler stdout, tolerating banner/log lines around it. */
export function parseJsonOutput(ctx, text, what) {
  const clean = stripAnsi(text);
  const start = Math.min(
    ...["[", "{"].map((c) =>
      clean.indexOf(c) === -1 ? Number.POSITIVE_INFINITY : clean.indexOf(c),
    ),
  );
  if (start === Number.POSITIVE_INFINITY) {
    throw new SetupError(`${what} returned no JSON.\n${outputTail(clean, ctx.secrets)}`);
  }
  const close = clean[start] === "[" ? "]" : "}";
  const end = clean.lastIndexOf(close);
  try {
    return JSON.parse(clean.slice(start, end + 1));
  } catch {
    throw new SetupError(`${what} returned unparseable JSON.\n${outputTail(clean, ctx.secrets)}`);
  }
}

/**
 * Accounts from `wrangler whoami`'s table (3.99.0 has no --json).
 * An account ID is 32 hex chars; the name is the other table cell.
 */
export function parseWhoami(text) {
  const clean = stripAnsi(text);
  if (/not authenticated/i.test(clean)) return null;
  const accounts = [];
  for (const line of clean.split("\n")) {
    const match = line.match(/\b([0-9a-f]{32})\b/i);
    if (!match) continue;
    const cells = line
      .split(/[│|]/)
      .map((cell) => cell.trim())
      .filter(Boolean);
    const name = cells.find((cell) => !cell.includes(match[1])) ?? match[1];
    if (!accounts.some((a) => a.id === match[1])) accounts.push({ id: match[1], name });
  }
  return accounts;
}

async function whoami(ctx) {
  const result = await wrangler(ctx, ["whoami"]);
  return parseWhoami(`${result.stdout}\n${result.stderr}`);
}

/**
 * Ensure a login, then pin exactly one account. A remembered account
 * that this login cannot see is an error — never a silent switch.
 */
export async function selectAccount(ctx) {
  let accounts = await whoami(ctx);
  if (!accounts || accounts.length === 0) {
    ctx.ui.log("Not logged in to Cloudflare. Opening `wrangler login`…");
    expectOk(ctx, await wrangler(ctx, ["login"], { inherit: true }), "wrangler login");
    accounts = await whoami(ctx);
  }
  if (!accounts || accounts.length === 0) {
    throw new SetupError(
      "Wrangler still reports no Cloudflare account. Run " +
        "`./node_modules/.bin/wrangler whoami` to see why, then rerun setup.",
    );
  }
  if (ctx.state.accountId) {
    const remembered = accounts.find((a) => a.id === ctx.state.accountId);
    if (!remembered) {
      throw new SetupError(
        `Setup previously used account ${ctx.state.accountId}, which this Wrangler login cannot see. Log in to that account, or delete .setup/state.json to start over in a different account.`,
      );
    }
    return remembered;
  }
  const account =
    accounts.length === 1
      ? accounts[0]
      : await ctx.ui.choose("Which Cloudflare account?", accounts, (a) => `${a.name} (${a.id})`);
  ctx.state.accountId = account.id;
  await ctx.save();
  return account;
}
