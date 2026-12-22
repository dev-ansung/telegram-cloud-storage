// Download aliases (issue #14, §12.5): indirection over the signed
// link, custom public names, fail-closed resolution, owner isolation,
// no recycling, creation limits.

import { describe, expect, it } from "vitest";
import { claimGeneratedAlias } from "../src/storage/share-aliases";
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
import { row } from "./guest-helpers";
import { makeToken, setupOwnership, uploadAs } from "./ownership-helpers";
import { utf8 } from "./test-context";

const future = () => new Date(Date.now() + 600_000).toISOString();
const past = () => new Date(Date.now() - 600_000).toISOString();

describe("generated download aliases (§12.5)", () => {
  it("resolves to the same file and exact expiry as a signed link, repeatedly", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "notes.txt", utf8("memorable bytes!"));
    const { alias, json } = minted(await mintDownloadAlias(h, alice.token, fileId));
    expect(json.url).toBe(`https://storage.example.com/s/${alias}`);
    expect(json.custom).toBe(false);
    // The signed link's own TTL, not a longer alias life.
    const ttl = Date.parse(json.expires_at as string) - Date.now();
    expect(ttl).toBeGreaterThan(900_000 - 10_000);
    expect(ttl).toBeLessThanOrEqual(900_000);

    const resolved = await h.call("GET", `/s/${alias}`);
    expect(resolved.status).toBe(302);
    expect(resolved.headers.get("cache-control")).toBe("no-store");
    expect(resolved.headers.get("referrer-policy")).toBe("no-referrer");
    const location = resolved.headers.get("location") as string;
    expect(location.startsWith(`/transfer/downloads/${fileId}?token=`)).toBe(true);
    // Exact expiry: following the name never renews the link, and the
    // deterministic re-signing makes every resolution identical.
    const capability = new URL(location, "https://x").searchParams.get("token") as string;
    expect(claimsOf(capability).exp).toBe(Date.parse(json.expires_at as string) / 1000);
    expect((await h.call("GET", `/s/${alias}`)).headers.get("location")).toBe(location);
    // A phone that capitalized the first letter still lands.
    expect((await h.call("GET", `/s/${alias.toUpperCase()}`)).status).toBe(302);

    const got = await h.call("GET", location);
    expect(got.status).toBe(200);
    expect(got.text).toBe("memorable bytes!");
    // Range still works, because the signed path is the signed path.
    const range = await h.call("GET", location, { headers: { Range: "bytes=0-3" } });
    expect(range.status).toBe(206);
    expect(range.text).toBe("memo");
    // No capability at rest: the row holds claims, not a bearer secret.
    const stored = await row(h, "SELECT * FROM share_aliases WHERE alias = ?", alias);
    expect(JSON.stringify(stored)).not.toContain(capability);
    expect(stored?.file_id).toBe(fileId);
  });

  it("fails closed with one generic 404: missing, malformed, expired, revoked, wrong type, deleted", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "a.txt", utf8("aaa"));
    const answers: unknown[] = [];
    answers.push(publicAnswer(await h.call("GET", "/s/no-such-name-here")));
    for (const bad of ["ab", "a--b", "-abc", "abc-", "a_b", "a.b", "x".repeat(65)]) {
      answers.push(publicAnswer(await h.call("GET", `/s/${bad}`)));
    }
    const expired = minted(await mintDownloadAlias(h, alice.token, fileId)).alias;
    await sql(h, "UPDATE share_aliases SET expires_at = ? WHERE alias = ?", past(), expired);
    answers.push(publicAnswer(await h.call("GET", `/s/${expired}`)));

    const revoked = minted(await mintDownloadAlias(h, alice.token, fileId)).alias;
    expect((await revoke(h, alice.token, revoked)).status).toBe(200);
    answers.push(publicAnswer(await h.call("GET", `/s/${revoked}`)));

    // Wrong type, both directions: a live name under the other prefix
    // is the same 404 as no name at all.
    const live = minted(await mintDownloadAlias(h, alice.token, fileId)).alias;
    const guest = minted(await mintGuestAlias(h, alice.token)).alias;
    answers.push(publicAnswer(await h.call("GET", `/u/${live}`)));
    answers.push(publicAnswer(await h.call("GET", `/s/${guest}`)));

    // Deleted target: the name dies with the file.
    expect((await h.call("DELETE", `/api/files/${fileId}`, { token: alice.token })).status).toBe(
      202,
    );
    answers.push(publicAnswer(await h.call("GET", `/s/${live}`)));

    for (const answer of answers) expect(answer).toEqual(GENERIC_404);
    // The guest alias itself was never harmed by any of this.
    expect((await h.call("GET", `/u/${guest}`)).status).toBe(302);
  });

  it("revocation stops the name, not a signed URL already issued", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "a.txt", utf8("still here"));
    const { alias } = minted(await mintDownloadAlias(h, alice.token, fileId));
    const location = (await h.call("GET", `/s/${alias}`)).headers.get("location") as string;
    expect((await revoke(h, alice.token, alias)).status).toBe(200);
    expect((await revoke(h, alice.token, alias)).status).toBe(200); // idempotent
    expect(publicAnswer(await h.call("GET", `/s/${alias}`))).toEqual(GENERIC_404);
    // Documented limit (§12.5): the issued capability runs to expiry.
    expect((await h.call("GET", location)).text).toBe("still here");
    const tombstone = await row(h, "SELECT * FROM share_aliases WHERE alias = ?", alias);
    expect(tombstone?.file_id).toBeNull();
    expect(tombstone?.revoked_at).not.toBeNull();
    expect(tombstone?.type).toBe("download");
  });

  it("retries generated collisions with a fresh draw, bounded", async () => {
    const { h, alice } = await setupOwnership();
    await seedAliases(h, alice.ownerId, 1, { expiresAt: future(), prefix: "taken" });
    const target = {
      type: "download" as const,
      owner_id: alice.ownerId,
      file_id: "upl_x",
      file_owner_id: alice.ownerId,
      invitation_id: null,
      max_size: null,
      custom: 0,
      created_at: new Date().toISOString(),
      expires_at: future(),
    };
    const draws = ["taken-0", "taken-0", "fresh-name-1"];
    let at = 0;
    const alias = await claimGeneratedAlias(h.testEnv.ctx, target, () => draws[at++] as string);
    expect(alias).toBe("fresh-name-1");
    await expect(claimGeneratedAlias(h.testEnv.ctx, target, () => "taken-0")).rejects.toThrowError(
      /free link name/,
    );
  });
});

describe("custom download aliases (§12.5)", () => {
  it("requires the explicit public opt-in, then works like any alias", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "trip.txt", utf8("vacation"));
    const refused = await mintDownloadAlias(h, alice.token, fileId, { alias: "vacation-2026" });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.json)).toContain("guessable");
    const { alias, json } = minted(
      await mintDownloadAlias(h, alice.token, fileId, { alias: "Vacation-2026", public: true }),
    );
    expect(alias).toBe("vacation-2026");
    expect(json.custom).toBe(true);
    expect(json.expires_at).toBeNull();
    const published = await h.call("GET", "/s/vacation-2026");
    expect(published.status).toBe(200);
    expect(published.text).toBe("vacation");
    expect(published.headers.get("cache-control")).toBe("public, max-age=86400");
    for (const bad of ["api", "dashboard", "a--b", "ab", "-abc"]) {
      const res = await mintDownloadAlias(h, alice.token, fileId, { alias: bad, public: true });
      expect(res.status, bad).toBe(400);
    }
  });

  it("409s live, concurrent, expired, and revoked names alike — never recycled", async () => {
    const { h, alice, bob } = await setupOwnership();
    const one = await uploadAs(h, alice.token, "one.txt", utf8("one"));
    const two = await uploadAs(h, bob.token, "two.txt", utf8("two"));
    // Concurrent claim of one name by two owners: exactly one wins.
    const [a, b] = await Promise.all([
      mintDownloadAlias(h, alice.token, one.fileId, { alias: "shared-name", public: true }),
      mintDownloadAlias(h, bob.token, two.fileId, { alias: "shared-name", public: true }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const winner = a.status === 201 ? "one" : "two";
    expect((await h.call("GET", "/s/shared-name")).text).toBe(winner);

    // Globally unique across types, and tombstones keep the name: an
    // old URL can never reach unrelated content.
    minted(
      await mintDownloadAlias(h, alice.token, one.fileId, { alias: "old-link", public: true }),
    );
    expect((await revoke(h, alice.token, "old-link")).status).toBe(200);
    const recycled = await mintDownloadAlias(h, bob.token, two.fileId, {
      alias: "old-link",
      public: true,
    });
    expect(recycled.status).toBe(409);
    minted(
      await mintDownloadAlias(h, alice.token, one.fileId, { alias: "gone-soon", public: true }),
    );
    await sql(h, "UPDATE share_aliases SET expires_at = ? WHERE alias = 'gone-soon'", past());
    expect(
      (await mintDownloadAlias(h, bob.token, two.fileId, { alias: "gone-soon", public: true }))
        .status,
    ).toBe(409);
    // 409 says taken, never whose, live or dead.
    expect(JSON.stringify(recycled.json)).not.toContain("revoked");
  });
});

describe("alias authorization and limits (§12.5)", () => {
  it("isolates owners on mint and revoke; root and the file owner can revoke", async () => {
    const { h, alice, bob } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "a.txt", utf8("alice"));
    expect((await mintDownloadAlias(h, bob.token, fileId)).status).toBe(404);
    expect((await mintDownloadAlias(h, alice.token, "upl_missing")).status).toBe(404);
    const readOnly = await h.scopedToken(["files:read"]);
    expect((await mintDownloadAlias(h, readOnly, fileId)).status).toBe(403);
    expect((await h.call("POST", `/api/files/${fileId}/share-alias`, { body: {} })).status).toBe(
      401,
    );

    const { alias } = minted(await mintDownloadAlias(h, alice.token, fileId));
    expect((await revoke(h, bob.token, alias)).status).toBe(404);
    expect((await h.call("GET", `/s/${alias}`)).status).toBe(302); // unharmed
    // A read-only token of the same owner revokes nothing.
    const aliceRead = await makeToken(h, h.admin, {
      name: "alice-read",
      scopes: ["files:read"],
      owner_name: "Alice",
    });
    expect((await revoke(h, aliceRead.token, alias)).status).toBe(403);
    // Root minted for Alice's file: Alice can still kill the name.
    const rootMinted = minted(await mintDownloadAlias(h, h.admin, fileId)).alias;
    expect((await revoke(h, alice.token, rootMinted)).status).toBe(200);
    expect((await revoke(h, h.admin, alias)).status).toBe(200);
  });

  it("bounds active aliases and daily creation per owner, in the insert", async () => {
    const { h, alice, bob } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "a.txt", utf8("alice"));
    await seedAliases(h, alice.ownerId, 50, { expiresAt: future(), prefix: "active" });
    expect((await mintDownloadAlias(h, alice.token, fileId)).status).toBe(429);
    // Published names have their own, larger pool.
    expect(
      (await mintDownloadAlias(h, alice.token, fileId, { alias: "one-more", public: true })).status,
    ).toBe(201);
    expect((await mintGuestAlias(h, alice.token)).status).toBe(429);
    // Another owner is untouched; expiry frees the active cap.
    expect((await mintGuestAlias(h, bob.token)).status).toBe(201);
    await sql(
      h,
      "UPDATE share_aliases SET expires_at = ? WHERE owner_id = ?",
      past(),
      alice.ownerId,
    );
    expect((await mintDownloadAlias(h, alice.token, fileId)).status).toBe(201);
  });

  it("bounds tombstone growth: 200 creations a day, then 429", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "a.txt", utf8("alice"));
    await seedAliases(h, alice.ownerId, 200, { expiresAt: past(), prefix: "today" });
    expect((await mintDownloadAlias(h, alice.token, fileId)).status).toBe(429);
    // Yesterday's tombstones do not count against today.
    await sql(
      h,
      "UPDATE share_aliases SET created_at = ? WHERE owner_id = ?",
      new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
      alice.ownerId,
    );
    expect((await mintDownloadAlias(h, alice.token, fileId)).status).toBe(201);
  });
});
