// Optional Telegram filename/MIME preservation (issue #16 B, §8.9):
// opaque by default; on, only a newly sent single-part document from
// an authenticated session carries its logical name and type. Guest,
// system, and multi-part sends stay opaque, and dedup sends nothing.
// Config parsing and the real client's form: preserve-filenames-wire.

import { describe, expect, it } from "vitest";
import { archiveTelemetryDay } from "../src/telemetry/archive-service";
import { guestCall, mintLink, redeem } from "./guest-helpers";
import { type OwnershipSetup, putParts, setupOwnership } from "./ownership-helpers";
import { postFile } from "./single-upload-helpers";
import { makeTestChannel, makeTestEnv, utf8 } from "./test-context";

const OPAQUE = /^chunk_[0-9a-f-]{36}\.bin$/;
const BINARY = "application/octet-stream";
type Send = OwnershipSetup["h"]["testEnv"]["mock"]["sendCalls"][number];

function preserve(s: OwnershipSetup, on = true): void {
  s.h.env.TELEGRAM_PRESERVE_FILENAMES = on ? "true" : "false";
}

function expectOpaque(send: Send, bytes?: Uint8Array): void {
  expect(send.filename).toMatch(OPAQUE);
  expect(send.mime_type).toBe(BINARY);
  if (bytes) expect(send.bytes).toEqual(bytes);
}

/** Multipart flow with a MIME type: create, signed part PUTs, complete. */
async function multipart(
  s: OwnershipSetup,
  token: string,
  filename: string,
  mime: string,
  data: Uint8Array,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const created = await s.h.call("POST", "/api/uploads", {
    token,
    body: { filename, mime_type: mime, size: data.length, ...extra },
  });
  expect(created.status).toBe(201);
  const uploadId = created.json.upload_id as string;
  await putParts(s.h, created.json.upload_url as string, uploadId, data);
  const done = await s.h.call("POST", `/api/uploads/${uploadId}/complete`, { token, body: {} });
  expect(done.status).toBe(200);
  return done.json;
}

async function expectDownload(
  s: OwnershipSetup,
  token: string,
  fileId: string,
  filename: string,
  mime: string,
  text: string,
): Promise<void> {
  const res = await s.h.call("GET", `/api/files/${fileId}/content`, { token });
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe(mime);
  expect(res.headers.get("Content-Disposition")).toContain(`filename="${filename}"`);
  expect(res.text).toBe(text);
}

describe("filename preservation at the send boundary (§8.9)", () => {
  it("off (the default): both upload paths send opaque binary documents", async () => {
    const s = await setupOwnership(); // harness env never sets the flag
    const single = utf8("pdf bytes one");
    const res = await postFile(s, s.alice.token, "tax-2026.pdf", single, {
      mime: "application/pdf",
    });
    expect(res.status).toBe(201);
    const multi = utf8("notes bytes");
    await multipart(s, s.alice.token, "notes.txt", "text/plain", multi);
    const sends = s.h.testEnv.mock.sendCalls;
    expect(sends).toHaveLength(2);
    expectOpaque(sends[0] as Send, single);
    expectOpaque(sends[1] as Send, multi);
    expect(sends[0]?.filename).not.toBe(sends[1]?.filename);
  });

  it("on: single-request sends the sanitized name and validated MIME, root included", async () => {
    const s = await setupOwnership();
    preserve(s);
    const subtitle = utf8("subtitle bytes");
    const res = await postFile(s, s.alice.token, "字幕.zh.srt", subtitle, {
      mime: "application/x-subrip",
    });
    expect(res.status).toBe(201);
    const png = new Uint8Array([137, 80, 78, 71, 0, 255, 13, 10]);
    const root = await postFile(s, s.h.admin, "photo.png", png, { mime: "image/png" });
    expect(root.status).toBe(201);
    expect(s.h.testEnv.mock.sendCalls).toEqual([
      expect.objectContaining({
        filename: "字幕.zh.srt",
        mime_type: "application/x-subrip",
        bytes: subtitle,
      }),
      expect.objectContaining({ filename: "photo.png", mime_type: "image/png", bytes: png }),
    ]);
  });

  it("on: a multipart single-part file is preserved; multi-part stays opaque", async () => {
    const s = await setupOwnership();
    preserve(s);
    const small = utf8("report bytes");
    await multipart(s, s.alice.token, "report.pdf", "application/pdf", small);
    const big = utf8(`${"a".repeat(16)}${"b".repeat(16)}${"c".repeat(8)}`);
    await multipart(s, s.alice.token, "movie.mp4", "video/mp4", big);
    const sends = s.h.testEnv.mock.sendCalls;
    expect(sends).toHaveLength(4);
    expect(sends[0]).toMatchObject({ filename: "report.pdf", mime_type: "application/pdf" });
    expect(sends[0]?.bytes).toEqual(small);
    for (const [i, send] of sends.slice(1).entries()) {
      expectOpaque(send, big.slice(i * 16, i * 16 + 16));
    }
    // No part grouping leaks either: three unrelated random names.
    expect(new Set(sends.slice(1).map((c) => c.filename)).size).toBe(3);
  });

  it("on: a guest submission stays opaque, even single-part", async () => {
    const s = await setupOwnership();
    preserve(s);
    const { invitation } = await mintLink(s.h, s.alice.token);
    const data = utf8("guest bytes");
    const session = await redeem(s.h, invitation, {
      filename: "guest-secret.txt",
      size: data.length,
    });
    expect(session.status).toBe(201);
    const uploadId = session.json.upload_id as string;
    await putParts(s.h, session.json.upload_url as string, uploadId, data);
    const done = await guestCall(
      s.h,
      "POST",
      `/api/guest/uploads/${uploadId}/complete`,
      session.json.guest_capability as string,
    );
    expect(done.status).toBe(200);
    expect(s.h.testEnv.mock.sendCalls).toHaveLength(1);
    expectOpaque(s.h.testEnv.mock.sendCalls[0] as Send, data);
  });

  it("on: an internal telemetry archive stays opaque, even single-part", async () => {
    const env = await makeTestEnv(8192); // one part, so size is not the reason
    env.ctx.config.telegramPreserveFilenames = true;
    await makeTestChannel(env.ctx);
    await env.db
      .prepare(
        `INSERT INTO telemetry_events
          (id, created_at, day, request_id, seq, category, name, outcome,
           duration_ms, status_code, error_code, actor_token_id, channel_id,
           resource_id, bytes, detail_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        "evt_1",
        "2026-12-10T01:00:00.000Z",
        "2026-12-10",
        "req-1",
        1,
        "http",
        "GET /api/stats",
        "ok",
        3,
        200,
        null,
        null,
        null,
        null,
        42,
        "{}",
      )
      .run();
    const manifest = await archiveTelemetryDay(env.ctx, "2026-12-10");
    expect(manifest.status).toBe("complete");
    expect(env.mock.sendCalls).toHaveLength(1);
    const send = env.mock.sendCalls[0] as Send;
    expectOpaque(send);
    expect(send.filename).not.toContain("telemetry");
    expect(send.bytes.length).toBe(manifest.ciphertext_bytes);
  });

  it("on: paths, controls, excessive length, and an empty result are made safe", async () => {
    const s = await setupOwnership();
    preserve(s);
    await multipart(s, s.alice.token, "..\\..\\secret\r\nname.txt", "text/plain", utf8("unsafe 1"));
    await multipart(s, s.alice.token, `${"a".repeat(300)}.txt`, "text/plain", utf8("unsafe 2"));
    await multipart(s, s.alice.token, "...", "text/plain", utf8("unsafe 3"));
    expect(s.h.testEnv.mock.sendCalls.map((c) => c.filename)).toEqual([
      "secret__name.txt", // traversal dropped, CR/LF replaced
      "a".repeat(255), // the existing 255-character cap
      "file", // nothing survives sanitization: the safe fallback
    ]);
  });

  it("first physical upload wins: one send, independent logical metadata", async () => {
    const s = await setupOwnership();
    preserve(s);
    const data = utf8("shared bytes");
    const first = await postFile(s, s.alice.token, "first.srt", data, {
      mime: "application/x-subrip",
    });
    expect(first.status).toBe(201);
    const second = await multipart(s, s.bob.token, "second.txt", "text/plain", data);
    expect(second.file_id).not.toBe(first.json.file_id);
    // No rename, copy, or re-upload: the one document keeps the first identity.
    expect(s.h.testEnv.mock.sendCalls).toHaveLength(1);
    expect(s.h.testEnv.mock.sendCalls[0]).toMatchObject({
      filename: "first.srt",
      mime_type: "application/x-subrip",
    });
    await expectDownload(
      s,
      s.alice.token,
      first.json.file_id as string,
      "first.srt",
      "application/x-subrip",
      "shared bytes",
    );
    await expectDownload(
      s,
      s.bob.token,
      second.file_id as string,
      "second.txt",
      "text/plain",
      "shared bytes",
    );
    const deleted = await s.h.call("DELETE", `/api/files/${first.json.file_id}`, {
      token: s.alice.token,
    });
    expect(deleted.status).toBe(202);
    await expectDownload(
      s,
      s.bob.token,
      second.file_id as string,
      "second.txt",
      "text/plain",
      "shared bytes",
    );
    expect(s.h.testEnv.mock.sendCalls).toHaveLength(1);
    expect(s.h.testEnv.mock.messageCount()).toBe(1);
  });

  it("on: a pinned upload sends its own copy under its own name", async () => {
    const s = await setupOwnership();
    preserve(s);
    const data = utf8("pinned bytes");
    await multipart(s, s.alice.token, "first.txt", "text/plain", data);
    // Pinned placement bypasses dedup (§8.3), so this is a new physical
    // send and carries this file's identity, not the first file's.
    await multipart(s, s.alice.token, "pinned.md", "text/markdown", data, {
      channel: "bot-one",
    });
    expect(s.h.testEnv.mock.sendCalls.map((c) => [c.filename, c.mime_type])).toEqual([
      ["first.txt", "text/plain"],
      ["pinned.md", "text/markdown"],
    ]);
  });

  it("a setting change applies to future physical uploads only", async () => {
    const s = await setupOwnership();
    const old = utf8("old bytes");
    expect((await postFile(s, s.alice.token, "old.txt", old, { mime: "text/plain" })).status).toBe(
      201,
    );
    preserve(s);
    // Same bytes under a new name: a dedup hit, so the opaque document stays.
    expect(
      (await postFile(s, s.alice.token, "renamed.txt", old, { mime: "text/plain" })).status,
    ).toBe(201);
    expect(s.h.testEnv.mock.sendCalls).toHaveLength(1);
    expectOpaque(s.h.testEnv.mock.sendCalls[0] as Send, old);
    const fresh = utf8("fresh bytes");
    await postFile(s, s.alice.token, "fresh.txt", fresh, { mime: "text/plain" });
    preserve(s, false);
    const later = utf8("later bytes");
    await postFile(s, s.alice.token, "later.txt", later, { mime: "text/plain" });
    const sends = s.h.testEnv.mock.sendCalls;
    expect(sends).toHaveLength(3);
    expect(sends[1]).toMatchObject({ filename: "fresh.txt", mime_type: "text/plain" });
    expectOpaque(sends[2] as Send, later);
  });
});
