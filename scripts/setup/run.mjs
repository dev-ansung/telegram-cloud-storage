// Child-process runner: argument arrays only, never a shell.
//
// Secrets reach a child only through `input` (stdin) — never argv or
// env, both of which are visible to other processes. Output is
// captured by default so callers can parse it and redact it before
// printing; `inherit` is for genuinely interactive children
// (`wrangler login`, npm installs) whose output carries no secrets.
//
// Captured (non-TTY) Wrangler runs are deliberate: Wrangler 3.99.0
// treats a piped stdout as non-interactive and uses each prompt's
// fallback — "yes" for `d1 migrations apply`, "no" for registering a
// workers.dev subdomain, which then errors with the dashboard link
// the wizard shows the user. Verified against the pinned bundle.

import { spawn } from "node:child_process";

/**
 * Run `command args...`. Options: cwd, env (merged over process.env),
 * input (string written to stdin), inherit (share the terminal).
 * Resolves { code, stdout, stderr }; only spawn failures reject.
 */
export function runCommand(command, args, options = {}) {
  const { cwd, env, input, inherit = false } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", ...env },
      shell: false,
      stdio: inherit ? "inherit" : ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    if (!inherit) {
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.stdin.end(input ?? "");
    }
    // Ctrl-C: the terminal already signals the whole foreground group;
    // make sure a captured child cannot outlive the wizard either.
    const onSigint = () => child.kill("SIGINT");
    process.once("SIGINT", onSigint);
    child.once("error", (error) => {
      process.removeListener("SIGINT", onSigint);
      reject(error);
    });
    child.once("close", (code) => {
      process.removeListener("SIGINT", onSigint);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}
