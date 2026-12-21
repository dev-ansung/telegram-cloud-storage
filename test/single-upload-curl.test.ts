// The published single-request curl, executed (§8.8, §11.4): the
// bash block is extracted from the rendered /llms.txt and run
// verbatim with real bash/curl against the real router over mocks,
// like the multipart quickstart. Only BASE/TOKEN come from the
// environment, which is the override the snippet itself documents.
// The fixture chunk size is 16 bytes, so the subtitle is too.

import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { type IncomingMessage, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/http/router";
import { expectBytes, setupSingle } from "./single-upload-helpers";
import { utf8 } from "./test-context";

const MISSING = ["bash", "curl", "od"].filter(
  (tool) => spawnSync("bash", ["-c", `command -v ${tool}`]).status !== 0,
);
// A dev machine without curl may skip; CI may not (quickstart rule).
const SKIP = MISSING.length > 0 && !process.env.CI;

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

function run(
  dir: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [join(dir, "single.sh")], { cwd: dir, env });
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

describe("the published single-request curl, executed (§8.8)", () => {
  it.skipIf(SKIP)(
    "uploads in one request, and the same key replays the same file",
    async () => {
      expect(MISSING, "curl tools").toEqual([]);
      const s = await setupSingle();
      const requests: string[] = [];
      const server = createServer(async (req, res) => {
        requests.push(`${req.method} ${(req.url ?? "").split("?")[0]}`);
        const response = await handleRequest(await toFetchRequest(req), s.h.env, {
          telegramFactory: s.h.factory,
        });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const dir = await mkdtemp(join(tmpdir(), "tcs-single-"));
      try {
        const llms = await (await fetch(`${base}/llms.txt`)).text();
        const block = /## Small files: one request[\s\S]*?```bash\n([\s\S]*?)\n```/.exec(llms);
        expect(block, "single-request block in /llms.txt").toBeTruthy();
        await writeFile(join(dir, "single.sh"), block?.[1] as string);
        const bytes = utf8("1\n00:00 --> x\n");
        await writeFile(join(dir, "subtitle.zh.srt"), bytes);
        const env = { ...process.env, BASE: base, TOKEN: s.alice.token, UPLOAD_KEY: undefined };

        requests.length = 0;
        const first = await run(dir, env);
        expect(first.code, first.stderr || first.stdout).toBe(0);
        // The client-request trace: exactly one upload request.
        expect(requests).toEqual(["POST /api/files"]);
        const key = /Idempotency-Key: (\S+)/.exec(first.stdout)?.[1];
        const file = JSON.parse(first.stdout.slice(first.stdout.indexOf("{"))) as Record<
          string,
          unknown
        >;
        expect(file).toMatchObject({
          filename: "subtitle.zh.srt",
          mime_type: "application/x-subrip",
          chunk_count: 1,
          status: "active",
        });
        expect(s.h.testEnv.mock.messageCount()).toBe(1);

        // Same key again (the lost response): same file, no new write.
        const replay = await run(dir, { ...env, UPLOAD_KEY: key as string });
        expect(replay.code, replay.stderr || replay.stdout).toBe(0);
        const again = JSON.parse(replay.stdout.slice(replay.stdout.indexOf("{"))) as Record<
          string,
          unknown
        >;
        expect(again.file_id).toBe(file.file_id);
        expect(s.h.testEnv.mock.messageCount()).toBe(1);
        await expectBytes(s, `/api/files/${file.file_id}/content`, s.alice.token, bytes);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
