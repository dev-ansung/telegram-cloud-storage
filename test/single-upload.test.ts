// Single-request upload contract (TECHNICAL.md §8.8, issue #16 A):
// the documented request, scopes, limits, names, and what rejected
// input must never write. Idempotency races live in
// single-upload-idempotency.test.ts; chunks here are 16 bytes.

import { describe, expect, it } from "vitest";
import {
  direct,
  errorCode,
  errorMessage,
  expectBytes,
  postFile,
  setupSingle,
  storageCounts,
} from "./single-upload-helpers";
import { utf8 } from "./test-context";

describe("POST /api/files (§8.8)", () => {
  it("runs the documented request: one request, one chunk, exact bytes both doors", async () => {
    const s = await setupSingle();
    const bytes = utf8("1\n00:00 --> x\n"); // 14 bytes, one chunk
    const res = await postFile(s, s.alice.token, "subtitle.zh.srt", bytes, {
      key: "doc-key-1",
      mime: "application/x-subrip",
    });
    expect(res.status).toBe(201);
    expect(Object.keys(res.json).sort()).toEqual([
      "chunk_count",
      "created_at",
      "file_id",
      "filename",
      "mime_type",
      "size_bytes",
      "status",
    ]);
    expect(res.json).toMatchObject({
      filename: "subtitle.zh.srt",
      mime_type: "application/x-subrip",
      size_bytes: bytes.length,
      chunk_count: 1,
      status: "active",
    });
    expect(s.h.testEnv.mock.messageCount()).toBe(1);
    const id = res.json.file_id as string;
    await expectBytes(s, `/api/files/${id}/content`, s.alice.token, bytes);
    const link = await s.h.call("POST", `/api/files/${id}/download-url`, {
      token: s.alice.token,
      body: {},
    });
    expect(link.status).toBe(200);
    const url = new URL(link.json.download_url as string);
    await expectBytes(s, `${url.pathname}${url.search}`, null, bytes);
    // Cross-owner rules unchanged: Bob gets the same 404 as nothing.
    expect((await s.h.call("GET", `/api/files/${id}`, { token: s.bob.token })).status).toBe(404);
  });

  it("requires both scopes, each independently, and no more", async () => {
    const s = await setupSingle();
    const exact = await s.h.scopedToken(["uploads:create", "uploads:complete"]);
    expect((await postFile(s, exact, "exact.txt", utf8("ok"))).status).toBe(201);
    const before = await storageCounts(s);
    for (const scopes of [["uploads:create"], ["uploads:complete"], ["files:read"]] as const) {
      const token = await s.h.scopedToken([...scopes]);
      const denied = await postFile(s, token, "denied.txt", utf8("no"), { key: "denied" });
      expect(denied.status, scopes.join("+")).toBe(403);
    }
    expect(
      (await s.h.call("POST", "/api/files?filename=x.txt", { rawBody: utf8("no") })).status,
    ).toBe(401);
    expect(await storageCounts(s)).toEqual(before);
  });

  it("accepts 1 byte and the exact limit; rejects zero and over, declared or streamed", async () => {
    const s = await setupSingle();
    expect((await postFile(s, s.alice.token, "one.bin", new Uint8Array([7]))).status).toBe(201);
    const exact = new Uint8Array(16).map((_, i) => i);
    const full = await postFile(s, s.alice.token, "full.bin", exact);
    expect(full.status).toBe(201);
    expect(full.json.size_bytes).toBe(16);
    const before = await storageCounts(s);

    const zero = await postFile(s, s.alice.token, "zero.bin", new Uint8Array(0));
    expect(zero.status).toBe(400);
    const over = await postFile(s, s.alice.token, "over.bin", new Uint8Array(17), { key: "over" });
    expect(over.status).toBe(413);
    expect(errorMessage(over.json)).toContain("POST /api/uploads");
    // Declared oversize is refused from the header, before the body.
    const declared = await direct(s, "/api/files?filename=declared.bin", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${s.alice.token}`,
        "Content-Length": "17",
        "Content-Type": "application/octet-stream",
      },
      body: utf8("tiny") as BodyInit,
    });
    expect(declared.status).toBe(413);
    // Streamed, no Content-Length: the bound is on actual bytes, and
    // the reader stops at the cap instead of draining the stream —
    // the bounded-memory check. Each pull offers another full chunk.
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(16).fill(pulls));
      },
    });
    const streamed = await direct(s, "/api/files?filename=stream.bin", {
      method: "POST",
      headers: { Authorization: `Bearer ${s.alice.token}`, "Idempotency-Key": "streamed" },
      body: stream,
      duplex: "half",
    });
    expect(streamed.status).toBe(413);
    expect(errorMessage(streamed.json)).toContain("POST /api/uploads");
    expect(pulls).toBeLessThanOrEqual(3);
    expect(await storageCounts(s)).toEqual(before);
  });

  it("validates filename and MIME as multipart does, decoding exactly once", async () => {
    const s = await setupSingle();
    const before = await storageCounts(s);
    const bad: Array<[string, Record<string, string>]> = [
      ["/api/files", {}],
      ["/api/files?filename=", {}],
      ["/api/files?filename=%20%20", {}],
      [`/api/files?filename=${"a".repeat(1025)}`, {}],
      ["/api/files?filename=x.txt", { "Content-Type": "not-a-type" }],
      ["/api/files?filename=x.txt", { "Idempotency-Key": "k".repeat(257) }],
    ];
    for (const [path, headers] of bad) {
      const res = await s.h.call("POST", path, {
        token: s.alice.token,
        rawBody: utf8("data"),
        headers,
      });
      expect(res.status, path.slice(0, 40)).toBe(400);
      expect(errorCode(res.json)).toBe("invalid_request");
    }
    expect(await storageCounts(s)).toEqual(before);

    const unicode = await postFile(s, s.alice.token, "字幕.zh.srt", utf8("u1"));
    expect(unicode.status).toBe(201);
    expect(unicode.json.filename).toBe("字幕.zh.srt");
    // %2520 decodes once to a literal %20 (sanitized to _20), never a space.
    const escaped = await postFile(s, s.alice.token, "a%2520b.txt", utf8("u2"), { encoded: true });
    expect(escaped.json.filename).toBe("a_20b.txt");
    const spaced = await postFile(s, s.alice.token, "my file.txt", utf8("u3"));
    expect(spaced.json.filename).toBe("my file.txt");
    const traversal = await postFile(s, s.alice.token, "../../etc/passwd.txt", utf8("u4"));
    expect(traversal.json.filename).toBe("passwd.txt");
    const charset = await postFile(s, s.alice.token, "c.txt", utf8("u5"), {
      mime: "TEXT/Plain; charset=utf-8",
    });
    expect(charset.json.mime_type).toBe("text/plain");
    // Omitted Content-Type, hand-built so no helper supplies one.
    const omitted = await direct(s, "/api/files?filename=raw.bin", {
      method: "POST",
      headers: { Authorization: `Bearer ${s.alice.token}` },
      body: utf8("u6") as BodyInit,
    });
    expect(omitted.status).toBe(201);
    expect(omitted.json.mime_type).toBe("application/octet-stream");
  });

  it("without a key, repeats are distinct files; dedup still sends once", async () => {
    const s = await setupSingle();
    const a = await postFile(s, s.alice.token, "same.bin", utf8("identical"));
    const b = await postFile(s, s.alice.token, "same.bin", utf8("identical"));
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.json.file_id).not.toBe(a.json.file_id);
    expect(s.h.testEnv.mock.messageCount()).toBe(1);
  });

  it("root uploads as its own owner, and telemetry keeps no name or key", async () => {
    const s = await setupSingle();
    const res = await postFile(s, s.h.admin, "quiet-name.txt", utf8("root"), { key: "quiet-key" });
    expect(res.status).toBe(201);
    const id = res.json.file_id as string;
    expect((await s.h.call("GET", `/api/files/${id}`, { token: s.alice.token })).status).toBe(404);
    const listed = await s.h.call("GET", "/api/files", { token: s.h.admin });
    expect((listed.json.files as Array<{ file_id: string }>).map((f) => f.file_id)).toContain(id);
    // Telemetry flushes behind the response; wait for this route's row.
    let rows: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 50 && !rows.some((r) => r.name === "POST /api/files"); i++) {
      const all = await s.h.testEnv.db.prepare("SELECT * FROM telemetry_events").all();
      rows = all.results as Array<Record<string, unknown>>;
      if (!rows.some((r) => r.name === "POST /api/files")) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    expect(rows.some((r) => r.name === "POST /api/files")).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("quiet-name");
    expect(JSON.stringify(rows)).not.toContain("quiet-key");
  });
});
