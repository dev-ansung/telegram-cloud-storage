// Capability abuse cases for sharing (issue #13, §12.3–§12.4):
// expired, tampered, wrong scope, wrong method, cross-session, legacy
// link compatibility, retention, and no capability in telemetry.

import { describe, expect, it } from "vitest";
import {
  GUEST_SESSION_SCOPE,
  INVITATION_SCOPE,
  mintDownloadCapability,
  mintInvitationCapability,
  signCapability,
  verifyCapability,
} from "../src/auth/signing";
import { base64UrlEncode, canonicalJson, utf8Bytes } from "../src/crypto/utils";
import { deleteExpiredRedemptions } from "../src/db/guest-redemptions";
import { mintInvitation, redeemInvitation } from "../src/storage/guest-upload";
import { SECRET_A, guestCall, mintLink, redeem, row } from "./guest-helpers";
import { setupOwnership, uploadAs } from "./ownership-helpers";
import { makeTestChannel, makeTestEnv, utf8 } from "./test-context";

const SECRET = "test-signing-secret-0123456789abcdef";
const soon = () => Math.floor(Date.now() / 1000) + 600;

/** A pre-domain-separation token: MAC over the payload alone. */
async function legacyToken(claims: Record<string, unknown>): Promise<string> {
  const payload = base64UrlEncode(utf8Bytes(canonicalJson(claims)));
  const key = await crypto.subtle.importKey(
    "raw",
    utf8Bytes(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, utf8Bytes(payload));
  return `${payload}.${base64UrlEncode(new Uint8Array(mac))}`;
}

describe("guest capability security (§12.4)", () => {
  it("rejects expired, tampered, wrong-scope, and wrong-method invitations", async () => {
    const { h, alice } = await setupOwnership();
    const expired = await mintInvitationCapability(
      "inv_expired",
      alice.ownerId,
      1024,
      new Date(Date.now() - 60_000),
      SECRET,
    );
    expect((await redeem(h, expired, { size: 16 })).status).toBe(401);

    const { invitation } = await mintLink(h, alice.token);
    const [payload, mac] = invitation.split(".");
    const claims = JSON.parse(atob((payload as string).replace(/-/g, "+").replace(/_/g, "/")));
    claims.max_size = 10 * 1024 * 1024 * 1024;
    const tampered = `${base64UrlEncode(utf8Bytes(canonicalJson(claims)))}.${mac}`;
    expect((await redeem(h, tampered)).status).toBe(401);
    expect((await redeem(h, `${invitation}x`)).status).toBe(401);
    expect((await redeem(h, "not-a-capability")).status).toBe(401);

    // A download capability is not an invitation, however valid.
    const download = await mintDownloadCapability("upl_whatever", 600, SECRET);
    expect((await redeem(h, download)).status).toBe(401);
    // Nor is an invitation minted for the wrong method.
    const wrongMethod = await signCapability(
      {
        v: 1,
        sub: "inv_get",
        scope: INVITATION_SCOPE,
        exp: soon(),
        methods: ["GET"],
        owner: alice.ownerId,
        max_size: 1024,
      },
      SECRET,
    );
    expect((await redeem(h, wrongMethod, { size: 16 })).status).toBe(401);
    // The real link still works: refusals consume nothing.
    expect((await redeem(h, invitation)).status).toBe(201);
  });

  it("a guest credential touches only its session, only its methods", async () => {
    const { h, alice, bob } = await setupOwnership();
    const a = await redeem(h, (await mintLink(h, alice.token)).invitation);
    const b = await redeem(h, (await mintLink(h, bob.token)).invitation, { filename: "b.txt" });
    const guestA = a.json.guest_capability as string;
    const idA = a.json.upload_id as string;
    const idB = b.json.upload_id as string;

    expect((await guestCall(h, "GET", `/api/guest/uploads/${idB}`, guestA)).status).toBe(401);
    expect((await guestCall(h, "POST", `/api/guest/uploads/${idB}/complete`, guestA)).status).toBe(
      401,
    );
    expect((await guestCall(h, "DELETE", `/api/guest/uploads/${idB}`, guestA)).status).toBe(401);
    // The invitation itself is not a session credential, and the guest
    // credential is not a part-write or bearer credential.
    const { invitation } = await mintLink(h, alice.token);
    expect((await guestCall(h, "GET", `/api/guest/uploads/${idA}`, invitation)).status).toBe(401);
    const put = await h.call("PUT", `/transfer/uploads/${idA}/0?token=${guestA}`, {
      rawBody: utf8("0123456789abcdef"),
    });
    expect(put.status).toBe(401);
    expect((await h.call("GET", "/api/files", { token: guestA })).status).toBe(401);
    expect((await h.call("GET", "/api/admin/files", { token: guestA })).status).toBe(401);
    expect((await h.call("DELETE", `/api/files/${idA}`, { token: guestA })).status).toBe(401);

    // Wrong method on an otherwise real guest capability.
    const readOnly = await signCapability(
      {
        v: 1,
        sub: idA,
        scope: GUEST_SESSION_SCOPE,
        exp: soon(),
        methods: ["GET"],
        owner: alice.ownerId,
      },
      SECRET,
    );
    expect((await guestCall(h, "GET", `/api/guest/uploads/${idA}`, readOnly)).status).toBe(200);
    expect(
      (await guestCall(h, "POST", `/api/guest/uploads/${idA}/complete`, readOnly)).status,
    ).toBe(401);
    // Owner claim that disagrees with the session row.
    const wrongOwner = await signCapability(
      {
        v: 1,
        sub: idA,
        scope: GUEST_SESSION_SCOPE,
        exp: soon(),
        methods: ["GET"],
        owner: bob.ownerId,
      },
      SECRET,
    );
    expect((await guestCall(h, "GET", `/api/guest/uploads/${idA}`, wrongOwner)).status).toBe(404);
  });

  it("invitation expiry stops new redemptions, not recovery; guest credential dies with the session", async () => {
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
    const minted = await mintInvitation(env.ctx, auth);
    const input = {
      invitation: minted.capability,
      guestSecret: SECRET_A,
      filename: "late.txt",
      size: 16,
    };
    const first = await redeemInvitation(env.ctx, input);
    // Twenty minutes on: the 15-minute link is dead for anyone new, but
    // the guest who redeemed it recovers the same session.
    now = new Date(now.getTime() + 20 * 60 * 1000);
    const recovered = await redeemInvitation(env.ctx, input);
    expect(recovered.info.upload_id).toBe(first.info.upload_id);
    const fresh = await mintInvitation(env.ctx, auth);
    now = new Date(now.getTime() + 16 * 60 * 1000);
    await expect(
      redeemInvitation(env.ctx, { ...input, invitation: fresh.capability }),
    ).rejects.toMatchObject({ status: 401 });
    // The guest credential expires exactly with the session.
    const claims = await verifyCapability(first.guestCapability, SECRET, { allowExpired: true });
    expect(claims.exp).toBe(Math.floor(Date.parse(first.info.expires_at) / 1000));
  });

  it("redemption retention is bounded, and a live session keeps its row", async () => {
    const { h, alice } = await setupOwnership();
    const session = await redeem(h, (await mintLink(h, alice.token)).invitation);
    const id = session.json.upload_id as string;
    // Past the row's expiry but the session still live: kept.
    await h.testEnv.db
      .prepare("UPDATE upload_invitations SET expires_at = '2000-01-01T00:00:00.000Z'")
      .run();
    expect(await deleteExpiredRedemptions(h.testEnv.db, new Date().toISOString())).toBe(0);
    // Session closed: the next cron drops it.
    await h.testEnv.db
      .prepare("UPDATE upload_sessions SET status = 'expired' WHERE id = ?")
      .bind(id)
      .run();
    expect(await deleteExpiredRedemptions(h.testEnv.db, new Date().toISOString())).toBe(1);
    expect((await row(h, "SELECT COUNT(*) AS n FROM upload_invitations"))?.n).toBe(0);
  });

  it("legacy part/download links still verify; new types have no legacy path", async () => {
    const { h, alice } = await setupOwnership();
    const { fileId } = await uploadAs(h, alice.token, "old.txt", utf8("legacy link content!"));
    const legacyDownload = await legacyToken({
      v: 1,
      sub: fileId,
      scope: "download",
      exp: soon(),
      methods: ["GET", "HEAD"],
    });
    const got = await h.call("GET", `/transfer/downloads/${fileId}?token=${legacyDownload}`);
    expect(got.status).toBe(200);
    expect(got.text).toBe("legacy link content!");
    // A payload-only MAC can never mint an invitation.
    const legacyInvite = await legacyToken({
      v: 1,
      sub: "inv_legacy",
      scope: INVITATION_SCOPE,
      exp: soon(),
      methods: ["POST"],
      owner: alice.ownerId,
      max_size: 1024,
    });
    expect((await redeem(h, legacyInvite, { size: 16 })).status).toBe(401);
  });

  it("no capability or guest secret reaches telemetry", async () => {
    const { h, alice } = await setupOwnership();
    const { invitation } = await mintLink(h, alice.token);
    const session = await redeem(h, invitation);
    const guest = session.json.guest_capability as string;
    await guestCall(h, "GET", `/api/guest/uploads/${session.json.upload_id}`, guest);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const events = await h.testEnv.db.prepare("SELECT * FROM telemetry_events").all();
    const dump = JSON.stringify(events.results);
    expect(events.results.length).toBeGreaterThan(0);
    for (const secret of [invitation, guest, SECRET_A, invitation.split(".")[1] as string]) {
      expect(dump).not.toContain(secret);
    }
    // The stored redemption holds a hash, never the secret.
    const stored = await row(h, "SELECT * FROM upload_invitations");
    expect(JSON.stringify(stored)).not.toContain(SECRET_A);
    expect(String(stored?.guest_secret_hash)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("the guest page is strict, self-contained, and login-free", async () => {
    const { h } = await setupOwnership();
    const page = await h.call("GET", "/request");
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    // No third-party resource of any kind.
    expect(page.text).not.toMatch(/(?:src|href)="https?:\/\//);
    expect(page.text).toContain("Send a file");
  });
});
