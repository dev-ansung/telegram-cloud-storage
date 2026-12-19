// Guest upload flow and redemption protocol (issue #13, §12.4):
// one link, one session, recoverable by the same guest only.

import { describe, expect, it } from "vitest";
import { SECRET_B, guestCall, mintLink, redeem, row } from "./guest-helpers";
import { makeMcpHarness } from "./mcp-helpers";
import { listedNames, putParts, setupOwnership } from "./ownership-helpers";
import { makeTestChannel, utf8 } from "./test-context";

describe("guest upload links (§12.4)", () => {
  it("uploads into the issuing owner with no login, through the existing engine", async () => {
    const { h, alice, bob } = await setupOwnership();
    const { url, invitation, json } = await mintLink(h, alice.token);
    // Fragment, not query: the capability is never in a request URL.
    expect(new URL(url).search).toBe("");
    expect(new URL(url).pathname).toBe("/request");
    expect(invitation.length).toBeGreaterThan(40);
    expect(json.max_size_bytes).toBe(1024 * 1024); // 1 GiB clamped to config

    const data = utf8("a file from another device, no account");
    const session = await redeem(h, invitation, { size: data.length });
    expect(session.status).toBe(201);
    const uploadId = session.json.upload_id as string;
    const guest = session.json.guest_capability as string;
    // A guest sees progress and placement IDs, never bot or owner names.
    expect(session.text).not.toContain("bot-one");
    expect(session.text).not.toContain(alice.ownerId);
    expect(session.json.channel).toBeUndefined();

    await putParts(h, session.json.upload_url as string, uploadId, data);
    const status = await guestCall(h, "GET", `/api/guest/uploads/${uploadId}`, guest);
    expect(status.status).toBe(200);
    expect(status.json.missing_chunks).toEqual([]);
    const done = await guestCall(h, "POST", `/api/guest/uploads/${uploadId}/complete`, guest);
    expect(done.status).toBe(200);
    expect(done.json.status).toBe("completed");
    expect(done.json.file_id).toBeUndefined();

    expect(listedNames((await h.call("GET", "/api/files", { token: alice.token })).json)).toEqual([
      "guest.txt",
    ]);
    expect(listedNames((await h.call("GET", "/api/files", { token: bob.token })).json)).toEqual([]);
    // Redeeming again reports the finished upload, it does not start one.
    const again = await redeem(h, invitation, { size: data.length });
    expect(again.json.upload_id).toBe(uploadId);
    expect(again.json.status).toBe("completed");
  });

  it("resumes the same guest, refuses a competing guest and a changed file", async () => {
    const { h, alice } = await setupOwnership();
    const { invitation } = await mintLink(h, alice.token);
    const data = utf8("0123456789abcdef0123456789abcdef01234567");
    const first = await redeem(h, invitation, { size: data.length });
    const uploadId = first.json.upload_id as string;
    const capability = new URL(first.json.upload_url as string).searchParams.get("token");
    const put = await h.call("PUT", `/transfer/uploads/${uploadId}/0?token=${capability}`, {
      rawBody: data.slice(0, 16),
    });
    expect(put.status).toBe(200);

    // Lost response / closed tab: same secret, same file, same session.
    const retry = await redeem(h, invitation, { size: data.length });
    expect(retry.status).toBe(201);
    expect(retry.json.upload_id).toBe(uploadId);
    expect(retry.json.uploaded_chunks).toEqual([0]);
    expect(retry.json.missing_chunks).toEqual([1, 2]);

    const competing = await redeem(h, invitation, { secret: SECRET_B, size: data.length });
    expect(competing.status).toBe(409);
    expect(competing.text).not.toContain(uploadId);
    const changed = await redeem(h, invitation, { filename: "other.txt", size: data.length });
    expect(changed.status).toBe(409);
    const resized = await redeem(h, invitation, { size: 41 });
    expect(resized.status).toBe(409);
  });

  it("concurrent redemption creates at most one session", async () => {
    const { h, alice } = await setupOwnership();
    const { invitation } = await mintLink(h, alice.token);
    const results = await Promise.all([
      redeem(h, invitation),
      redeem(h, invitation),
      redeem(h, invitation),
    ]);
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(new Set(results.map((r) => r.json.upload_id)).size).toBe(1);
    expect((await row(h, "SELECT COUNT(*) AS n FROM upload_sessions"))?.n).toBe(1);
    expect((await row(h, "SELECT COUNT(*) AS n FROM upload_invitations"))?.n).toBe(1);

    // Two browsers racing one link: one session, one refusal.
    const second = await mintLink(h, alice.token);
    const race = await Promise.all([
      redeem(h, second.invitation, { filename: "a.txt" }),
      redeem(h, second.invitation, { filename: "a.txt", secret: SECRET_B }),
    ]);
    expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await row(h, "SELECT COUNT(*) AS n FROM upload_sessions"))?.n).toBe(2);
  });

  it("a refused session creation leaves a reservation the guest can retry", async () => {
    // No bot yet: redemption claims, creation is refused (422). This is
    // also the crash-after-claim shape — the row exists, the session
    // does not, and the retry must finish the job, not start over.
    const h = await makeMcpHarness();
    const { invitation } = await mintLink(h, h.admin);
    const refused = await redeem(h, invitation);
    expect(refused.status).toBe(422);
    expect((await row(h, "SELECT COUNT(*) AS n FROM upload_invitations"))?.n).toBe(1);
    expect((await row(h, "SELECT COUNT(*) AS n FROM upload_sessions"))?.n).toBe(0);
    const reserved = (await row(h, "SELECT upload_id FROM upload_invitations"))?.upload_id;

    await makeTestChannel(h.testEnv.ctx, "bot-one");
    const retry = await redeem(h, invitation);
    expect(retry.status).toBe(201);
    expect(retry.json.upload_id).toBe(reserved);
  });

  it("owner session cap refuses the guest without consuming the link", async () => {
    const { h, alice } = await setupOwnership();
    const sessions: string[] = [];
    for (let i = 0; i < 32; i++) {
      const created = await h.call("POST", "/api/uploads", {
        token: alice.token,
        body: { filename: `f${i}.txt`, size: 16 },
      });
      expect(created.status).toBe(201);
      sessions.push(created.json.upload_id as string);
    }
    const { invitation } = await mintLink(h, alice.token);
    expect((await redeem(h, invitation)).status).toBe(429);
    await h.call("DELETE", `/api/uploads/${sessions[0]}`, { token: alice.token });
    const retry = await redeem(h, invitation);
    expect(retry.status).toBe(201);
  });

  it("oversized files are refused before the link is consumed; placement is the server's", async () => {
    const { h, alice } = await setupOwnership();
    const { invitation } = await mintLink(h, alice.token);
    expect((await redeem(h, invitation, { size: 2 * 1024 * 1024 })).status).toBe(413);
    expect((await row(h, "SELECT COUNT(*) AS n FROM upload_invitations"))?.n).toBe(0);
    // A guest naming a bot gets normal striping anyway.
    const session = await redeem(h, invitation, {
      extra: { channel: "bot-one", allow_failover: false, owner_id: "someone-else" },
    });
    expect(session.status).toBe(201);
    const stored = await row(
      h,
      "SELECT preferred_channel_id, owner_id FROM upload_sessions WHERE id = ?",
      session.json.upload_id,
    );
    expect(stored?.preferred_channel_id).toBeNull();
    expect(stored?.owner_id).toBe(alice.ownerId);
    // Part size stays the session's: a bloated part is refused.
    const capability = new URL(session.json.upload_url as string).searchParams.get("token");
    const bloated = await h.call(
      "PUT",
      `/transfer/uploads/${session.json.upload_id}/0?token=${capability}`,
      { rawBody: new Uint8Array(64) },
    );
    expect(bloated.status).toBe(413);
  });

  it("guest can cancel its own session", async () => {
    const { h, alice } = await setupOwnership();
    const { invitation } = await mintLink(h, alice.token);
    const session = await redeem(h, invitation);
    const id = session.json.upload_id as string;
    const guest = session.json.guest_capability as string;
    expect((await guestCall(h, "DELETE", `/api/guest/uploads/${id}`, guest)).status).toBe(200);
    const status = await guestCall(h, "GET", `/api/guest/uploads/${id}`, guest);
    expect(status.json.status).toBe("cancelled");
    expect(status.json.upload_url).toBeNull();
  });

  it("minting needs create and complete; root mints for its own owner only", async () => {
    const { h, alice, bob } = await setupOwnership();
    expect((await h.call("POST", "/api/upload-invitations", { body: {} })).status).toBe(401);
    for (const scopes of [
      ["uploads:create"] as const,
      ["uploads:complete"] as const,
      ["files:read", "files:download"] as const,
    ]) {
      const token = await h.scopedToken([...scopes]);
      expect((await h.call("POST", "/api/upload-invitations", { token, body: {} })).status).toBe(
        403,
      );
    }
    // Root naming another owner in the body changes nothing.
    const { invitation } = await mintLink(h, h.admin, {
      owner_id: bob.ownerId,
      owner: bob.ownerId,
    });
    const session = await redeem(h, invitation);
    expect(session.status).toBe(201);
    const stored = await row(
      h,
      "SELECT owner_id FROM upload_sessions WHERE id = ?",
      session.json.upload_id,
    );
    expect(stored?.owner_id).not.toBe(bob.ownerId);
    expect(stored?.owner_id).not.toBe(alice.ownerId);
  });
});
