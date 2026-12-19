// Untrusted file serving (issue #8, P0). The MIME type is chosen by
// whoever uploaded the file and a signed link opens on this origin,
// so every file response carries nosniff + no-referrer, scriptable
// types get a sandbox CSP, and media/PDF deliberately get no CSP at
// all (it breaks Chrome playback and Range streaming).

import { describe, expect, it } from "vitest";
import { downloadResponseHeaders } from "../src/storage/download-service";
import { completeUpload, createUpload } from "../src/storage/upload-service";
import { type McpHarness, makeMcpHarness } from "./mcp-helpers";
import { makeTestChannel, uploadBuffer, utf8 } from "./test-context";

function plan(mimeType: string, range: { start: number; end: number } | null = null) {
  return {
    filename: "thing.bin",
    mimeType,
    fileSize: 100,
    range,
    contentLength: range ? range.end - range.start + 1 : 100,
    etag: '"upl_x"',
    forceDownload: false,
  };
}

const SCRIPTABLE = [
  "text/html",
  "TEXT/HTML",
  "image/svg+xml",
  "application/xhtml+xml",
  "text/xml",
  "application/xml",
  "application/atom+xml",
  "Image/SVG+XML",
];

const PLAIN = [
  "video/mp4",
  "video/webm",
  "audio/mpeg",
  "application/pdf",
  "image/png",
  "image/jpeg",
  "text/plain",
  "text/javascript",
  "application/json",
  "application/octet-stream",
  "application/zip",
];

describe("file response header matrix", () => {
  it("sandboxes every scriptable type, case-insensitively", () => {
    for (const mime of SCRIPTABLE) {
      const headers = downloadResponseHeaders(plan(mime));
      expect(headers["Content-Security-Policy"], mime).toBe("sandbox");
      expect(headers["X-Content-Type-Options"], mime).toBe("nosniff");
      expect(headers["Referrer-Policy"], mime).toBe("no-referrer");
    }
  });

  it("never puts a CSP on media, PDF, or other plain types", () => {
    for (const mime of PLAIN) {
      const headers = downloadResponseHeaders(plan(mime));
      expect(headers["Content-Security-Policy"], mime).toBeUndefined();
      expect(headers["X-Content-Type-Options"], mime).toBe("nosniff");
      expect(headers["Referrer-Policy"], mime).toBe("no-referrer");
    }
  });

  it("keeps the same headers on a range response", () => {
    const html = downloadResponseHeaders(plan("text/html", { start: 10, end: 19 }));
    expect(html["Content-Range"]).toBe("bytes 10-19/100");
    expect(html["Content-Security-Policy"]).toBe("sandbox");
    const mp4 = downloadResponseHeaders(plan("video/mp4", { start: 10, end: 19 }));
    expect(mp4["Content-Range"]).toBe("bytes 10-19/100");
    expect(mp4["Content-Security-Policy"]).toBeUndefined();
    expect(mp4["Accept-Ranges"]).toBe("bytes");
  });
});

async function storeFile(h: McpHarness, filename: string, mime: string, body: string) {
  const data = utf8(body);
  const info = await createUpload(h.testEnv.ctx, {
    filename,
    mime_type: mime,
    size: data.length,
  });
  await uploadBuffer(h.testEnv.ctx, info.upload_id, data, 16);
  await completeUpload(h.testEnv.ctx, info.upload_id);
  return info.upload_id;
}

describe("served headers over HTTP", () => {
  it("sandboxes HTML on signed and content routes, 200/206/HEAD", async () => {
    const h = await makeMcpHarness();
    await makeTestChannel(h.testEnv.ctx);
    const html = await storeFile(h, "page.html", "text/html", "<h1>hi</h1>".repeat(8));
    const minted = await h.call("POST", `/api/files/${html}/download-url`, { token: h.admin });
    expect(minted.status).toBe(200);
    const signed = new URL(minted.json.download_url as string);
    const signedPath = `${signed.pathname}${signed.search}`;

    for (const [method, path, options] of [
      ["GET", signedPath, {}],
      ["HEAD", signedPath, {}],
      ["GET", signedPath, { headers: { Range: "bytes=0-9" } }],
      ["GET", `/api/files/${html}/content`, { token: h.admin }],
      ["HEAD", `/api/files/${html}/content`, { token: h.admin }],
      ["GET", `/api/files/${html}/content`, { token: h.admin, headers: { Range: "bytes=0-9" } }],
    ] as const) {
      const res = await h.call(method, path, options);
      expect(res.status, `${method} ${path}`).toBe("headers" in options ? 206 : 200);
      expect(res.headers.get("Content-Security-Policy")).toBe("sandbox");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    }
  });

  it("serves video and PDF with nosniff and no CSP, ranges intact", async () => {
    const h = await makeMcpHarness();
    await makeTestChannel(h.testEnv.ctx);
    for (const [name, mime] of [
      ["clip.mp4", "video/mp4"],
      ["doc.pdf", "application/pdf"],
    ] as const) {
      const id = await storeFile(h, name, mime, "x".repeat(64));
      const full = await h.call("GET", `/api/files/${id}/content`, { token: h.admin });
      expect(full.status).toBe(200);
      expect(full.headers.get("Content-Security-Policy")).toBeNull();
      expect(full.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(full.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(full.headers.get("Content-Disposition")).toContain("inline");
      const range = await h.call("GET", `/api/files/${id}/content`, {
        token: h.admin,
        headers: { Range: "bytes=16-31" },
      });
      expect(range.status).toBe(206);
      expect(range.headers.get("Content-Range")).toBe("bytes 16-31/64");
      expect(range.headers.get("Content-Security-Policy")).toBeNull();
      expect(range.text).toHaveLength(16);
    }
  });

  it("puts nosniff and no-referrer on pages, health, and errors too", async () => {
    const h = await makeMcpHarness();
    for (const path of ["/healthz", "/", "/dashboard", "/api/stats", "/nope"]) {
      const res = await h.call("GET", path);
      expect(res.headers.get("X-Content-Type-Options"), path).toBe("nosniff");
      expect(res.headers.get("Referrer-Policy"), path).toBe("no-referrer");
    }
  });

  it("stores chunks under opaque names, never the filename", async () => {
    const h = await makeMcpHarness();
    await makeTestChannel(h.testEnv.ctx);
    await storeFile(
      h,
      "tax-return-2026.pdf",
      "application/pdf",
      "a".repeat(16) + "b".repeat(16) + "c".repeat(16),
    );
    const names = h.testEnv.mock.sendCalls.map((c) => c.filename);
    expect(names.length).toBeGreaterThan(1);
    for (const name of names) {
      expect(name).toMatch(/^chunk_[0-9a-f-]{36}\.bin$/);
      expect(name).not.toContain("tax");
    }
    expect(new Set(names).size).toBe(names.length); // chunks do not correlate
  });
});
