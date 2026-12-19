// Resume integrity and sharing hardening (TECHNICAL.md §8.5, §12.4):
// an interrupted upload resumed with a different file of identical
// metadata must be refused before any missing part is sent, on both
// browser paths (they share resumeMismatch); redemption retention
// drains bounded; the guest secret prunes and refuses blocked storage.

import { describe, expect, it } from "vitest";
import { deleteExpiredRedemptions } from "../src/db/guest-redemptions";
import { type SecretStorage, guestSecret, pruneGuestSecrets } from "../web/src/lib/guest-secret";
import { type ResumableStatus, resumeMismatch } from "../web/src/lib/resume-verify";
import { guestCall, mintLink, redeem, row } from "./guest-helpers";
import { createSession, putParts, setupOwnership } from "./ownership-helpers";
import { utf8 } from "./test-context";

const ORIGINAL = utf8("0123456789abcdef0123456789abcdef01234567"); // 40 bytes, 3 parts
const IMPOSTOR = utf8("X123456789abcdef0123456789abcdef01234567"); // same size, part 0 differs

function fileOf(bytes: Uint8Array, name = "guest.txt"): File {
  return new File([bytes as Uint8Array<ArrayBuffer>], name, { type: "text/plain" });
}

function statusOf(json: Record<string, unknown>): ResumableStatus {
  return json as unknown as ResumableStatus;
}

async function putOne(
  h: Awaited<ReturnType<typeof setupOwnership>>["h"],
  uploadUrl: string,
  uploadId: string,
  part: number,
  data: Uint8Array,
) {
  const cap = new URL(uploadUrl).searchParams.get("token") ?? "";
  const res = await h.call("PUT", `/transfer/uploads/${uploadId}/${part}?token=${cap}`, {
    rawBody: data.slice(part * 16, part * 16 + 16),
  });
  expect(res.status).toBe(200);
}

describe("resume integrity (§8.5)", () => {
  it("guest: wrong file with identical metadata is refused, same file resumes", async () => {
    const { h, alice } = await setupOwnership();
    const { invitation } = await mintLink(h, alice.token);
    const first = await redeem(h, invitation, { size: ORIGINAL.length });
    const id = first.json.upload_id as string;
    await putOne(h, first.json.upload_url as string, id, 0, ORIGINAL);

    // Reopening the link: same name/type/size passes the fingerprint,
    // and the session carries only its own accepted-part digest.
    const again = await redeem(h, invitation, { size: IMPOSTOR.length });
    expect(again.status).toBe(201);
    expect(again.json.accepted_parts).toHaveLength(1);
    expect(await resumeMismatch(fileOf(IMPOSTOR), statusOf(again.json))).toMatch(
      /not the file this upload started with/,
    );
    // Nothing was sent or published for the impostor.
    expect((await row(h, "SELECT COUNT(*) AS n FROM upload_parts"))?.n).toBe(1);
    expect((await row(h, "SELECT COUNT(*) AS n FROM files"))?.n).toBe(0);

    expect(await resumeMismatch(fileOf(ORIGINAL), statusOf(again.json))).toBeNull();
    await putParts(h, again.json.upload_url as string, id, ORIGINAL);
    const done = await guestCall(
      h,
      "POST",
      `/api/guest/uploads/${id}/complete`,
      again.json.guest_capability as string,
    );
    expect(done.status).toBe(200);

    // Completed-session retry: the impostor is not reported delivered.
    const retry = await redeem(h, invitation, { size: IMPOSTOR.length });
    expect(retry.json.status).toBe("completed");
    expect(retry.json.accepted_parts).toHaveLength(3);
    expect(await resumeMismatch(fileOf(IMPOSTOR), statusOf(retry.json))).toMatch(/not the file/);
    expect(await resumeMismatch(fileOf(ORIGINAL), statusOf(retry.json))).toBeNull();
  });

  it("authenticated: status digests refuse the wrong file, own session only", async () => {
    const { h, alice, bob } = await setupOwnership();
    const created = await createSession(h, alice.token, "guest.txt", ORIGINAL.length);
    const id = created.json.upload_id as string;
    await putOne(h, created.json.upload_url as string, id, 0, ORIGINAL);
    const status = await h.call("GET", `/api/uploads/${id}`, { token: alice.token });
    expect(status.json.accepted_parts).toEqual([
      { part_number: 0, size_bytes: 16, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
    expect(await resumeMismatch(fileOf(IMPOSTOR), statusOf(status.json))).toMatch(/not the file/);
    expect(await resumeMismatch(fileOf(ORIGINAL), statusOf(status.json))).toBeNull();
    // Another owner learns nothing at all.
    expect((await h.call("GET", `/api/uploads/${id}`, { token: bob.token })).status).toBe(404);
  });

  it("hashes one chunk at a time and refuses unverifiable parts", async () => {
    const slices: number[] = [];
    const bytes = new Uint8Array(64).fill(7);
    const blob = new Blob([bytes]);
    const watched = {
      size: blob.size,
      slice: (a?: number, b?: number) => {
        const s = blob.slice(a, b);
        slices.push(s.size);
        return s;
      },
    } as Blob;
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice(0, 16)))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const parts = [0, 1, 2, 3].map((part_number) => ({
      part_number,
      size_bytes: 16,
      sha256: digest,
    }));
    expect(
      await resumeMismatch(watched, {
        chunk_size: 16,
        uploaded_chunks: [0, 1, 2, 3],
        accepted_parts: parts,
      }),
    ).toBeNull();
    expect(slices).toEqual([16, 16, 16, 16]); // never the whole file
    expect(
      await resumeMismatch(blob, { chunk_size: 16, uploaded_chunks: [0], accepted_parts: [] }),
    ).toMatch(/cannot be verified/);
    expect(await resumeMismatch(blob, { chunk_size: 16, uploaded_chunks: [] })).toBeNull();
  });
});

describe("redemption retention and guest secret (§12.4)", () => {
  it("drains a backlog bounded per run, live sessions kept", async () => {
    const { h, alice } = await setupOwnership();
    const live = await redeem(h, (await mintLink(h, alice.token)).invitation);
    expect(live.status).toBe(201);
    for (let i = 0; i < 5; i++) {
      await h.testEnv.db
        .prepare(
          `INSERT INTO upload_invitations (id, owner_id, upload_id, guest_secret_hash,
             request_fingerprint, created_at, expires_at) VALUES (?, ?, ?, 'h', 'f', ?, ?)`,
        )
        .bind(
          `inv_old_${i}`,
          alice.ownerId,
          `upl_gone_${i}`,
          "2000-01-01T00:00:00.000Z",
          `2000-01-0${i + 1}T00:00:00.000Z`,
        )
        .run();
    }
    await h.testEnv.db
      .prepare(
        "UPDATE upload_invitations SET expires_at='1999-01-01T00:00:00.000Z' WHERE id NOT LIKE 'inv_old%'",
      )
      .run();
    const now = new Date().toISOString();
    expect(await deleteExpiredRedemptions(h.testEnv.db, now, 2)).toBe(2);
    expect(await deleteExpiredRedemptions(h.testEnv.db, now, 2)).toBe(2);
    expect(await deleteExpiredRedemptions(h.testEnv.db, now, 2)).toBe(1);
    expect(await deleteExpiredRedemptions(h.testEnv.db, now, 2)).toBe(0);
    // The live session's row survived every run.
    expect((await row(h, "SELECT COUNT(*) AS n FROM upload_invitations"))?.n).toBe(1);
  });

  it("secret persists across reload, prunes expired, refuses blocked storage", () => {
    const map = new Map<string, string>();
    const storage: SecretStorage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => void map.set(k, v),
      removeItem: (k) => void map.delete(k),
      key: (i) => [...map.keys()][i] ?? null,
      get length() {
        return map.size;
      },
    };
    const now = 1_700_000_000_000;
    const secret = guestSecret(storage, "inv_a", now + 900_000, now);
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(guestSecret(storage, "inv_a", now + 900_000, now + 60_000)).toBe(secret); // reload
    map.set("tcs-guest:inv_dead", JSON.stringify({ secret: "x".repeat(43), keep_until: now - 1 }));
    map.set("tcs-guest:inv_legacy", "y".repeat(43));
    map.set("unrelated", "keep");
    pruneGuestSecrets(storage, now);
    expect(map.has("tcs-guest:inv_dead")).toBe(false);
    expect(map.has("tcs-guest:inv_a")).toBe(true);
    expect(map.get("unrelated")).toBe("keep");
    expect(JSON.parse(map.get("tcs-guest:inv_legacy") ?? "{}").keep_until).toBeGreaterThan(now);
    // Still there through the whole recovery window, gone after it.
    pruneGuestSecrets(storage, now + 3 * 24 * 3600 * 1000);
    expect(map.has("tcs-guest:inv_a")).toBe(true);
    pruneGuestSecrets(storage, now + 5 * 24 * 3600 * 1000);
    expect(map.has("tcs-guest:inv_a")).toBe(false);

    const denied: SecretStorage = {
      ...storage,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(() => guestSecret(denied, "inv_b", undefined, now)).toThrow(/link has not been used/);
    const amnesiac: SecretStorage = { ...storage, setItem: () => {}, getItem: () => null };
    expect(() => guestSecret(amnesiac, "inv_c", undefined, now)).toThrow(/blocking site storage/);
  });
});
