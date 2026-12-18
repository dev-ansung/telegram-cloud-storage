// Admin file metadata and pagination (TECHNICAL.md §10.4): root-only
// real pages with server-side sort/filter, drawer metadata, manifest
// hash, deleted files, and uploaded-by token tracking.

import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto/utils";
import { run } from "../src/db/index";
import { processDueCleanupJobs } from "../src/storage/cleanup-service";
import { deleteFile } from "../src/storage/file-service";
import { acceptPart, completeUpload, createUpload } from "../src/storage/upload-service";
import { initialize, makeMcpHarness, structured } from "./mcp-helpers";
import { makeTestChannel, utf8 } from "./test-context";

type Harness = Awaited<ReturnType<typeof makeMcpHarness>>;

async function setup() {
  const h = await makeMcpHarness();
  await makeTestChannel(h.testEnv.ctx, "bot-one");
  return h;
}

async function finish(h: Harness, uploadId: string, parts: Uint8Array[]) {
  for (let i = 0; i < parts.length; i++) {
    await acceptPart(h.testEnv.ctx, uploadId, i, parts[i] as Uint8Array);
  }
  return completeUpload(h.testEnv.ctx, uploadId);
}

async function upload(h: Harness, name: string, parts: Uint8Array[]) {
  const info = await createUpload(h.testEnv.ctx, { filename: name, size: parts.length * 16 });
  return finish(h, info.upload_id, parts);
}

const A = utf8("A".repeat(16));
const B = utf8("B".repeat(16));
const C = utf8("C".repeat(16));

async function limited(h: Harness) {
  const res = await h.call("POST", "/api/tokens", {
    token: h.admin,
    body: { name: "mcp-agent", preset: "files" },
  });
  expect(res.status).toBe(201);
  return res.json.token as string;
}

describe("admin file metadata (§10.4)", () => {
  it("returns chunks, bot, dedup references, and a stable manifest hash", async () => {
    const h = await setup();
    const one = await upload(h, "one.bin", [A, B]);
    const two = await upload(h, "two.bin", [A, C]);
    const res = await h.call("GET", `/api/files/${one.file_id}/metadata`, { token: h.admin });
    expect(res.status).toBe(200);
    const meta = res.json;
    expect(meta.filename).toBe("one.bin");
    expect(meta.bot_count).toBe(1);
    expect(meta.bot_name).toBe("bot-one");
    expect(meta.uploaded_by).toBeNull(); // service/system upload, like old files
    const chunks = meta.chunks as Array<Record<string, unknown>>;
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.bot_name).toBe("bot-one");
    expect(chunks[0]?.bot_username).toBe("test_bot");
    expect(chunks[0]?.sha256).toBe(await sha256Hex(A));
    expect(chunks[0]?.live_references).toBe(2); // shared with two.bin
    expect(chunks[1]?.live_references).toBe(1);
    expect(typeof chunks[0]?.telegram_message_id).toBe("number");
    expect(res.text).not.toContain("telegram_file_id");
    expect(res.text).not.toContain("chat_id");
    // Manifest hash: deterministic, content-sensitive, not the file hash.
    const expected = await sha256Hex(`0:${await sha256Hex(A)}:16\n1:${await sha256Hex(B)}:16\n`);
    expect(meta.manifest_hash).toBe(expected);
    const again = await h.call("GET", `/api/files/${one.file_id}/metadata`, { token: h.admin });
    expect(again.json.manifest_hash).toBe(expected);
    const other = await h.call("GET", `/api/files/${two.file_id}/metadata`, { token: h.admin });
    expect(other.json.manifest_hash).not.toBe(expected);
    expect((await h.call("GET", "/api/files/nope/metadata", { token: h.admin })).status).toBe(404);
  });

  it("is root only, and limited lists carry no admin fields", async () => {
    const h = await setup();
    const one = await upload(h, "one.bin", [A]);
    const token = await limited(h);
    expect((await h.call("GET", `/api/files/${one.file_id}/metadata`, { token })).status).toBe(403);
    expect((await h.call("GET", "/api/admin/files", { token })).status).toBe(403);
    expect((await h.call("GET", `/api/files/${one.file_id}/metadata`)).status).toBe(401);
    const list = await h.call("GET", "/api/files", { token });
    expect(list.status).toBe(200);
    for (const leak of ["bot_count", "bot_name", "cleanup", "manifest"]) {
      expect(list.text).not.toContain(leak);
    }
  });

  it("records the uploading token for REST and MCP", async () => {
    const h = await setup();
    const created = await h.call("POST", "/api/uploads", {
      token: h.admin,
      body: { filename: "rest.bin", size: 16 },
    });
    expect(created.status).toBe(201);
    const rest = await finish(h, created.json.upload_id as string, [A]);
    const restMeta = await h.call("GET", `/api/files/${rest.file_id}/metadata`, { token: h.admin });
    expect((restMeta.json.uploaded_by as { token_name: string }).token_name).toBe("test-admin");

    const token = await limited(h);
    await initialize(h, token);
    const mcp = await h.tool(token, "create_upload", { filename: "mcp.bin", size: 16 });
    expect(mcp.result.isError).toBeUndefined();
    const file = await finish(h, structured(mcp.result).upload_id as string, [B]);
    const meta = await h.call("GET", `/api/files/${file.file_id}/metadata`, { token: h.admin });
    expect((meta.json.uploaded_by as { token_name: string }).token_name).toBe("mcp-agent");
  });

  it("shows deleted files only when asked, with cleanup and graceful detail", async () => {
    const h = await setup();
    const one = await upload(h, "gone.bin", [A]);
    await upload(h, "kept.bin", [B]);
    await deleteFile(h.testEnv.ctx, one.file_id);
    await processDueCleanupJobs(h.testEnv.ctx);
    const plain = await h.call("GET", "/api/admin/files", { token: h.admin });
    expect(plain.json.total).toBe(1);
    const all = await h.call("GET", "/api/admin/files?include_deleted=1", { token: h.admin });
    expect(all.json.total).toBe(2);
    const gone = (all.json.files as Array<Record<string, unknown>>).find(
      (f) => f.filename === "gone.bin",
    );
    expect(gone?.status).toBe("deleted");
    expect((gone?.cleanup as { status: string }).status).toBe("completed");
    const meta = await h.call("GET", `/api/files/${one.file_id}/metadata`, { token: h.admin });
    expect(meta.status).toBe(200);
    expect(meta.json.status).toBe("deleted");
    expect(meta.json.chunks as unknown[]).toHaveLength(1);
  });
});

describe("admin pagination (§10.4)", () => {
  async function seeded() {
    const h = await setup();
    // 30 active rows straight in: pagination is a listing concern, and
    // names/sizes/dates are set so every sort is unambiguous.
    for (let i = 0; i < 30; i++) {
      const n = String(i).padStart(2, "0");
      await run(
        h.testEnv.db,
        `INSERT INTO files (id, filename, mime_type, size_bytes, chunk_size, chunk_count, status, created_at)
         VALUES (?, ?, 'application/octet-stream', ?, 16, 1, 'active', ?)`,
        `file_${n}`,
        i % 3 === 0 ? `report-${n}.bin` : `photo-${n}.bin`,
        (i + 1) * 100,
        `2026-12-01T00:${n}:00.000Z`,
      );
    }
    await run(
      h.testEnv.db,
      "UPDATE files SET status = 'deleted' WHERE id IN ('file_00', 'file_01')",
    );
    return h;
  }

  const names = (json: Record<string, unknown>) =>
    (json.files as Array<{ filename: string }>).map((f) => f.filename);

  it("pages for real, with totals, and sorts across all files", async () => {
    const h = await seeded();
    const p1 = await h.call("GET", "/api/admin/files?page=1&page_size=25", { token: h.admin });
    expect(p1.json).toMatchObject({ page: 1, page_size: 25, total: 28, total_pages: 2 });
    expect(names(p1.json)).toHaveLength(25);
    expect(names(p1.json)[0]).toBe("photo-29.bin"); // newest first by default
    const p2 = await h.call("GET", "/api/admin/files?page=2&page_size=25", { token: h.admin });
    expect(names(p2.json)).toHaveLength(3);
    expect(new Set([...names(p1.json), ...names(p2.json)]).size).toBe(28);
    const bySize = await h.call("GET", "/api/admin/files?sort=size&dir=asc&page_size=3", {
      token: h.admin,
    });
    expect(names(bySize.json)).toEqual(["photo-02.bin", "report-03.bin", "photo-04.bin"]);
    const byName = await h.call("GET", "/api/admin/files?sort=name&dir=desc&page_size=2", {
      token: h.admin,
    });
    expect(names(byName.json)).toEqual(["report-27.bin", "report-24.bin"]);
  });

  it("filters across pages and paginates the deleted toggle", async () => {
    const h = await seeded();
    const reports = await h.call("GET", "/api/admin/files?q=REPORT&page_size=4&page=2", {
      token: h.admin,
    });
    expect(reports.json.total).toBe(9); // 10 reports minus deleted file_00
    expect(reports.json.total_pages).toBe(3);
    expect(names(reports.json).every((n) => n.startsWith("report-"))).toBe(true);
    const all = await h.call("GET", "/api/admin/files?include_deleted=1&page_size=25&page=2", {
      token: h.admin,
    });
    expect(all.json.total).toBe(30);
    expect(names(all.json)).toHaveLength(5);
    // LIKE wildcards in the query are literal, not patterns.
    const wild = await h.call("GET", "/api/admin/files?q=%25", { token: h.admin });
    expect(wild.json.total).toBe(0);
  });

  it("validates pagination params", async () => {
    const h = await seeded();
    for (const path of [
      "/api/admin/files?sort=filename;DROP",
      "/api/admin/files?dir=sideways",
      "/api/admin/files?page=0",
      "/api/admin/files?page=1.5",
      "/api/admin/files?page_size=101",
      "/api/admin/files?page_size=0",
      "/api/admin/files?include_deleted=yes",
    ]) {
      expect((await h.call("GET", path, { token: h.admin })).status, path).toBe(400);
    }
    const beyond = await h.call("GET", "/api/admin/files?page=99", { token: h.admin });
    expect(beyond.status).toBe(200);
    expect(beyond.json.files).toEqual([]);
    expect(beyond.json.total).toBe(28);
  });

  it("keeps admin code out of the root page bundle", async () => {
    const h = await setup();
    const root = await h.call("GET", "/");
    for (const adminOnly of [
      "/api/admin/files",
      "/metadata",
      "Manifest hash",
      "Show deleted",
      "Copy as JSON",
    ]) {
      expect(root.text).not.toContain(adminOnly);
    }
    const dashboard = await h.call("GET", "/dashboard");
    expect(dashboard.text).toContain("/api/admin/files");
    expect(dashboard.text).toContain("Manifest hash");
    expect(dashboard.text).toContain("Show deleted");
  });
});
