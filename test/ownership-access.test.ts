// Ownership beyond plain file routes (migration 0006): upload sessions,
// owner-scoped idempotency (legacy keys included), global dedup, MCP
// isolation through the same services, cursor paging, and a real
// telemetry archive landing system-owned.

import { describe, expect, it } from "vitest";
import { processDueCleanupJobs } from "../src/storage/cleanup-service";
import { archiveTelemetryDay } from "../src/telemetry/archive-service";
import { initialize, structured } from "./mcp-helpers";
import {
  createSession,
  listedNames,
  makeToken,
  putParts,
  setupOwnership,
  uploadAs,
} from "./ownership-helpers";
import { utf8 } from "./test-context";

const A = utf8("A".repeat(16));
const B = utf8("B".repeat(16));
const C = utf8("C".repeat(16));

describe("upload sessions", () => {
  it("isolates status, complete, and cancel, with root bypass", async () => {
    const { h, alice, bob } = await setupOwnership();
    const created = await createSession(h, alice.token, "alice.bin", 16);
    const id = created.json.upload_id as string;

    expect((await h.call("GET", `/api/uploads/${id}`, { token: bob.token })).status).toBe(404);
    expect(
      (await h.call("POST", `/api/uploads/${id}/complete`, { token: bob.token, body: {} })).status,
    ).toBe(404);
    expect((await h.call("DELETE", `/api/uploads/${id}`, { token: bob.token })).status).toBe(404);
    // Root sees and can drive it; Alice's session survived Bob untouched.
    expect((await h.call("GET", `/api/uploads/${id}`, { token: h.admin })).status).toBe(200);
    expect((await h.call("GET", `/api/uploads/${id}`, { token: alice.token })).json.status).toBe(
      "created",
    );

    // The signed part URL needs no bearer token at all, then cancelling
    // queues cleanup only Alice and root may inspect.
    await putParts(h, created.json.upload_url as string, id, A);
    expect((await h.call("DELETE", `/api/uploads/${id}`, { token: alice.token })).status).toBe(200);
    const job = await h.testEnv.db
      .prepare("SELECT id FROM cleanup_jobs WHERE upload_id = ?")
      .bind(id)
      .first<{ id: string }>();
    expect(job).not.toBeNull();
    expect((await h.call("GET", `/api/cleanup-jobs/${job?.id}`, { token: bob.token })).status).toBe(
      404,
    );
    expect(
      (await h.call("GET", `/api/cleanup-jobs/${job?.id}`, { token: alice.token })).status,
    ).toBe(200);
  });

  it("scopes idempotency keys by owner and still honours legacy keys", async () => {
    const { h, alice, bob } = await setupOwnership();
    const hers = await createSession(h, alice.token, "a.bin", 16, "same-key");
    expect(hers.status).toBe(201);
    // Same string, different owner, even a different request: no
    // conflict, no leak, a session of his own.
    const his = await createSession(h, bob.token, "b.bin", 32, "same-key");
    expect(his.status).toBe(201);
    expect(his.json.upload_id).not.toBe(hers.json.upload_id);
    // Replays return each owner's original; a changed request still
    // conflicts within the owner.
    expect((await createSession(h, alice.token, "a.bin", 16, "same-key")).json.upload_id).toBe(
      hers.json.upload_id,
    );
    expect((await createSession(h, bob.token, "b.bin", 32, "same-key")).json.upload_id).toBe(
      his.json.upload_id,
    );
    expect((await createSession(h, alice.token, "a.bin", 32, "same-key")).status).toBe(409);
    // Root replaying the string gets root's own session, not Alice's.
    const roots = await createSession(h, h.admin, "a.bin", 16, "same-key");
    expect(roots.json.upload_id).not.toBe(hers.json.upload_id);

    // A pre-0006 raw key: honoured for the session's owner only.
    const legacy = await createSession(h, alice.token, "legacy.bin", 16);
    const row = await h.testEnv.db
      .prepare("SELECT request_fingerprint, expires_at FROM upload_sessions WHERE id = ?")
      .bind(legacy.json.upload_id)
      .first<{ request_fingerprint: string; expires_at: string }>();
    await h.testEnv.db
      .prepare(
        `INSERT INTO idempotency_keys
           (key, operation, request_fingerprint, resource_id, created_at, expires_at)
         VALUES ('legacy-key', 'uploads:create', ?, ?, ?, ?)`,
      )
      .bind(row?.request_fingerprint, legacy.json.upload_id, row?.expires_at, row?.expires_at)
      .run();
    expect(
      (await createSession(h, alice.token, "legacy.bin", 16, "legacy-key")).json.upload_id,
    ).toBe(legacy.json.upload_id);
    const bobs = await createSession(h, bob.token, "legacy.bin", 16, "legacy-key");
    expect(bobs.status).toBe(201);
    expect(bobs.json.upload_id).not.toBe(legacy.json.upload_id);
    // Part reservations and dedup claims share the table untouched: a
    // client key spelling one is just a client key now.
    expect((await createSession(h, alice.token, "c.bin", 16, "dedup:abc:16")).status).toBe(201);
  });

  it("deduplicates across owners without sharing access", async () => {
    const { h, alice, bob } = await setupOwnership();
    const hers = await uploadAs(h, alice.token, "alice.bin", A);
    const his = await uploadAs(h, bob.token, "bob-copy.bin", A);
    expect(his.parts[0]?.deduplicated).toBe(true);
    expect((await h.call("GET", `/api/files/${hers.fileId}`, { token: bob.token })).status).toBe(
      404,
    );
    // Alice deleting hers, cleanup included, must not take Bob's bytes.
    await h.call("DELETE", `/api/files/${hers.fileId}`, { token: alice.token });
    await processDueCleanupJobs(h.testEnv.ctx);
    const content = await h.call("GET", `/api/files/${his.fileId}/content`, { token: bob.token });
    expect(content.status).toBe(200);
    expect(content.text).toBe("A".repeat(16));
  });

  it("pages only the caller's files across cursors", async () => {
    const { h, alice, bob } = await setupOwnership();
    await uploadAs(h, alice.token, "a1.bin", A);
    await uploadAs(h, bob.token, "b1.bin", B);
    await uploadAs(h, alice.token, "a2.bin", C);
    const names: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await h.call(
        "GET",
        `/api/files?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        { token: alice.token },
      );
      names.push(...listedNames(page.json));
      cursor = page.json.next_cursor as string | null;
    } while (cursor);
    expect(names.sort()).toEqual(["a1.bin", "a2.bin"]);
  });
});

describe("MCP and telemetry", () => {
  it("isolates MCP list, info, download, delete, session, and cleanup", async () => {
    const { h, alice, bob } = await setupOwnership();
    const hers = await uploadAs(h, alice.token, "alice.bin", A);
    await uploadAs(h, bob.token, "bob.bin", B);
    const session = await createSession(h, alice.token, "wip.bin", 16);
    await initialize(h, bob.token);

    const list = await h.tool(bob.token, "list_files", { limit: 10 });
    expect(listedNames(structured(list.result))).toEqual(["bob.bin"]);
    for (const [tool, args] of [
      ["get_file_info", { file_id: hers.fileId }],
      ["get_download_url", { file_id: hers.fileId }],
      ["delete_file", { file_id: hers.fileId }],
      ["get_upload_status", { upload_id: session.json.upload_id }],
      ["complete_upload", { upload_id: session.json.upload_id }],
      ["cancel_upload", { upload_id: session.json.upload_id }],
    ] as const) {
      const res = await h.tool(bob.token, tool, { ...args });
      expect(res.result.isError, tool).toBe(true);
      expect((structured(res.result).error as { code: string }).code, tool).toBe("not_found");
    }
    // Alice's file is intact, and MCP download still needs files:download.
    expect((await h.call("GET", `/api/files/${hers.fileId}`, { token: alice.token })).status).toBe(
      200,
    );
    const reader = await makeToken(h, h.admin, {
      name: "alice-reader",
      scopes: ["files:read"],
      owner_id: alice.ownerId,
    });
    await initialize(h, reader.token);
    const denied = await h.tool(reader.token, "get_download_url", { file_id: hers.fileId });
    expect(denied.result.isError).toBe(true);
    expect((structured(denied.result).error as { code: string }).code).toBe("forbidden");

    // Cleanup status through MCP follows the same rule.
    const job = (await h.call("DELETE", `/api/files/${hers.fileId}`, { token: alice.token })).json
      .cleanup_job_id as string;
    const status = await h.tool(bob.token, "get_cleanup_status", { cleanup_job_id: job });
    expect(status.result.isError).toBe(true);
    expect((structured(status.result).error as { code: string }).code).toBe("not_found");
  });

  it("archives telemetry as a system file only root can reach", async () => {
    const { h, alice } = await setupOwnership();
    await h.testEnv.db
      .prepare(
        `INSERT INTO telemetry_events
           (id, created_at, day, request_id, seq, category, name, outcome)
         VALUES ('evt_1', '2026-12-10T01:00:00.000Z', '2026-12-10', 'req-1', 1,
                 'http', 'GET /api/stats', 'ok')`,
      )
      .run();
    const archive = await archiveTelemetryDay(h.testEnv.ctx, "2026-12-10");
    expect(archive.status).toBe("complete");
    const rows = await h.testEnv.db
      .prepare(
        `SELECT (SELECT owner_id FROM files WHERE id = ?) AS file_owner,
                (SELECT owner_id FROM upload_sessions WHERE id = ?) AS session_owner`,
      )
      .bind(archive.file_id, archive.file_id)
      .first<{ file_owner: string | null; session_owner: string | null }>();
    expect(rows).toEqual({ file_owner: null, session_owner: null });
    expect(
      (await h.call("GET", `/api/files/${archive.file_id}`, { token: alice.token })).status,
    ).toBe(404);
    expect(listedNames((await h.call("GET", "/api/files", { token: h.admin })).json)).toEqual([]);
    expect(
      listedNames(
        (await h.call("GET", "/api/admin/files?owner_id=system", { token: h.admin })).json,
      ),
    ).toEqual(["telemetry-2026-12-10.jsonl.gz.enc"]);

    // stats:read alone no longer decrypts the cold archive either: the
    // bytes are a system file, and only root passes that check.
    const stats = await makeToken(h, h.admin, {
      name: "alice-stats",
      scopes: ["stats:read"],
      owner_id: alice.ownerId,
    });
    expect(
      (await h.call("GET", "/api/telemetry/archives/2026-12-10/download", { token: stats.token }))
        .status,
    ).toBe(404);
    expect(
      (await h.call("GET", "/api/telemetry/archives/2026-12-10/download", { token: h.admin }))
        .status,
    ).toBe(200);
    // Stats themselves stay global, as designed.
    const summary = await h.call("GET", "/api/stats", { token: stats.token });
    expect((summary.json.files as { count: number }).count).toBe(1);
  });
});
