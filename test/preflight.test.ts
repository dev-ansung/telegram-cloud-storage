// Source-side deduplication (issue #7 Phase 2, TECHNICAL.md §8.7):
// digests in, own-owner adoption in the same conditional statement,
// no global existence oracle, deletion races fall back to uploading.

import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto/utils";
import { processDueCleanupJobs } from "../src/storage/cleanup-service";
import { mintLink, redeem, row } from "./guest-helpers";
import { createSession, putParts, setupOwnership, uploadAs } from "./ownership-helpers";
import { utf8 } from "./test-context";

const A = utf8("A".repeat(16));
const B = utf8("B".repeat(16));
const C = utf8("C".repeat(16));
const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
async function claims(...parts: Uint8Array[]) {
  return Promise.all(
    parts.map(async (p, part_number) => ({ part_number, sha256: await sha256Hex(p) })),
  );
}
type H = Awaited<ReturnType<typeof setupOwnership>>["h"];
const preflight = (h: H, token: string, id: string, parts: unknown) =>
  h.call("POST", `/api/uploads/${id}/preflight`, { token, body: { parts } });

describe("preflight (§8.7 Phase 2)", () => {
  it("whole file: every part adopted, no bytes sent, file reads back", async () => {
    const { h, alice } = await setupOwnership();
    await uploadAs(h, alice.token, "one.bin", join(A, B));
    const created = await createSession(h, alice.token, "copy.bin", 32);
    const id = created.json.upload_id as string;
    const res = await preflight(h, alice.token, id, await claims(A, B));
    expect(res.status).toBe(200);
    expect(res.json.adopted_chunks).toEqual([0, 1]);
    expect(res.json.missing_chunks).toEqual([]);
    const done = await h.call("POST", `/api/uploads/${id}/complete`, {
      token: alice.token,
      body: {},
    });
    expect(done.status).toBe(200);
    const got = await h.call("GET", `/api/files/${id}/content`, { token: alice.token });
    expect(got.text).toBe("A".repeat(16) + "B".repeat(16));
    expect((await row(h, "SELECT COUNT(*) AS n FROM physical_chunks"))?.n).toBe(2);
  });

  it("mixed: known parts adopted, new parts stay missing and upload", async () => {
    const { h, alice } = await setupOwnership();
    await uploadAs(h, alice.token, "one.bin", join(A, B));
    const created = await createSession(h, alice.token, "two.bin", 48);
    const id = created.json.upload_id as string;
    const res = await preflight(h, alice.token, id, await claims(B, C, A));
    expect(res.json.adopted_chunks).toEqual([0, 2]);
    expect(res.json.missing_chunks).toEqual([1]);
    await putParts(h, created.json.upload_url as string, id, join(B, C, A));
    expect(
      (await h.call("POST", `/api/uploads/${id}/complete`, { token: alice.token, body: {} }))
        .status,
    ).toBe(200);
  });

  it("cross-owner and root: a known digest adopts and reveals nothing", async () => {
    const { h, alice, bob } = await setupOwnership();
    await uploadAs(h, alice.token, "secret.bin", join(A, B));
    for (const token of [bob.token, h.admin]) {
      const created = await createSession(h, token, "probe.bin", 32);
      const res = await preflight(h, token, created.json.upload_id as string, await claims(A, B));
      expect(res.json.adopted_chunks).toEqual([]);
      expect(res.json.missing_chunks).toEqual([0, 1]);
    }
    // Sending the actual bytes still gets global server-side dedup:
    // proof of possession, not a hash, crosses the boundary.
    const created = await createSession(h, bob.token, "real.bin", 32);
    const parts = await putParts(
      h,
      created.json.upload_url as string,
      created.json.upload_id as string,
      join(A, B),
    );
    expect(parts.every((p) => p.deduplicated === true)).toBe(true);
  });

  it("deletion races: deleted first falls back, adopted first survives cleanup", async () => {
    const { h, alice } = await setupOwnership();
    const one = await uploadAs(h, alice.token, "one.bin", join(A, B));
    // Adopted first: the new reference protects the chunks.
    const keep = await createSession(h, alice.token, "keep.bin", 32);
    const keepId = keep.json.upload_id as string;
    expect(
      (await preflight(h, alice.token, keepId, await claims(A, B))).json.adopted_chunks,
    ).toEqual([0, 1]);
    await h.call("POST", `/api/uploads/${keepId}/complete`, { token: alice.token, body: {} });
    await h.call("DELETE", `/api/files/${one.fileId}`, { token: alice.token });
    await processDueCleanupJobs(h.testEnv.ctx);
    expect((await h.call("GET", `/api/files/${keepId}/content`, { token: alice.token })).text).toBe(
      "A".repeat(16) + "B".repeat(16),
    );

    // Deleted (and cleaned) first: nothing to adopt, upload normally.
    await h.call("DELETE", `/api/files/${keepId}`, { token: alice.token });
    await processDueCleanupJobs(h.testEnv.ctx);
    const fresh = await createSession(h, alice.token, "fresh.bin", 32);
    const res = await preflight(h, alice.token, fresh.json.upload_id as string, await claims(A, B));
    expect(res.json.adopted_chunks).toEqual([]);
    expect(res.json.missing_chunks).toEqual([0, 1]);
  });

  it("guests, pinned uploads, scopes, and malformed claims get nothing", async () => {
    const { h, alice, bob } = await setupOwnership();
    await uploadAs(h, alice.token, "one.bin", join(A, B));
    // A guest session exists, but preflight needs a bearer token; the
    // guest capability is not one, and the guest page never calls it.
    const guest = await redeem(h, (await mintLink(h, alice.token)).invitation, { size: 32 });
    const guestId = guest.json.upload_id as string;
    expect(
      (
        await h.call("POST", `/api/uploads/${guestId}/preflight`, {
          headers: { "X-Guest-Capability": guest.json.guest_capability as string },
          body: { parts: await claims(A, B) },
        })
      ).status,
    ).toBe(401);
    // Pinned sends fresh:
    const pinned = await h.call("POST", "/api/uploads", {
      token: alice.token,
      body: { filename: "pinned.bin", size: 32, channel: "bot-one" },
    });
    const pinnedRes = await preflight(
      h,
      alice.token,
      pinned.json.upload_id as string,
      await claims(A, B),
    );
    expect(pinnedRes.json.adopted_chunks).toEqual([]);

    const created = await createSession(h, alice.token, "x.bin", 32);
    const id = created.json.upload_id as string;
    const reader = await h.scopedToken(["uploads:read"]);
    expect((await preflight(h, reader, id, await claims(A))).status).toBe(403);
    expect((await preflight(h, bob.token, id, await claims(A))).status).toBe(404);
    for (const bad of [
      [{ part_number: 0, sha256: "nope" }],
      [{ part_number: 2, sha256: await sha256Hex(A) }],
      [
        { part_number: 0, sha256: await sha256Hex(A) },
        { part_number: 0, sha256: await sha256Hex(B) },
      ],
      Array.from({ length: 4097 }, (_, i) => ({ part_number: i, sha256: "a".repeat(64) })),
    ]) {
      expect((await preflight(h, alice.token, id, bad)).status).toBe(400);
    }
  });

  it("MCP preflight_upload mirrors REST, scoped", async () => {
    const { h, alice } = await setupOwnership();
    await uploadAs(h, alice.token, "one.bin", join(A, B));
    const created = await createSession(h, alice.token, "copy.bin", 32);
    const { result } = await h.tool(alice.token, "preflight_upload", {
      upload_id: created.json.upload_id,
      parts: await claims(A, B),
    });
    expect(result.structuredContent).toMatchObject({ adopted_chunks: [0, 1], missing_chunks: [] });
  });
});
