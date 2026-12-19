// Redaction, resume state, credential rules, admin bootstrap.

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SCOPES, adminInsertSql, ensureAdmin } from "../scripts/setup/admin.mjs";
import { resolveCredentials, sha256Hex } from "../scripts/setup/credentials.mjs";
import { redact } from "../scripts/setup/redact.mjs";
import { acquireLock, loadState, saveState } from "../scripts/setup/state.mjs";
import { ACCOUNT_ID, ADMIN_TOKEN, BOT_TOKEN, ROOT, makeCtx, ok } from "./setup-helpers.mjs";

describe("redaction", () => {
  it("removes known values and every secret shape", () => {
    const text = [
      `POST https://api.telegram.org/bot${BOT_TOKEN}/getMe failed`,
      `token ${BOT_TOKEN} admin ${ADMIN_TOKEN}`,
      "https://w.workers.dev/transfer/uploads/u1/0?token=signedcapability123",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
      JSON.stringify({ bot_token: BOT_TOKEN, SIGNING_SECRET: "shhh-value" }),
      "custom-value-123",
    ].join("\n");
    const out = redact(text, ["custom-value-123"]);
    for (const secret of [
      BOT_TOKEN,
      ADMIN_TOKEN,
      "signedcapability123",
      "shhh-value",
      "custom-value-123",
      "abcdefghijklmnopqrstuvwxyz",
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("getMe failed"); // still useful
  });
});

describe("resume state", () => {
  it("round-trips 0600, refuses secrets, and locks exclusively", async () => {
    const ctx = makeCtx();
    await saveState(ctx.setupDir, { version: 1, accountId: ACCOUNT_ID, chatId: -1001 });
    expect(await loadState(ctx.setupDir)).toMatchObject({ chatId: -1001 });
    if (process.platform !== "win32") {
      expect(statSync(join(ctx.setupDir, "state.json")).mode & 0o777).toBe(0o600);
    }
    await expect(saveState(ctx.setupDir, { version: 1, botToken: BOT_TOKEN })).rejects.toThrow(
      /Refusing/,
    );
    await expect(saveState(ctx.setupDir, { version: 1, note: ADMIN_TOKEN })).rejects.toThrow(
      /Refusing/,
    );
    await expect(
      saveState(ctx.setupDir, { version: 1, url: "https://w.dev/x?token=abc" }),
    ).rejects.toThrow(/Refusing/);
    const release = await acquireLock(ctx.setupDir);
    expect(await acquireLock(ctx.setupDir)).toBeNull();
    await release();
    expect(await acquireLock(ctx.setupDir)).toBeTypeOf("function");
  });
  it("rejects a foreign schema instead of resetting", async () => {
    const ctx = makeCtx();
    await saveState(ctx.setupDir, { version: 99 });
    await expect(loadState(ctx.setupDir)).rejects.toThrow(/schema version 99/);
  });
});

describe("credential rules", () => {
  const adminRow = { token_hash: sha256Hex(ADMIN_TOKEN), revoked_at: null };

  it("generates a fresh set and waits for BACKED UP", async () => {
    const answers = ["later", "BACKED UP"];
    const ctx = makeCtx({
      onAsk: () => answers.shift() ?? "BACKED UP",
      queues: { confirm: [true] },
    });
    const { toPut, adminToken } = await resolveCredentials(ctx, {
      secretNames: [],
      hasEncryptedData: false,
      adminRow: null,
    });
    expect(Buffer.from(toPut.MASTER_ENCRYPTION_KEY, "base64")).toHaveLength(32);
    expect(Buffer.from(toPut.SIGNING_SECRET, "base64")).toHaveLength(48);
    expect(adminToken).toMatch(/^tcs_/);
    expect(answers).toHaveLength(0); // it really waited
    expect(ctx.logs.join("\n")).toContain("password manager");
  });

  it("preserves existing secrets and verifies the existing admin token", async () => {
    const ctx = makeCtx({ queues: { secret: ["wrong-token", ADMIN_TOKEN] } });
    const { toPut, adminToken } = await resolveCredentials(ctx, {
      secretNames: ["MASTER_ENCRYPTION_KEY", "SIGNING_SECRET"],
      hasEncryptedData: true,
      adminRow,
    });
    expect(toPut).toEqual({}); // never rotated
    expect(adminToken).toBe(ADMIN_TOKEN);
    expect(ctx.logs.join("\n")).not.toContain(ADMIN_TOKEN);
  });

  it("requires the original master key when encrypted data exists", async () => {
    const original = Buffer.alloc(32, 9).toString("base64");
    const ctx = makeCtx({ queues: { secret: ["not-a-key", original, ADMIN_TOKEN] } });
    const { toPut } = await resolveCredentials(ctx, {
      secretNames: ["SIGNING_SECRET"],
      hasEncryptedData: true,
      adminRow,
    });
    expect(toPut.MASTER_ENCRYPTION_KEY).toBe(original);
    const lost = makeCtx({ queues: { secret: [""] } });
    await expect(
      resolveCredentials(lost, { secretNames: [], hasEncryptedData: true, adminRow }),
    ).rejects.toThrow(/No master key/);
  });

  it("stops on a revoked or unverifiable admin token", async () => {
    await expect(
      resolveCredentials(makeCtx(), {
        secretNames: ["MASTER_ENCRYPTION_KEY", "SIGNING_SECRET"],
        hasEncryptedData: true,
        adminRow: { ...adminRow, revoked_at: "2026-01-01" },
      }),
    ).rejects.toThrow(/revoked/);
    const ctx = makeCtx({ queues: { secret: ["a", "b", "c"] } });
    await expect(
      resolveCredentials(ctx, {
        secretNames: ["MASTER_ENCRYPTION_KEY", "SIGNING_SECRET"],
        hasEncryptedData: true,
        adminRow,
      }),
    ).rejects.toThrow(/does not overwrite tok_admin/);
  });
});

describe("admin bootstrap", () => {
  it("scopes have not drifted from src/auth/api-tokens.ts", () => {
    const source = readFileSync(join(ROOT, "src/auth/api-tokens.ts"), "utf8");
    const block = source.match(/export const SCOPES = \[([\s\S]*?)\]/)[1];
    expect([...block.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual(SCOPES);
    expect(SCOPES).toHaveLength(12);
  });
  it("SQL carries only a validated hash and constants", () => {
    const sql = adminInsertSql(sha256Hex(ADMIN_TOKEN));
    expect(sql).not.toContain(ADMIN_TOKEN);
    expect(sql).toContain("owner_default");
    expect(sql).toContain("NOT EXISTS");
    expect(() => adminInsertSql(ADMIN_TOKEN)).toThrow(/non-hash/);
  });

  /** D1 double holding one mutable tok_admin row. */
  function adminCtx(initial, { insertLands = true, insertThrows = false } = {}) {
    const db = { row: initial, inserts: [] };
    const ctx = makeCtx({
      state: { accountId: ACCOUNT_ID, databaseName: "telegram-cloud-storage" },
      onWrangler: (args) => {
        const sql = args[args.indexOf("--command") + 1];
        if (sql.startsWith("INSERT")) {
          db.inserts.push(sql);
          if (insertLands && !db.row) {
            db.row = {
              id: "tok_admin",
              token_hash: sql.match(/'([0-9a-f]{64})'/)[1],
              scopes_json: JSON.stringify(SCOPES),
              owner_id: "owner_default",
              revoked_at: null,
            };
          }
          if (insertThrows) return { code: 1, stdout: "", stderr: "network reset" };
          return ok(JSON.stringify([{ success: true, results: [] }]));
        }
        return ok(JSON.stringify([{ success: true, results: db.row ? [db.row] : [] }]));
      },
    });
    return { ctx, db };
  }

  it("inserts when absent and re-reads", async () => {
    const { ctx, db } = adminCtx(null);
    await ensureAdmin(ctx, ADMIN_TOKEN);
    expect(db.inserts).toHaveLength(1);
    expect(db.row.token_hash).toBe(sha256Hex(ADMIN_TOKEN));
  });
  it("survives an ambiguous insert that actually landed", async () => {
    const { ctx } = adminCtx(null, { insertThrows: true });
    await expect(ensureAdmin(ctx, ADMIN_TOKEN)).resolves.toBeUndefined();
  });
  it("never overwrites a differing hash", async () => {
    const other = {
      id: "tok_admin",
      token_hash: sha256Hex("someone-elses-token"),
      scopes_json: JSON.stringify(SCOPES),
      owner_id: "owner_default",
      revoked_at: null,
    };
    const { ctx, db } = adminCtx(other);
    await expect(ensureAdmin(ctx, ADMIN_TOKEN)).rejects.toThrow(/not overwritten/);
    expect(db.inserts).toHaveLength(0);
    expect(db.row.token_hash).toBe(other.token_hash);
  });
});
