// Ownership over REST (migration 0006): own-owner listing for everyone,
// owner-or-root direct access with 404 (never 403) for anyone else,
// system files root-only, shareable signed links, files:read without
// bytes, and the token/admin owner contracts the dashboard builds on.

import { describe, expect, it } from "vitest";
import { acceptPart, completeUpload, createUpload } from "../src/storage/upload-service";
import { listedNames, makeToken, setupOwnership, uploadAs } from "./ownership-helpers";
import { utf8 } from "./test-context";

const A = utf8("A".repeat(16));
const B = utf8("B".repeat(16));
const C = utf8("C".repeat(16));
const D = utf8("D".repeat(16));

/** A system file, the way cron makes one: no actor on the context. */
async function systemFile(h: Awaited<ReturnType<typeof setupOwnership>>["h"]) {
  const ctx = h.testEnv.ctx;
  expect(ctx.actor).toBeNull();
  const info = await createUpload(ctx, { filename: "system.enc", size: D.length });
  await acceptPart(ctx, info.upload_id, 0, D);
  return (await completeUpload(ctx, info.upload_id)).file_id;
}

describe("file ownership", () => {
  it("hides another owner's file completely: list, read, bytes, sign, delete", async () => {
    const { h, alice, bob } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "alice.bin", A);
    await uploadAs(h, bob.token, "bob.bin", B);

    expect(listedNames((await h.call("GET", "/api/files", { token: bob.token })).json)).toEqual([
      "bob.bin",
    ]);
    // 404, not 403: Bob cannot even confirm Alice's ID exists, and the
    // body is the same one a made-up ID gets.
    const missing = await h.call("GET", "/api/files/upl_nope", { token: bob.token });
    for (const [method, path] of [
      ["GET", `/api/files/${fileId}`],
      ["GET", `/api/files/${fileId}/content`],
      ["HEAD", `/api/files/${fileId}/content`],
      ["POST", `/api/files/${fileId}/download-url`],
      ["DELETE", `/api/files/${fileId}`],
    ] as const) {
      const res = await h.call(method, path, { token: bob.token });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect((res.json.error as { code: string }).code).toBe(
        (missing.json.error as { code: string }).code,
      );
    }
    // Untouched, and Alice's second token (same owner) sees it fine.
    const second = await makeToken(h, h.admin, {
      name: "alice-agent",
      preset: "files",
      owner_id: alice.ownerId,
    });
    expect((await h.call("GET", `/api/files/${fileId}`, { token: second.token })).status).toBe(200);
    expect(listedNames((await h.call("GET", "/api/files", { token: second.token })).json)).toEqual([
      "alice.bin",
    ]);
  });

  it("lists root's own owner only, but lets root reach and see everything else", async () => {
    const { h, alice, bob } = await setupOwnership();
    const hers = await uploadAs(h, alice.token, "alice.bin", A);
    const his = await uploadAs(h, bob.token, "bob.bin", B);
    await uploadAs(h, h.admin, "root.bin", C);
    const system = await systemFile(h);

    expect(listedNames((await h.call("GET", "/api/files", { token: h.admin })).json)).toEqual([
      "root.bin",
    ]);
    for (const id of [hers.fileId, his.fileId, system]) {
      expect((await h.call("GET", `/api/files/${id}`, { token: h.admin })).status).toBe(200);
      expect((await h.call("GET", `/api/files/${id}/content`, { token: h.admin })).status).toBe(
        200,
      );
      expect(
        (await h.call("POST", `/api/files/${id}/download-url`, { token: h.admin, body: {} }))
          .status,
      ).toBe(200);
    }

    const all = await h.call("GET", "/api/admin/files?page_size=100", { token: h.admin });
    expect(all.json.total).toBe(4);
    const rows = all.json.files as Array<Record<string, unknown>>;
    const byName = new Map(rows.map((r) => [r.filename as string, r]));
    expect(byName.get("alice.bin")).toMatchObject({
      owner_id: alice.ownerId,
      owner_name: "Alice",
    });
    expect(byName.get("root.bin")).toMatchObject({
      owner_id: "owner_default",
      owner_name: "Default",
    });
    expect(byName.get("system.enc")).toMatchObject({ owner_id: null, owner_name: null });

    const only = async (filter: string) =>
      listedNames(
        (await h.call("GET", `/api/admin/files?owner_id=${filter}`, { token: h.admin })).json,
      );
    expect(await only(alice.ownerId)).toEqual(["alice.bin"]);
    expect(await only("system")).toEqual(["system.enc"]);
    expect(await only("own_nope")).toEqual([]);
    expect(await only("")).toHaveLength(4);

    const meta = await h.call("GET", `/api/files/${hers.fileId}/metadata`, { token: h.admin });
    expect(meta.json).toMatchObject({ owner_id: alice.ownerId, owner_name: "Alice" });
    const sysMeta = await h.call("GET", `/api/files/${system}/metadata`, { token: h.admin });
    expect(sysMeta.json).toMatchObject({ owner_id: null, owner_name: null });

    // Root can also delete across owners.
    expect((await h.call("DELETE", `/api/files/${his.fileId}`, { token: h.admin })).status).toBe(
      202,
    );
  });

  it("keeps system files root-only and cleanup jobs owner-or-root", async () => {
    const { h, alice, bob } = await setupOwnership();
    const system = await systemFile(h);
    for (const [method, path] of [
      ["GET", `/api/files/${system}`],
      ["GET", `/api/files/${system}/content`],
      ["POST", `/api/files/${system}/download-url`],
      ["DELETE", `/api/files/${system}`],
    ] as const) {
      expect((await h.call(method, path, { token: alice.token })).status).toBe(404);
    }
    expect(listedNames((await h.call("GET", "/api/files", { token: alice.token })).json)).toEqual(
      [],
    );

    const { fileId } = await uploadAs(h, alice.token, "gone.bin", A);
    const deleted = await h.call("DELETE", `/api/files/${fileId}`, { token: alice.token });
    const job = deleted.json.cleanup_job_id as string;
    expect((await h.call("GET", `/api/cleanup-jobs/${job}`, { token: alice.token })).status).toBe(
      200,
    );
    expect((await h.call("GET", `/api/cleanup-jobs/${job}`, { token: bob.token })).status).toBe(
      404,
    );
    expect((await h.call("GET", `/api/cleanup-jobs/${job}`, { token: h.admin })).status).toBe(200);
    // A deleted file of Alice's is still a 404 for Bob, never a 409.
    expect((await h.call("DELETE", `/api/files/${fileId}`, { token: bob.token })).status).toBe(404);
    // System cleanup: root deletes the archive, Alice cannot see the job.
    const sysJob = (await h.call("DELETE", `/api/files/${system}`, { token: h.admin })).json
      .cleanup_job_id as string;
    expect(
      (await h.call("GET", `/api/cleanup-jobs/${sysJob}`, { token: alice.token })).status,
    ).toBe(404);
    expect((await h.call("GET", `/api/cleanup-jobs/${sysJob}`, { token: h.admin })).status).toBe(
      200,
    );
  });

  it("checks ownership when minting a signed link, not when using it", async () => {
    const { h, alice, bob } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "shared.bin", A);
    expect(
      (await h.call("POST", `/api/files/${fileId}/download-url`, { token: bob.token, body: {} }))
        .status,
    ).toBe(404);
    const minted = await h.call("POST", `/api/files/${fileId}/download-url`, {
      token: alice.token,
      body: {},
    });
    const url = new URL(minted.json.download_url as string);
    const anonymous = await h.call("GET", `${url.pathname}${url.search}`);
    expect(anonymous.status).toBe(200);
    expect(anonymous.text).toBe("A".repeat(16));
    // Even presenting Bob's token changes nothing: the link is the grant.
    expect((await h.call("GET", `${url.pathname}${url.search}`, { token: bob.token })).status).toBe(
      200,
    );
  });

  it("gives files:read metadata but no bytes", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "alice.bin", A);
    const reader = await makeToken(h, h.admin, {
      name: "alice-reader",
      scopes: ["files:read"],
      owner_id: alice.ownerId,
    });
    expect((await h.call("GET", `/api/files/${fileId}`, { token: reader.token })).status).toBe(200);
    expect(listedNames((await h.call("GET", "/api/files", { token: reader.token })).json)).toEqual([
      "alice.bin",
    ]);
    expect(
      (await h.call("GET", `/api/files/${fileId}/content`, { token: reader.token })).status,
    ).toBe(403);
    expect(
      (await h.call("POST", `/api/files/${fileId}/download-url`, { token: reader.token, body: {} }))
        .status,
    ).toBe(403);
    // The read_only preset carries files:download, so it still downloads.
    const preset = await makeToken(h, h.admin, {
      name: "alice-preset",
      preset: "read_only",
      owner_id: alice.ownerId,
    });
    expect(
      (await h.call("GET", `/api/files/${fileId}/content`, { token: preset.token })).status,
    ).toBe(200);
  });
});

describe("token owners", () => {
  it("resolves owner_id, owner_name, reuse, and the caller's owner", async () => {
    const { h, alice } = await setupOwnership();
    // Neither field: the caller's owner, even when the caller is a root
    // token of a non-default owner.
    const aliceRoot = await makeToken(h, h.admin, {
      name: "alice-admin",
      preset: "admin",
      owner_id: alice.ownerId,
    });
    const inherited = await makeToken(h, aliceRoot.token, { name: "alice-mcp", preset: "files" });
    expect(inherited).toMatchObject({ ownerId: alice.ownerId, ownerName: "Alice" });
    const defaults = await makeToken(h, h.admin, { name: "phone", preset: "files" });
    expect(defaults).toMatchObject({ ownerId: "owner_default", ownerName: "Default" });

    // A name reuses its owner whatever the capitalisation, trimmed.
    const reused = await makeToken(h, h.admin, {
      name: "alice-2",
      preset: "files",
      owner_name: "  aLiCe ",
    });
    expect(reused).toMatchObject({ ownerId: alice.ownerId, ownerName: "Alice" });
    const created = await makeToken(h, h.admin, {
      name: "carol",
      preset: "files",
      owner_name: "Carol",
    });
    expect(created.ownerId).not.toBe(alice.ownerId);

    const bad = (body: Record<string, unknown>) =>
      h.call("POST", "/api/tokens", {
        token: h.admin,
        body: { name: "x", preset: "files", ...body },
      });
    expect((await bad({ owner_id: "own_nope" })).status).toBe(400);
    expect((await bad({ owner_id: 7 })).status).toBe(400);
    expect((await bad({ owner_name: "y".repeat(129) })).status).toBe(400);
    expect((await bad({ owner_id: alice.ownerId, owner_name: "Carol" })).status).toBe(400);
    // Both fields agreeing, and empty strings meaning absent, are fine.
    expect((await bad({ owner_id: alice.ownerId, owner_name: "alice" })).json.owner_id).toBe(
      alice.ownerId,
    );
    expect((await bad({ owner_id: "", owner_name: "" })).json.owner_id).toBe("owner_default");
    // A rejected token creates no owner on its way out.
    const ghost = await h.call("POST", "/api/tokens", {
      token: h.admin,
      body: { name: "", preset: "files", owner_name: "Ghost" },
    });
    expect(ghost.status).toBe(400);

    const me = await h.call("GET", "/api/me", { token: alice.token });
    expect(me.json).toMatchObject({ owner_id: alice.ownerId, owner_name: "Alice" });
    const list = await h.call("GET", "/api/tokens", { token: h.admin });
    expect(list.json.owners).toEqual([
      { id: "owner_default", name: "Default" },
      { id: alice.ownerId, name: "Alice" },
      { id: expect.any(String), name: "Bob" },
      { id: created.ownerId, name: "Carol" },
    ]);
    for (const row of list.json.tokens as Array<Record<string, unknown>>) {
      expect(typeof row.owner_id).toBe("string");
      expect(typeof row.owner_name).toBe("string");
    }
    const hers = (list.json.tokens as Array<Record<string, unknown>>).find(
      (t) => t.name === "alice-phone",
    );
    expect(hers).toMatchObject({ owner_id: alice.ownerId, owner_name: "Alice" });
  });

  it("keeps a non-default root listing its own files while reaching all", async () => {
    const { h, alice, bob } = await setupOwnership();
    const aliceRoot = await makeToken(h, h.admin, {
      name: "alice-admin",
      preset: "admin",
      owner_id: alice.ownerId,
    });
    await uploadAs(h, alice.token, "alice.bin", A);
    const his = await uploadAs(h, bob.token, "bob.bin", B);
    expect(
      listedNames((await h.call("GET", "/api/files", { token: aliceRoot.token })).json),
    ).toEqual(["alice.bin"]);
    expect(
      (await h.call("GET", `/api/files/${his.fileId}`, { token: aliceRoot.token })).status,
    ).toBe(200);
    expect((await h.call("GET", "/api/admin/files", { token: aliceRoot.token })).json.total).toBe(
      2,
    );
  });
});
