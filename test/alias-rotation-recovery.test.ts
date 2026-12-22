// Issue #14 final-review gates (§12.4, §12.5): signing-secret
// rotation revokes short links like every signed link, the resolver
// treats names as opaque across naming schemes, and a redeemed guest
// recovers from this browser's local state after the invitation and
// its short link have both expired.

import { describe, expect, it } from "vitest";
import { signingKeyGeneration } from "../src/auth/signing";
import { redeemInvitation } from "../src/storage/guest-upload";
import {
  claimGeneratedAlias,
  mintGuestAlias,
  resolveGuestAlias,
} from "../src/storage/share-aliases";
import { acceptPart, completeUpload } from "../src/storage/upload-service";
import {
  clearGuestRecovery,
  listGuestRecovery,
  saveGuestRecovery,
} from "../web/src/lib/guest-recovery";
import type { SecretStorage } from "../web/src/lib/guest-secret";
import {
  GENERIC_404,
  claimsOf,
  mintDownloadAlias,
  mintGuestAlias as mintGuestAliasHttp,
  minted,
  publicAnswer,
  sql,
} from "./alias-helpers";
import { SECRET_A, SECRET_B, row } from "./guest-helpers";
import { setupOwnership, uploadAs } from "./ownership-helpers";
import { makeTestChannel, makeTestEnv, utf8 } from "./test-context";

const OLD_SECRET = "test-signing-secret-0123456789abcdef";
const NEW_SECRET = "rotated-signing-secret-0123456789abcdef";

function fakeStorage(): SecretStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}

describe("signing-secret rotation (§12.5)", () => {
  it("rotation revokes generated and guest aliases, published names stand; new mints work", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "a.txt", utf8("rotate me"));
    const download = minted(await mintDownloadAlias(h, alice.token, fileId)).alias;
    const custom = minted(
      await mintDownloadAlias(h, alice.token, fileId, { alias: "vacation-2026", public: true }),
    ).alias;
    const guest = minted(await mintGuestAliasHttp(h, alice.token)).alias;
    const signed = (await h.call("GET", `/s/${download}`)).headers.get("location") as string;
    expect((await h.call("GET", `/s/${custom}`)).status).toBe(200);
    expect((await h.call("GET", `/u/${guest}`)).status).toBe(302);

    // The row binds a generation, never the secret or a capability.
    const stored = await row(h, "SELECT * FROM share_aliases WHERE alias = ?", download);
    expect(stored?.key_generation).toBe(await signingKeyGeneration(OLD_SECRET));
    expect(JSON.stringify(stored)).not.toContain(OLD_SECRET);

    h.env.SIGNING_SECRET = NEW_SECRET;
    // One generic 404 for every old name — claims minted under the old
    // secret are never re-signed under the new one — and the signed
    // URL issued before rotation is dead too, as it always was.
    for (const path of [`/s/${download}`, `/u/${guest}`]) {
      expect(publicAnswer(await h.call("GET", path)), path).toEqual(GENERIC_404);
    }
    // Published names re-sign nothing: rotation is not their off switch.
    const still = await h.call("GET", `/s/${custom}`);
    expect(still.status).toBe(200);
    expect(still.text).toBe("rotate me");
    expect((await h.call("GET", signed)).status).toBe(401);

    // Tokens are untouched: names minted under the new secret work.
    const fresh = minted(await mintDownloadAlias(h, alice.token, fileId)).alias;
    const freshGuest = minted(await mintGuestAliasHttp(h, alice.token)).alias;
    expect((await h.call("GET", `/s/${fresh}`)).status).toBe(302);
    expect((await h.call("GET", `/u/${freshGuest}`)).status).toBe(302);
    const freshRow = await row(h, "SELECT * FROM share_aliases WHERE alias = ?", fresh);
    expect(freshRow?.key_generation).toBe(await signingKeyGeneration(NEW_SECRET));

    // A generation is the secret, exactly: restoring it is undoing
    // the rotation, for short links and signed links alike.
    h.env.SIGNING_SECRET = OLD_SECRET;
    expect((await h.call("GET", `/s/${download}`)).status).toBe(302);
    expect(publicAnswer(await h.call("GET", `/s/${fresh}`))).toEqual(GENERIC_404);
  });

  it("a pre-0009 row (NULL generation) fails closed and stays taken", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "a.txt", utf8("old row"));
    const alias = minted(await mintDownloadAlias(h, alice.token, fileId)).alias;
    expect((await h.call("GET", `/s/${alias}`)).status).toBe(302);
    await sql(h, "UPDATE share_aliases SET key_generation = NULL WHERE alias = ?", alias);
    expect(publicAnswer(await h.call("GET", `/s/${alias}`))).toEqual(GENERIC_404);
    // No backfill, no recycling: the name is still taken.
    expect((await mintDownloadAlias(h, alice.token, fileId, { alias, public: true })).status).toBe(
      409,
    );
  });
});

describe("naming independence (§12.5)", () => {
  it("scheme A and scheme B names both resolve to their original target and expiry", async () => {
    const { h, alice } = await setupOwnership();
    const one = await uploadAs(h, alice.token, "one.txt", utf8("first file"));
    const two = await uploadAs(h, alice.token, "two.txt", utf8("second file"));
    const wholeSecond = (ms: number) => new Date(Math.floor((Date.now() + ms) / 1000) * 1000);
    const expiryA = wholeSecond(600_000);
    const expiryB = wholeSecond(1_200_000);
    const target = (fileId: string, expiresAt: Date) => ({
      type: "download" as const,
      owner_id: alice.ownerId,
      file_id: fileId,
      file_owner_id: alice.ownerId,
      invitation_id: null,
      max_size: null,
      custom: 0,
      created_at: new Date().toISOString(),
      expires_at: expiresAt.toISOString(),
    });

    // Scheme A: today's adjective-color-animal plus grouped suffix.
    const schemeA = () => "sleepy-blue-panda-k7m9-x2p8";
    const aliasA = await claimGeneratedAlias(h.testEnv.ctx, target(one.fileId, expiryA), schemeA);
    // The generator is then replaced wholesale. Scheme B shares no
    // structure with A — no words, no groups, digits first — and the
    // guest name below is a third shape again. Nothing migrates.
    const schemeB = () => "7k2m9x4p8q6r3t5v";
    const aliasB = await claimGeneratedAlias(h.testEnv.ctx, target(two.fileId, expiryB), schemeB);
    const guestB = await claimGeneratedAlias(
      h.testEnv.ctx,
      {
        type: "guest" as const,
        owner_id: alice.ownerId,
        file_id: null,
        file_owner_id: null,
        invitation_id: "inv_scheme_b",
        max_size: 1024,
        custom: 0,
        created_at: new Date().toISOString(),
        expires_at: expiryB.toISOString(),
      },
      () => "otter-42-river-7",
    );

    // Both generations of name resolve, each to its own file and its
    // own stored expiry: the resolver looked a string up, it never
    // parsed one.
    for (const [alias, fileId, expiry, text] of [
      [aliasA, one.fileId, expiryA, "first file"],
      [aliasB, two.fileId, expiryB, "second file"],
    ] as const) {
      const res = await h.call("GET", `/s/${alias}`);
      expect(res.status, alias).toBe(302);
      const location = res.headers.get("location") as string;
      const capability = new URL(location, "https://x").searchParams.get("token") as string;
      expect(claimsOf(capability).sub).toBe(fileId);
      expect(claimsOf(capability).exp).toBe(expiry.getTime() / 1000);
      expect((await h.call("GET", location)).text).toBe(text);
    }
    const guest = await h.call("GET", `/u/${guestB}`);
    expect(guest.status).toBe(302);
    const invitation = (guest.headers.get("location") as string).slice("/request#".length);
    expect(claimsOf(invitation).sub).toBe("inv_scheme_b");
    expect(claimsOf(invitation).exp).toBe(expiryB.getTime() / 1000);
  });
});

describe("guest recovery after invitation expiry (§12.4)", () => {
  it("closed tab, dead link: /request local state resumes the redeemed session", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx, "bot-one");
    let now = new Date();
    env.ctx.now = () => now;
    const auth = {
      tokenId: "tok_x",
      name: "x",
      scopes: ["uploads:create", "uploads:complete"],
      ownerId: "owner_default",
      ownerName: "Default",
    };
    const data = utf8("0123456789abcdef0123456789abcdef01234567"); // 40 bytes, 3 parts
    const { alias } = await mintGuestAlias(env.ctx, auth, {});
    const invitation = (await resolveGuestAlias(env.ctx, alias)).slice("/request#".length);
    const input = {
      invitation,
      guestSecret: SECRET_A,
      filename: "late.txt",
      mime_type: "text/plain",
      size: data.length,
    };
    const first = await redeemInvitation(env.ctx, input);
    await acceptPart(env.ctx, first.info.upload_id, 0, data.slice(0, 16));
    // What the guest page does on redemption, and only then.
    const storage = fakeStorage();
    saveGuestRecovery(
      storage,
      {
        invitation,
        invitationId: claimsOf(invitation).sub as string,
        filename: "late.txt",
        keepUntil: Date.parse(first.info.expires_at),
      },
      now.getTime(),
    );

    // Twenty minutes on, tab closed in between: the short link is the
    // generic 404 and the invitation is past its 15 minutes.
    now = new Date(now.getTime() + 20 * 60 * 1000);
    await expect(resolveGuestAlias(env.ctx, alias)).rejects.toMatchObject({ status: 404 });

    // Bare /request in the same browser finds exactly this upload.
    const entries = listGuestRecovery(storage, now.getTime());
    expect(entries).toHaveLength(1);
    expect(entries[0]?.filename).toBe("late.txt");
    const recovered = await redeemInvitation(env.ctx, {
      ...input,
      invitation: entries[0]?.invitation as string,
    });
    // The same session, its missing parts, and no expiry moved: not
    // the session's, not the invitation's.
    expect(recovered.info.upload_id).toBe(first.info.upload_id);
    expect(recovered.info.expires_at).toBe(first.info.expires_at);
    expect(recovered.info.missing_chunks).toEqual([1, 2]);
    expect(claimsOf(invitation).exp).toBeLessThan(now.getTime() / 1000);
    const rows = await env.db.prepare("SELECT * FROM upload_invitations").all();
    expect(rows.results).toHaveLength(1); // no new redemption

    // The stored capability alone admits nobody else, and an
    // unredeemed invitation still dies on time.
    await expect(
      redeemInvitation(env.ctx, { ...input, guestSecret: SECRET_B }),
    ).rejects.toMatchObject({ status: 409 });
    const unredeemed = await mintGuestAlias(env.ctx, auth, {});
    const dead = (await resolveGuestAlias(env.ctx, unredeemed.alias)).slice("/request#".length);
    now = new Date(now.getTime() + 16 * 60 * 1000);
    await expect(redeemInvitation(env.ctx, { ...input, invitation: dead })).rejects.toMatchObject({
      status: 401,
    });

    // Finish the recovered upload; completion clears the local state.
    await acceptPart(env.ctx, first.info.upload_id, 1, data.slice(16, 32));
    await acceptPart(env.ctx, first.info.upload_id, 2, data.slice(32));
    const file = await completeUpload(env.ctx, first.info.upload_id);
    expect(file.size_bytes).toBe(data.length);
    clearGuestRecovery(storage, claimsOf(invitation).sub as string, now.getTime());
    expect(listGuestRecovery(storage, now.getTime())).toEqual([]);
  });

  it("recovery entries prune with the session, cap, and survive bad storage", () => {
    const storage = fakeStorage();
    const now = 1_700_000_000_000;
    const entry = (id: string, keepUntil: number) => ({
      invitation: `cap-${id}`,
      invitationId: id,
      filename: `${id}.txt`,
      keepUntil,
    });
    saveGuestRecovery(storage, entry("inv_a", now + 3_600_000), now);
    saveGuestRecovery(storage, entry("inv_b", now + 3_600_000), now);
    saveGuestRecovery(storage, entry("inv_a", now + 3_600_000), now); // replace, not duplicate
    expect(listGuestRecovery(storage, now).map((e) => e.invitationId)).toEqual(["inv_a", "inv_b"]);
    saveGuestRecovery(storage, entry("inv_dead", now - 1), now); // never stored
    expect(listGuestRecovery(storage, now)).toHaveLength(2);
    expect(listGuestRecovery(storage, now + 3_600_001)).toEqual([]); // pruned

    for (let i = 0; i < 15; i++) saveGuestRecovery(storage, entry(`inv_${i}`, now + 1000), now);
    expect(listGuestRecovery(storage, now)).toHaveLength(10);
    storage.setItem("tcs-guest-recovery", "not json");
    expect(listGuestRecovery(storage, now)).toEqual([]);
    const blocked: SecretStorage = {
      ...storage,
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(listGuestRecovery(blocked, now)).toEqual([]);
    expect(() => saveGuestRecovery(blocked, entry("inv_x", now + 1000), now)).not.toThrow();
  });
});
