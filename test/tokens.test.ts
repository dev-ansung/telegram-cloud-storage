// API-token management (TECHNICAL.md §12.1): full-scope-only endpoints,
// presets, one-time plaintext, and the two lockout guards.

import { describe, expect, it } from "vitest";
import { SCOPES } from "../src/auth/api-tokens";
import type { Env } from "../src/context";
import { handleRequest } from "../src/http/router";
import { makeAdminToken, makeTestEnv } from "./test-context";

async function setup() {
  const env = await makeTestEnv(16);
  const admin = await makeAdminToken(env.ctx);
  const waits: Promise<unknown>[] = [];
  const workerEnv: Env = {
    DB: env.db,
    SIGNING_SECRET: "test-signing-secret-0123456789abcdef",
    MASTER_ENCRYPTION_KEY: env.masterKeyB64,
    CHUNK_SIZE: "16",
  };
  const call = async (method: string, path: string, token?: string, body?: unknown) => {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await handleRequest(
      new Request(`https://storage.example.com${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      workerEnv,
      {
        telegramFactory: (t, _m, options) =>
          env.mock.clientFor(t, options?.observer, options?.channelId ?? null),
        waitUntil: (p) => waits.push(p),
      },
    );
    const text = await response.text();
    await Promise.all(waits.splice(0));
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { _raw: text };
    }
    return { status: response.status, json, text };
  };
  return { ...env, admin, call };
}

type Call = Awaited<ReturnType<typeof setup>>["call"];

async function create(call: Call, admin: string, body: Record<string, unknown>) {
  const res = await call("POST", "/api/tokens", admin, body);
  expect(res.status).toBe(201);
  return res.json as { id: string; name: string; scopes: string[]; token: string };
}

const UPLOADS = ["uploads:create", "uploads:read", "uploads:complete", "uploads:cancel"];

describe("token presets and one-time plaintext", () => {
  it("resolves each preset to its exact scope set", async () => {
    const { admin, call } = await setup();
    const expected: Record<string, string[]> = {
      admin: [...SCOPES],
      files: [...UPLOADS, "files:read", "files:download", "files:delete"],
      upload_download: [...UPLOADS, "files:read", "files:download"],
      read_only: ["files:read", "files:download"],
    };
    for (const [preset, scopes] of Object.entries(expected)) {
      const created = await create(call, admin, { name: preset, preset });
      expect(created.scopes).toEqual(scopes);
      expect(created.token.startsWith("tcs_")).toBe(true);
    }
    const custom = await create(call, admin, { name: "custom", scopes: ["stats:read"] });
    expect(custom.scopes).toEqual(["stats:read"]);
    expect((await call("POST", "/api/tokens", admin, { name: "x", preset: "root" })).status).toBe(
      400,
    );
    expect(
      (await call("POST", "/api/tokens", admin, { name: "x", scopes: ["tokens:write"] })).status,
    ).toBe(400);
  });

  it("never puts plaintext or hashes in the list or telemetry", async () => {
    const { admin, call, db } = await setup();
    const created = await create(call, admin, { name: "mcp", preset: "files" });
    const own = await create(call, admin, {
      name: "phone",
      preset: "upload_download",
      value: "a-memorable-test-word",
    });
    expect(own.token).toBe("a-memorable-test-word");
    const list = await call("GET", "/api/tokens", admin);
    expect(list.status).toBe(200);
    for (const secret of [created.token, own.token, admin, "token_hash"]) {
      expect(list.text).not.toContain(secret);
    }
    const events = await db.prepare("SELECT * FROM telemetry_events").all();
    const serialized = JSON.stringify(events.results);
    for (const secret of [created.token, own.token, admin]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("refuses a duplicate chosen value cleanly, and malformed values", async () => {
    const { admin, call } = await setup();
    await create(call, admin, { name: "one", preset: "read_only", value: "same-test-word" });
    const dup = await call("POST", "/api/tokens", admin, {
      name: "two",
      preset: "read_only",
      value: "same-test-word",
    });
    expect(dup.status).toBe(409);
    expect((dup.json.error as { code: string }).code).toBe("token_exists");
    for (const value of ["has a space", 'has"quote', "x".repeat(257)]) {
      const res = await call("POST", "/api/tokens", admin, {
        name: "bad",
        preset: "read_only",
        value,
      });
      expect(res.status).toBe(400);
    }
  });
});

describe("token management authorization and guards", () => {
  it("403s a limited token on all three endpoints; /api/me still answers", async () => {
    const { admin, call } = await setup();
    const limited = await create(call, admin, { name: "mcp", preset: "files" });
    expect((await call("GET", "/api/tokens", limited.token)).status).toBe(403);
    expect(
      (await call("POST", "/api/tokens", limited.token, { name: "x", preset: "admin" })).status,
    ).toBe(403);
    expect((await call("DELETE", `/api/tokens/${limited.id}`, limited.token)).status).toBe(403);
    expect((await call("GET", "/api/tokens")).status).toBe(401);
    const me = await call("GET", "/api/me", limited.token);
    expect(me.status).toBe(200);
    expect(me.json).toEqual({
      id: limited.id,
      name: "mcp",
      scopes: limited.scopes,
      owner_id: "owner_default",
      owner_name: "Default",
    });
  });

  it("refuses to revoke the last admin token", async () => {
    const { admin, call } = await setup();
    const me = await call("GET", "/api/me", admin);
    const res = await call("DELETE", `/api/tokens/${me.json.id as string}`, admin);
    expect(res.status).toBe(409);
    expect((res.json.error as { code: string }).code).toBe("last_admin");
    // An expired second admin does not count as a way back in.
    await create(call, admin, {
      name: "expired-admin",
      preset: "admin",
      expires_at: "2020-01-01T00:00:00Z",
    });
    const again = await call("DELETE", `/api/tokens/${me.json.id as string}`, admin);
    expect(again.status).toBe(409);
    expect((again.json.error as { code: string }).code).toBe("last_admin");
  });

  it("refuses self-revoke, revokes others, and revoked tokens stop working", async () => {
    const { admin, call } = await setup();
    const second = await create(call, admin, { name: "second-admin", preset: "admin" });
    const me = await call("GET", "/api/me", admin);
    const self = await call("DELETE", `/api/tokens/${me.json.id as string}`, admin);
    expect(self.status).toBe(409);
    expect((self.json.error as { code: string }).code).toBe("current_token");

    const limited = await create(call, admin, { name: "mcp", preset: "files" });
    expect((await call("DELETE", `/api/tokens/${limited.id}`, admin)).status).toBe(200);
    expect((await call("GET", "/api/me", limited.token)).status).toBe(401);
    expect((await call("GET", "/api/files", limited.token)).status).toBe(401);
    const list = await call("GET", "/api/tokens", admin);
    expect(list.text).not.toContain(limited.id);
    // The other admin can be revoked once it is not the last one.
    expect((await call("DELETE", `/api/tokens/${second.id}`, admin)).status).toBe(200);
    expect((await call("DELETE", "/api/tokens/tok_nope", admin)).status).toBe(404);
  });
});

describe("token suffix", () => {
  it("lists the last four, backfills pre-suffix rows on use, root only", async () => {
    const { admin, call, db } = await setup();
    const generated = await create(call, admin, { name: "mcp", preset: "files" });
    const chosen = await create(call, admin, {
      name: "phone",
      preset: "read_only",
      value: "a-memorable-test-word",
    });
    expect((generated as { token_suffix?: string }).token_suffix).toBe(generated.token.slice(-4));

    const suffixOf = async (id: string) => {
      const list = await call("GET", "/api/tokens", admin);
      const rows = list.json.tokens as { id: string; token_suffix: string | null }[];
      return rows.find((t) => t.id === id)?.token_suffix;
    };
    expect(await suffixOf(generated.id)).toBe(generated.token.slice(-4));
    expect(await suffixOf(chosen.id)).toBe("word");

    // A row from before migration 0010: null until the token is
    // presented again, then filled from that request — no reissuing.
    await db
      .prepare("UPDATE api_tokens SET token_suffix = NULL WHERE id = ?")
      .bind(generated.id)
      .run();
    expect(await suffixOf(generated.id)).toBeNull();
    expect((await call("GET", "/api/me", generated.token)).status).toBe(200);
    expect(await suffixOf(generated.id)).toBe(generated.token.slice(-4));

    // Suffixes live only in the root-only list: a limited token gets
    // 403 there, and /api/me never carries one.
    expect((await call("GET", "/api/tokens", generated.token)).status).toBe(403);
    const me = await call("GET", "/api/me", generated.token);
    expect(me.text).not.toContain("token_suffix");
    expect(me.text).not.toContain(generated.token);
  });
});
