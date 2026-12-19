// Guest-upload aliases, telemetry, and retention (issue #14, §12.5):
// one invitation identity however often the name resolves, the §12.4
// redemption guarantees intact, no alias in telemetry, bounded cron.

import { describe, expect, it } from "vitest";
import { clearExpiredAliases } from "../src/db/share-aliases";
import {
  GENERIC_404,
  claimsOf,
  mintDownloadAlias,
  mintGuestAlias,
  minted,
  publicAnswer,
  revoke,
  seedAliases,
  sql,
} from "./alias-helpers";
import { SECRET_B, redeem, row } from "./guest-helpers";
import { setupOwnership, uploadAs } from "./ownership-helpers";
import { utf8 } from "./test-context";

const past = () => new Date(Date.now() - 600_000).toISOString();

/** Resolve a guest alias the way a browser would; returns the invitation. */
async function invitationOf(
  h: Awaited<ReturnType<typeof setupOwnership>>["h"],
  alias: string,
): Promise<{ location: string; invitation: string }> {
  const res = await h.call("GET", `/u/${alias}`);
  expect(res.status).toBe(302);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  const location = res.headers.get("location") as string;
  // Fragment transport preserved: never a query string.
  expect(location.startsWith("/request#")).toBe(true);
  expect(location).not.toContain("?");
  return { location, invitation: location.slice("/request#".length) };
}

describe("guest aliases (§12.5)", () => {
  it("repeated resolution is the identical invitation, same expiry and allowance", async () => {
    const { h, alice } = await setupOwnership();
    const { alias, json } = minted(await mintGuestAlias(h, alice.token));
    expect(json.url).toBe(`https://storage.example.com/u/${alias}`);
    expect(json.max_size_bytes).toBe(1024 * 1024); // 1 GiB clamped to the test MAX_FILE_SIZE
    const first = await invitationOf(h, alias);
    const second = await invitationOf(h, alias);
    expect(second.location).toBe(first.location);
    const claims = claimsOf(first.invitation);
    expect(claims.scope).toBe("upload:invite");
    expect(claims.owner).toBe(alice.ownerId);
    expect(claims.exp).toBe(Date.parse(json.expires_at as string) / 1000);
    const ttl = Date.parse(json.expires_at as string) - Date.now();
    expect(ttl).toBeGreaterThan(900_000 - 10_000);
    expect(ttl).toBeLessThanOrEqual(900_000);
    // Claims at rest, never the capability.
    const stored = await row(h, "SELECT * FROM share_aliases WHERE alias = ?", alias);
    expect(JSON.stringify(stored)).not.toContain(first.invitation);
    expect(stored?.invitation_id).toBe(claims.sub);
  });

  it("concurrent redemption through the name keeps every §12.4 guarantee", async () => {
    const { h, alice, bob } = await setupOwnership();
    const { alias } = minted(await mintGuestAlias(h, alice.token));
    const { invitation } = await invitationOf(h, alias);
    // Two browsers, one name: first redemption wins, the second learns
    // nothing — exactly the signed link's race.
    const [a, b] = await Promise.all([
      redeem(h, invitation),
      redeem(h, invitation, { secret: SECRET_B }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const winner = a.status === 201 ? a : b;
    // Resolving again recovers the same invitation, and the winner's
    // browser recovers the same session through it.
    const again = await invitationOf(h, alias);
    expect(again.invitation).toBe(invitation);
    const secret = a.status === 201 ? undefined : SECRET_B;
    const recovered = await redeem(h, again.invitation, { secret });
    expect(recovered.status).toBe(201);
    expect(recovered.json.upload_id).toBe(winner.json.upload_id);
    const rows = await h.testEnv.db.prepare("SELECT * FROM upload_invitations").all();
    expect(rows.results).toHaveLength(1);
    // The session belongs to the issuing owner, nobody else.
    const session = await row(
      h,
      "SELECT * FROM upload_sessions WHERE id = ?",
      winner.json.upload_id,
    );
    expect(session?.owner_id).toBe(alice.ownerId);
    expect(session?.owner_id).not.toBe(bob.ownerId);
  });

  it("refuses chosen names and under-scoped tokens; no owner impersonation", async () => {
    const { h, alice, bob } = await setupOwnership();
    const custom = await mintGuestAlias(h, alice.token, { alias: "send-me-files", public: true });
    expect(custom.status).toBe(400);
    expect(JSON.stringify(custom.json)).toContain("chosen names");
    const createOnly = await h.scopedToken(["uploads:create"]);
    expect((await mintGuestAlias(h, createOnly)).status).toBe(403);
    expect((await h.call("POST", "/api/upload-invitations/alias", { body: {} })).status).toBe(401);
    // An owner field in the body is ignored: the caller's owner it is.
    const { alias } = minted(await mintGuestAlias(h, alice.token, { owner_id: bob.ownerId }));
    const { invitation } = await invitationOf(h, alias);
    expect(claimsOf(invitation).owner).toBe(alice.ownerId);
    // Root mints for its own owner like everyone else.
    const rootAlias = minted(await mintGuestAlias(h, h.admin)).alias;
    const stored = await row(h, "SELECT * FROM share_aliases WHERE alias = ?", rootAlias);
    expect(stored?.owner_id).not.toBe(alice.ownerId);
  });

  it("expired and revoked guest names fail closed; a redeemed session lives on", async () => {
    const { h, alice } = await setupOwnership();
    const expired = minted(await mintGuestAlias(h, alice.token)).alias;
    await sql(h, "UPDATE share_aliases SET expires_at = ? WHERE alias = ?", past(), expired);
    expect(publicAnswer(await h.call("GET", `/u/${expired}`))).toEqual(GENERIC_404);

    const { alias } = minted(await mintGuestAlias(h, alice.token));
    const { invitation } = await invitationOf(h, alias);
    const session = await redeem(h, invitation);
    expect(session.status).toBe(201);
    expect((await revoke(h, alice.token, alias)).status).toBe(200);
    expect(publicAnswer(await h.call("GET", `/u/${alias}`))).toEqual(GENERIC_404);
    // Documented limit: revoking the name does not cancel the session
    // already redeemed through it.
    const status = await h.call("GET", `/api/guest/uploads/${session.json.upload_id}`, {
      headers: { "X-Guest-Capability": session.json.guest_capability as string },
    });
    expect(status.status).toBe(200);
  });

  it("no alias or capability reaches telemetry; guessing writes no rows", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "a.txt", utf8("quiet"));
    const download = minted(await mintDownloadAlias(h, alice.token, fileId)).alias;
    const guest = minted(await mintGuestAlias(h, alice.token)).alias;
    const location = (await h.call("GET", `/s/${download}`)).headers.get("location") as string;
    const { invitation } = await invitationOf(h, guest);
    await revoke(h, alice.token, download);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = (await h.testEnv.db
      .prepare("SELECT COUNT(*) AS n FROM telemetry_events")
      .first()) as {
      n: number;
    };
    for (let i = 0; i < 5; i++) await h.call("GET", `/s/guessed-name-${i}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const events = await h.testEnv.db.prepare("SELECT * FROM telemetry_events").all();
    // Unauthenticated 404s are scanner noise (§17): five guesses, no rows.
    expect(events.results.length).toBe(before.n);
    const dump = JSON.stringify(events.results);
    expect(dump).toContain("GET /s/:alias");
    expect(dump).toContain("GET /u/:alias");
    for (const secret of [download, guest, invitation, location.split("token=")[1] as string]) {
      expect(dump).not.toContain(secret);
    }
  });

  it("cron clears expired targets in bounded batches and keeps tombstones", async () => {
    const { h, alice } = await setupOwnership();
    await seedAliases(h, alice.ownerId, 7, { expiresAt: past(), prefix: "dead" });
    const live = minted(await mintGuestAlias(h, alice.token)).alias;
    const now = new Date().toISOString();
    expect(await clearExpiredAliases(h.testEnv.db, now, 3)).toBe(3);
    expect(await clearExpiredAliases(h.testEnv.db, now, 3)).toBe(3);
    expect(await clearExpiredAliases(h.testEnv.db, now, 3)).toBe(1);
    expect(await clearExpiredAliases(h.testEnv.db, now, 3)).toBe(0);
    // Tombstones stay, targets gone, the live alias untouched.
    const tombstones = await h.testEnv.db
      .prepare("SELECT * FROM share_aliases WHERE alias LIKE 'dead-%'")
      .all<Record<string, unknown>>();
    expect(tombstones.results).toHaveLength(7);
    for (const t of tombstones.results) {
      expect(t.file_id).toBeNull();
      expect(t.type).toBe("download");
      expect(t.owner_id).toBe(alice.ownerId);
    }
    expect((await h.call("GET", `/u/${live}`)).status).toBe(302);
    // A cleared name is still taken, forever.
    const { fileId } = await uploadAs(h, alice.token, "a.txt", utf8("x"));
    expect(
      (await mintDownloadAlias(h, alice.token, fileId, { alias: "dead-0", public: true })).status,
    ).toBe(409);
  });
});
