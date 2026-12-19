// Negative authorization matrix (issue #8, P0): every scoped REST
// route and MCP tool refuses a token without its scope, 11 of 12
// scopes is not root, telemetry is root-only, a read-only status check
// mints no write capability, and signed capabilities authorize exactly
// one subject, scope, and method. Ownership-by-ID negatives live in
// ownership*.test.ts; this file is the scope layer.

import { describe, expect, it } from "vitest";
import { SCOPES, createApiToken } from "../src/auth/api-tokens";
import { mintDownloadCapability } from "../src/auth/signing";
import { requireSigningSecret } from "../src/config";
import { completeUpload, createUpload } from "../src/storage/upload-service";
import { makeMcpHarness, structured } from "./mcp-helpers";
import { makeTestChannel, uploadBuffer, utf8 } from "./test-context";

/** [method, path] for every scoped route a stats:read token must not use. */
const REST_ROUTES: Array<[string, string]> = [
  ["POST", "/api/uploads"],
  ["POST", "/api/upload-invitations"],
  ["POST", "/api/upload-invitations/alias"],
  ["POST", "/api/files/upl_x/share-alias"],
  ["GET", "/api/uploads/upl_x"],
  ["POST", "/api/uploads/upl_x/preflight"],
  ["POST", "/api/uploads/upl_x/complete"],
  ["DELETE", "/api/uploads/upl_x"],
  ["GET", "/api/files"],
  ["GET", "/api/files/upl_x"],
  ["GET", "/api/files/upl_x/content"],
  ["HEAD", "/api/files/upl_x/content"],
  ["POST", "/api/files/upl_x/download-url"],
  ["DELETE", "/api/files/upl_x"],
  ["GET", "/api/files/upl_x/metadata"],
  ["GET", "/api/admin/files"],
  ["GET", "/api/cleanup-jobs/job_x"],
  ["GET", "/api/tokens"],
  ["POST", "/api/tokens"],
  ["DELETE", "/api/tokens/tok_x"],
  ["GET", "/api/telemetry/events"],
  ["GET", "/api/telemetry/summary"],
  ["GET", "/api/telemetry/archives"],
  ["GET", "/api/telemetry/archives/2026-12-10/download"],
  ["GET", "/api/channels"],
  ["POST", "/api/channels"],
  ["GET", "/api/channels/ch_x"],
  ["GET", "/api/channels/ch_x/health"],
  ["PATCH", "/api/channels/ch_x"],
  ["DELETE", "/api/channels/ch_x"],
  ["POST", "/api/channels/ch_x/credentials"],
  ["POST", "/api/channels/ch_x/credentials/cred_x/retire"],
];

/** Every MCP tool with schema-valid arguments, bar get_storage_stats. */
const MCP_TOOLS: Array<[string, Record<string, unknown>]> = [
  ["create_upload", { filename: "a.txt", size: 4 }],
  ["get_upload_status", { upload_id: "upl_x" }],
  ["preflight_upload", { upload_id: "upl_x", parts: [] }],
  ["complete_upload", { upload_id: "upl_x" }],
  ["cancel_upload", { upload_id: "upl_x" }],
  ["list_files", {}],
  ["get_file_info", { file_id: "upl_x" }],
  ["get_download_url", { file_id: "upl_x" }],
  ["delete_file", { file_id: "upl_x" }],
  ["get_cleanup_status", { cleanup_job_id: "job_x" }],
  ["list_channels", {}],
  ["create_channel", { chat_id: "-1001", bot_token: "not-a-real-token" }],
  ["update_channel", { channel_id: "ch_x", enabled: false }],
  ["rotate_channel_credential", { channel_id: "ch_x", bot_token: "not-a-real-token" }],
  ["retire_channel_credential", { channel_id: "ch_x", credential_id: "cred_x" }],
  ["disable_channel", { channel_id: "ch_x" }],
];

describe("scope matrix", () => {
  it("403s every scoped REST route for a token without the scope", async () => {
    const h = await makeMcpHarness();
    const stats = await h.scopedToken(["stats:read"]);
    for (const [method, path] of REST_ROUTES) {
      const res = await h.call(method, path, {
        token: stats,
        ...(method === "GET" || method === "HEAD" ? {} : { body: {} }),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    // The one thing stats:read does buy: bare aggregates.
    expect((await h.call("GET", "/api/stats", { token: stats })).status).toBe(200);
    const reader = await h.scopedToken(["files:read"]);
    expect((await h.call("GET", "/api/stats", { token: reader })).status).toBe(403);
    // No token at all is 401, on REST and MCP alike.
    expect((await h.call("GET", "/api/files")).status).toBe(401);
    expect((await h.call("POST", "/mcp", { body: {} })).status).toBe(401);
  });

  it("refuses every MCP tool without its scope, handler-side", async () => {
    const h = await makeMcpHarness();
    const stats = await h.scopedToken(["stats:read"]);
    for (const [name, args] of MCP_TOOLS) {
      const { result } = await h.tool(stats, name, args);
      expect(result.isError, name).toBe(true);
      expect((structured(result).error as { code: string }).code, name).toBe("forbidden");
    }
    const reader = await h.scopedToken(["files:read"]);
    const { result } = await h.tool(reader, "get_storage_stats", {});
    expect(result.isError).toBe(true);
    expect((structured(result).error as { code: string }).code).toBe("forbidden");
  });

  it("treats 11 of 12 scopes as not root, whichever is missing", async () => {
    const h = await makeMcpHarness();
    for (const missing of SCOPES) {
      const { plaintext: almost } = await createApiToken(
        h.testEnv.ctx.db,
        `almost-${missing}`,
        SCOPES.filter((s) => s !== missing),
        null,
        new Date().toISOString(),
      );
      for (const path of ["/api/tokens", "/api/admin/files", "/api/telemetry/summary"]) {
        const res = await h.call("GET", path, { token: almost });
        expect(res.status, `missing ${missing}: ${path}`).toBe(403);
      }
    }
    expect((await h.call("GET", "/api/telemetry/summary", { token: h.admin })).status).toBe(200);
  });
});

describe("capabilities", () => {
  it("mints no part-write capability for a read-only status check", async () => {
    const h = await makeMcpHarness();
    await makeTestChannel(h.testEnv.ctx);
    const writer = await h.scopedToken(["uploads:create", "uploads:read"]);
    const created = await h.call("POST", "/api/uploads", {
      token: writer,
      body: { filename: "a.bin", size: 16 },
    });
    expect(created.status).toBe(201);
    expect(created.json.upload_url).toBeTruthy();
    const id = created.json.upload_id as string;

    const reader = await h.scopedToken(["uploads:read"]);
    const status = await h.call("GET", `/api/uploads/${id}`, { token: reader });
    expect(status.status).toBe(200); // status itself is readable
    expect(status.json.upload_url).toBeNull(); // the write credential is not
    expect(status.json.capability).toBeNull();
    const { result } = await h.tool(reader, "get_upload_status", { upload_id: id });
    expect(structured(result).upload_url).toBeNull();

    // Resume still works for anyone who may upload.
    const resumed = await h.call("GET", `/api/uploads/${id}`, { token: writer });
    expect(resumed.json.upload_url).toBeTruthy();
  });

  it("binds a signed link to one file, scope, and method", async () => {
    const h = await makeMcpHarness();
    await makeTestChannel(h.testEnv.ctx);
    const store = async (name: string, body: string) => {
      const data = utf8(body);
      const info = await createUpload(h.testEnv.ctx, { filename: name, size: data.length });
      await uploadBuffer(h.testEnv.ctx, info.upload_id, data, 16);
      await completeUpload(h.testEnv.ctx, info.upload_id);
      return info.upload_id;
    };
    const one = await store("one.bin", "1".repeat(16));
    const two = await store("two.bin", "2".repeat(16));
    const minted = await h.call("POST", `/api/files/${one}/download-url`, { token: h.admin });
    const url = new URL(minted.json.download_url as string);
    const token = url.searchParams.get("token") ?? "";
    expect((await h.call("GET", `${url.pathname}${url.search}`)).status).toBe(200);
    // Another file, an upload part, a tampered MAC, and garbage: all 401.
    expect((await h.call("GET", `/transfer/downloads/${two}?token=${token}`)).status).toBe(401);
    expect(
      (await h.call("PUT", `/transfer/uploads/${one}/0?token=${token}`, { rawBody: utf8("x") }))
        .status,
    ).toBe(401);
    const tampered = `${token.slice(0, -2)}${token.endsWith("aa") ? "bb" : "aa"}`;
    expect((await h.call("GET", `/transfer/downloads/${one}?token=${tampered}`)).status).toBe(401);
    expect((await h.call("GET", `/transfer/downloads/${one}?token=nope`)).status).toBe(401);
    expect((await h.call("GET", `/transfer/downloads/${one}`)).status).toBe(401);
    // Expired: minted with a negative TTL against the same secret.
    const expired = await mintDownloadCapability(one, -60, h.testEnv.ctx.signingSecret);
    expect((await h.call("GET", `/transfer/downloads/${one}?token=${expired}`)).status).toBe(401);
  });
});

describe("credential floors", () => {
  it("floors chosen token values without banning memorable ones", async () => {
    const h = await makeMcpHarness();
    const create = (body: Record<string, unknown>) =>
      h.call("POST", "/api/tokens", { token: h.admin, body });
    for (const [preset, value] of [
      ["files", "short"],
      ["files", "elevenchars"], // 11
      ["admin", "fifteen-chars-x"], // 15: fine for files, not admin
      ["files", "password1234"],
      ["files", "PASSWORD1234"],
      ["files", "aaaaaaaaaaaa"],
    ] as const) {
      const res = await create({ name: "x", preset, value });
      expect(res.status, `${preset} ${value}`).toBe(400);
    }
    expect((await create({ name: "a", preset: "files", value: "fifteen-chars-x" })).status).toBe(
      201,
    );
    expect((await create({ name: "b", preset: "admin", value: "correct-horse-42" })).status).toBe(
      201,
    );
    // Generated tokens stay 256-bit and untouched by the floor.
    const generated = await create({ name: "c", preset: "admin" });
    expect(generated.status).toBe(201);
    expect((generated.json.token as string).length).toBeGreaterThan(40);
  });

  it("requires a signing secret nobody typed by hand", () => {
    expect(() => requireSigningSecret(undefined)).toThrow(/required/);
    expect(() => requireSigningSecret("hunter2")).toThrow(/at least 32/);
    expect(requireSigningSecret("x".repeat(32))).toHaveLength(32);
  });
});
