// Migration 0006 against real pre-ownership data: apply 0001-0005,
// seed tokens, files, sessions, and a telemetry manifest the way the
// live instance has them, then apply 0006 and check nothing moved
// except ownership. Plus the fresh-install seed bootstrap relies on.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FakeD1, createTestDb } from "./helpers";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const NOW = "2026-12-18T00:00:00.000Z";

function apply(fake: FakeD1, file: string): void {
  for (const statement of readFileSync(join(DIR, file), "utf-8").split(";")) {
    if (statement.trim()) fake.exec(statement.trim());
  }
}

async function seed(db: D1Database): Promise<void> {
  const run = (sql: string, ...params: unknown[]) =>
    db
      .prepare(sql)
      .bind(...params)
      .run();
  await run("INSERT INTO bot_identities VALUES ('bot_1', '1001', 'test_bot', ?)", NOW);
  await run(
    `INSERT INTO bot_credentials
       (id, bot_identity_id, version, token_ciphertext, token_nonce, key_version,
        token_fingerprint, status, created_at)
     VALUES ('cred_1', 'bot_1', 1, 'ct', 'n', '1', 'fp', 'active', ?)`,
    NOW,
  );
  await run(
    `INSERT INTO storage_channels
       (id, name, chat_id, bot_identity_id, current_credential_id, created_at, updated_at)
     VALUES ('chan_1', 'bot-one', '-1001', 'bot_1', 'cred_1', ?, ?)`,
    NOW,
    NOW,
  );
  for (const [id, name, hash, revoked] of [
    ["tok_admin", "admin", "hash-a", null],
    ["tok_phone", "phone", "hash-p", null],
    ["tok_old", "old", "hash-o", NOW],
  ] as const) {
    await run(
      `INSERT INTO api_tokens (id, name, token_hash, scopes_json, created_at, revoked_at)
       VALUES (?, ?, ?, '["files:read"]', ?, ?)`,
      id,
      name,
      hash,
      NOW,
      revoked,
    );
  }
  const file = (id: string, name: string, status: string) =>
    run(
      `INSERT INTO files (id, filename, mime_type, size_bytes, chunk_size, chunk_count,
                          status, created_at)
       VALUES (?, ?, 'application/octet-stream', 16, 16, 1, ?, ?)`,
      id,
      name,
      status,
      NOW,
    );
  await file("upl_mine", "photo.jpg", "active");
  await file("upl_gone", "gone.jpg", "deleted");
  await file("upl_archive", "telemetry-2026-12-10.jsonl.gz.enc", "active");
  // A user file that merely looks like an archive: only the manifest counts.
  await file("upl_fake", "telemetry-2026-12-11.jsonl.gz.enc", "active");
  const session = (id: string, name: string, status: string, token: string | null) =>
    run(
      `INSERT INTO upload_sessions
         (id, request_fingerprint, filename, mime_type, expected_size, chunk_size,
          total_chunks, active_channel_id, routing_version, status, created_at,
          expires_at, created_by_token_id)
       VALUES (?, 'fp', ?, 'application/octet-stream', 16, 16, 1, 'chan_1',
               'stripe-v1', ?, ?, ?, ?)`,
      id,
      name,
      status,
      NOW,
      NOW,
      token,
    );
  await session("upl_mine", "photo.jpg", "completed", "tok_phone");
  await session("upl_wip", "wip.bin", "uploading", "tok_phone");
  await session("upl_archive", "telemetry-2026-12-10.jsonl.gz.enc", "completed", null);
  await run(
    `INSERT INTO telemetry_archives (day, file_id, status, created_at, updated_at)
     VALUES ('2026-12-10', 'upl_archive', 'complete', ?, ?),
            ('2026-12-11', NULL, 'complete', ?, ?)`,
    NOW,
    NOW,
    NOW,
    NOW,
  );
  await run(
    `INSERT INTO idempotency_keys VALUES
       ('client-key', 'uploads:create', 'fp', 'upl_wip', ?, ?),
       ('dedup:abc:16', 'dedup:content', 'abc', 'upl_wip:0', ?, ?)`,
    NOW,
    NOW,
    NOW,
    NOW,
  );
}

async function ownersBy(db: D1Database, table: string): Promise<Record<string, string | null>> {
  const rows = await db
    .prepare(`SELECT id, owner_id FROM ${table} ORDER BY id`)
    .all<{ id: string; owner_id: string | null }>();
  return Object.fromEntries((rows.results ?? []).map((r) => [r.id, r.owner_id]));
}

describe("migration 0006", () => {
  it("gives existing data the default owner and archives to the system", async () => {
    const fake = new FakeD1();
    for (const file of [
      "0001_init.sql",
      "0002_part_assignments.sql",
      "0003_telemetry.sql",
      "0004_chunk_dedup.sql",
      "0005_upload_creator.sql",
    ]) {
      apply(fake, file);
    }
    const db = fake as unknown as D1Database;
    await seed(db);
    apply(fake, "0006_ownership.sql");

    const owners = await db.prepare("SELECT id, name FROM owners").all();
    expect(owners.results).toEqual([{ id: "owner_default", name: "Default" }]);
    // Revoked tokens too: the column is never NULL, history included.
    expect(await ownersBy(db, "api_tokens")).toEqual({
      tok_admin: "owner_default",
      tok_old: "owner_default",
      tok_phone: "owner_default",
    });
    expect(await ownersBy(db, "files")).toEqual({
      upl_archive: null,
      upl_fake: "owner_default",
      upl_gone: "owner_default",
      upl_mine: "owner_default",
    });
    expect(await ownersBy(db, "upload_sessions")).toEqual({
      upl_archive: null,
      upl_mine: "owner_default",
      upl_wip: "owner_default",
    });
    // Idempotency rows are not rewritten: legacy keys are honoured in
    // code, and dedup claims keep their global spelling.
    const keys = await db.prepare("SELECT key FROM idempotency_keys ORDER BY key").all();
    expect(keys.results).toEqual([{ key: "client-key" }, { key: "dedup:abc:16" }]);
    // Names cannot fork by capitalisation.
    await expect(
      db.prepare("INSERT INTO owners VALUES ('own_x', 'dEfAuLt', ?)").bind(NOW).run(),
    ).rejects.toThrow();
  });

  it("seeds a fresh install so bootstrap SQL can name the owner", async () => {
    const db = createTestDb();
    const owner = await db.prepare("SELECT id, name, created_at FROM owners").first<{
      id: string;
      name: string;
      created_at: string;
    }>();
    expect(owner).toMatchObject({ id: "owner_default", name: "Default" });
    expect(owner?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    // Explicit, as the documented bootstrap will do, and by default, as
    // an old bootstrap insert still would.
    await db
      .prepare(
        `INSERT INTO api_tokens (id, name, token_hash, scopes_json, created_at, owner_id)
         VALUES ('tok_a', 'a', 'h1', '[]', ?, 'owner_default')`,
      )
      .bind(NOW)
      .run();
    await db
      .prepare(
        `INSERT INTO api_tokens (id, name, token_hash, scopes_json, created_at)
         VALUES ('tok_b', 'b', 'h2', '[]', ?)`,
      )
      .bind(NOW)
      .run();
    expect(await ownersBy(db, "api_tokens")).toEqual({
      tok_a: "owner_default",
      tok_b: "owner_default",
    });
  });
});
