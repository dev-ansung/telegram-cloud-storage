// The published quickstart, executed (TECHNICAL.md §11.4): the bash
// block is extracted from the rendered /llms.txt and run verbatim —
// real bash, curl, and jq over a local HTTP server wrapping the real
// router, mock Telegram, and fake D1. Only BASE/TOKEN/FILE come from
// the environment, which is the override the script itself documents.
// api-docs-flow.test.ts re-implements the flow and can stay green while
// the printed script rots; this one cannot. It runs the script twice
// (a constant Idempotency-Key would replay the finished first upload
// and fail), replays a spent key, and runs it with a bad token.

import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { type IncomingMessage, type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApiToken } from "../src/auth/api-tokens";
import { handleRequest } from "../src/http/router";
import { makeDocsHarness } from "./docs-helpers";
import { makeTestChannel } from "./test-context";

/** Tools the script needs that this machine lacks. */
function missingTools(): string[] {
  const missing: string[] = [];
  for (const tool of ["bash", "curl", "jq", "dd", "cmp", "od", "head"]) {
    if (spawnSync("bash", ["-c", `command -v ${tool}`]).status !== 0) missing.push(tool);
  }
  if (!missing.includes("curl")) {
    const help = spawnSync("curl", ["--help", "all"], { encoding: "utf8" }).stdout ?? "";
    if (!help.includes("--fail-with-body")) missing.push("curl >= 7.76 (--fail-with-body)");
  }
  return missing;
}

const MISSING = missingTools();
// A dev machine without jq may skip; CI may not — there the test runs
// and its first assertion names what is missing. ci.yml also installs
// curl/jq if the runner image ever drops them, so this stays a guard,
// not the mechanism.
const SKIP = MISSING.length > 0 && !process.env.CI;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** Async on purpose: the server lives in this process, so a blocking
 *  spawn would deadlock against its own event loop. */
function runScript(dir: string, env: NodeJS.ProcessEnv): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [join(dir, "quickstart.sh")], { cwd: dir, env });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/** Node request in, fetch Request out — the whole adapter. Signed
 *  URLs come back on this origin because the router builds them from
 *  the request, which is what makes a local port work at all. */
async function toFetchRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const method = req.method ?? "GET";
  return new Request(`http://${req.headers.host}${req.url}`, {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : new Uint8Array(Buffer.concat(chunks)),
  });
}

interface Fixture {
  base: string;
  token: string;
  dir: string;
  data: Buffer;
  close: () => Promise<void>;
}

/** Real router on 127.0.0.1, one channel, a scoped token, a temp dir
 *  holding the extracted script and a 40-byte binary file (three
 *  16-byte chunks, distinct, last one short — NULs included, so text
 *  mangling anywhere fails the script's own cmp). */
async function setup(): Promise<Fixture> {
  const h = await makeDocsHarness();
  await makeTestChannel(h.test.ctx);
  const { plaintext: token } = await createApiToken(
    h.test.db,
    "quickstart",
    ["uploads:create", "uploads:read", "uploads:complete", "files:download"],
    null,
    new Date().toISOString(),
  );

  const server: Server = createServer(async (req, res) => {
    try {
      const waits: Promise<unknown>[] = [];
      const response = await handleRequest(await toFetchRequest(req), h.env, {
        telegramFactory: (t, _max, opts) =>
          h.test.mock.clientFor(t, opts?.observer, opts?.channelId ?? null),
        waitUntil: (p) => waits.push(p),
      });
      const body = Buffer.from(await response.arrayBuffer());
      await Promise.all(waits);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(body);
    } catch (error) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // The actual published text, not the source constant: if llms.txt
  // stops carrying the script, or mangles it, this fails here.
  const llms = await (await fetch(`${base}/llms.txt`)).text();
  const block = /## Curl: upload, resume, complete, download\n\n```bash\n([\s\S]*?)\n```/.exec(
    llms,
  );
  expect(block, "curl quickstart block in /llms.txt").toBeTruthy();
  const script = block?.[1] as string;
  expect(script).not.toContain("vacation-1");
  expect(script).toContain("--fail-with-body");

  const dir = await mkdtemp(join(tmpdir(), "tcs-quickstart-"));
  const data = Buffer.from(Array.from({ length: 40 }, (_, i) => (i * 37) % 256));
  await writeFile(join(dir, "quickstart.sh"), script);
  await writeFile(join(dir, "vacation.mp4"), data);
  return {
    base,
    token,
    dir,
    data,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Inherited BASE/TOKEN/FILE/IDEMPOTENCY_KEY must never leak in. */
function scriptEnv(f: Fixture, overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["BASE", "TOKEN", "FILE", "IDEMPOTENCY_KEY"]) delete env[key];
  return { ...env, BASE: f.base, TOKEN: f.token, FILE: "./vacation.mp4", ...overrides };
}

const keyOf = (run: Run) => /Idempotency-Key: (\S+)/.exec(run.stdout)?.[1];

describe("the published curl quickstart, executed (§11.4)", () => {
  it.skipIf(SKIP)(
    "uploads and verifies twice, then refuses a spent key",
    async () => {
      expect(MISSING, "quickstart tools").toEqual([]);
      const f = await setup();
      try {
        const first = await runScript(f.dir, scriptEnv(f));
        expect(first.code, first.stderr || first.stdout).toBe(0);
        expect(await readFile(join(f.dir, "vacation.copy.mp4"))).toEqual(f.data);
        // 40 bytes against bytes=0-1048575: the end is clamped, not
        // 416, so the range example is safe on small files too.
        expect(await readFile(join(f.dir, "first-megabyte.bin"))).toEqual(f.data);

        // Same script, same file, again. A fresh key per logical
        // upload is the only reason this is a new upload and not a
        // replay of the finished one with upload_url: null.
        const second = await runScript(f.dir, scriptEnv(f));
        expect(second.code, second.stderr || second.stdout).toBe(0);
        expect(keyOf(first)).toBeTruthy();
        expect(keyOf(second)).not.toBe(keyOf(first));
        expect(await readFile(join(f.dir, "vacation.copy.mp4"))).toEqual(f.data);

        // The spent key, reused on purpose: fail loud at the null
        // upload_url instead of curling the string "null".
        const replay = await runScript(
          f.dir,
          scriptEnv(f, { IDEMPOTENCY_KEY: keyOf(first) as string }),
        );
        expect(replay.code).not.toBe(0);
        expect(replay.stderr).toContain("missing upload_url");
      } finally {
        await f.close();
      }
    },
    60_000,
  );

  it.skipIf(SKIP)(
    "stops at an HTTP error and leaves no download",
    async () => {
      expect(MISSING, "quickstart tools").toEqual([]);
      const f = await setup();
      try {
        const run = await runScript(f.dir, scriptEnv(f, { TOKEN: "tcs_not_a_real_token" }));
        expect(run.code).not.toBe(0);
        expect(run.stderr).toMatch(/curl: \(22\)/);
        await expect(readFile(join(f.dir, "vacation.copy.mp4"))).rejects.toThrow();
        await expect(readFile(join(f.dir, "vacation.copy.mp4.part"))).rejects.toThrow();
      } finally {
        await f.close();
      }
    },
    60_000,
  );
});
