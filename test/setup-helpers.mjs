// Shared mocks for setup-wizard tests: a ctx with scripted prompts,
// a recording command runner, and no real CLI, network, or tokens.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { saveState } from "../scripts/setup/state.mjs";

export const ROOT = resolve(import.meta.dirname, "..");
export const BOT_TOKEN = "123456789:AAEfakefakefakefakefakefakefakefake1";
export const ADMIN_TOKEN = "tcs_fakeadminfakeadminfakeadminfakeadmin";
export const ACCOUNT_ID = "a".repeat(32);
export const WORKER_URL = "https://telegram-cloud-storage.example.workers.dev";

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
export const fail = (stderr = "boom", code = 1) => ({ code, stdout: "", stderr });

/**
 * ctx double. `onWrangler(args, options)` handles Wrangler calls (args
 * without the script path); npm always succeeds. Prompt queues are
 * shifted in order, falling back to each prompt's default.
 */
export function makeCtx(options = {}) {
  const setupDir = options.setupDir ?? mkdtempSync(join(tmpdir(), "tcs-setup-"));
  const logs = [];
  const commands = [];
  const queues = { ask: [], confirm: [], secret: [], ...options.queues };
  let counter = 1;
  const ctx = {
    root: ROOT,
    setupDir,
    configPath: join(setupDir, "wrangler.json"),
    execPath: process.execPath,
    state: { version: 1, ...options.state },
    secrets: new Set(),
    logs,
    commands,
    clock: { t: options.now ?? 1_700_000_000_000 },
    now: () => ctx.clock.t,
    sleep: async (ms) => {
      ctx.clock.t += ms;
    },
    random: (bytes) => Buffer.alloc(bytes, counter++ % 251),
    save: () => saveState(setupDir, ctx.state),
    fetch:
      options.fetch ??
      (async () => {
        throw new Error("unexpected fetch in test");
      }),
    ui: {
      log: (text = "") => logs.push(String(text)),
      ask: async (question, opts = {}) => {
        if (options.onAsk) return options.onAsk(question, opts);
        if (queues.ask.length) return queues.ask.shift();
        return question.includes("BACKED UP") ? "BACKED UP" : (opts.defaultValue ?? "");
      },
      confirm: async (question, opts = {}) => {
        if (options.onConfirm) return options.onConfirm(question, opts);
        return queues.confirm.length ? queues.confirm.shift() : (opts.defaultValue ?? false);
      },
      secret: async () => queues.secret.shift() ?? "",
      choose: async (_q, items) => items[options.chooseIndex ?? 0],
    },
    run: async (command, args, opts = {}) => {
      commands.push({ command, args, options: opts });
      if (String(args[0]).includes("wrangler.js")) {
        if (!options.onWrangler) throw new Error(`unexpected wrangler ${args.slice(1).join(" ")}`);
        return options.onWrangler(args.slice(1), opts);
      }
      return ok();
    },
  };
  return ctx;
}

/** Telegram fetch double: handler(method, params) returns a Response. */
export function telegramFetch(handler, calls = []) {
  return async (url, init) => {
    const method = String(url).split("/").pop();
    const params = JSON.parse(init.body ?? "{}");
    calls.push({ method, params, url: String(url) });
    return handler(method, params);
  };
}

export const tgOk = (result) => json({ ok: true, result });
export const tgErr = (code, description) =>
  json({ ok: false, error_code: code, description }, code);

/** Every string a test could have leaked: logs + argv + env. */
export function leakedText(ctx) {
  return [
    ...ctx.logs,
    ...ctx.commands.flatMap((c) => [c.command, ...c.args, JSON.stringify(c.options.env ?? {})]),
  ].join("\n");
}
