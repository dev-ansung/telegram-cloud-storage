// Single-request idempotency and recovery (TECHNICAL.md §8.8, issue
// #16 A): the key is owner-scoped, operation-specific, and bound to
// the bytes; retries converge, resume, or say plainly why not.

import { describe, expect, it } from "vitest";
import { processDueCleanupJobs } from "../src/storage/cleanup-service";
import { createSession, uploadAs } from "./ownership-helpers";
import {
  errorCode,
  expectBytes,
  postFile,
  rowCount,
  setupSingle,
  storageCounts,
} from "./single-upload-helpers";
import { TEST_BOT_ID, utf8 } from "./test-context";

describe("single-request Idempotency-Key (§8.8)", () => {
  it("a lost response replays as the original file, writing nothing", async () => {
    const s = await setupSingle();
    const first = await postFile(s, s.alice.token, "a.txt", utf8("hello"), { key: "k1" });
    expect(first.status).toBe(201);
    const before = await storageCounts(s);
    const replay = await postFile(s, s.alice.token, "a.txt", utf8("hello"), { key: "k1" });
    expect(replay.status).toBe(201);
    expect(replay.json).toEqual(first.json);
    expect(await storageCounts(s)).toEqual(before);
  });

  it("same name, type, and length with different bytes is 409, even completed", async () => {
    const s = await setupSingle();
    const opts = { key: "k2", mime: "text/plain" };
    expect((await postFile(s, s.alice.token, "a.txt", utf8("hello"), opts)).status).toBe(201);
    const changed = await postFile(s, s.alice.token, "a.txt", utf8("HELLO"), opts);
    expect(changed.status).toBe(409);
    expect(errorCode(changed.json)).toBe("idempotency_conflict");
    // Changed metadata alone conflicts the same way.
    for (const attempt of [
      postFile(s, s.alice.token, "b.txt", utf8("hello"), opts),
      postFile(s, s.alice.token, "a.txt", utf8("hello"), { key: "k2", mime: "text/html" }),
      postFile(s, s.alice.token, "a.txt", utf8("hello!"), opts),
    ]) {
      const res = await attempt;
      expect(res.status).toBe(409);
      expect(errorCode(res.json)).toBe("idempotency_conflict");
    }
    expect(s.h.testEnv.mock.messageCount()).toBe(1);
  });

  it("keys are per owner and never collide with multipart create", async () => {
    const s = await setupSingle();
    // Same string, different owners, different bytes: no conflict.
    const a = await postFile(s, s.alice.token, "a.txt", utf8("alice"), { key: "shared" });
    const b = await postFile(s, s.bob.token, "a.txt", utf8("bobby"), { key: "shared" });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.json.file_id).not.toBe(a.json.file_id);
    // A multipart session under a key does not spend the single key…
    const session = await createSession(s.h, s.alice.token, "m.bin", 5, "both-ways");
    expect(session.status).toBe(201);
    const single = await postFile(s, s.alice.token, "m.bin", utf8("12345"), { key: "both-ways" });
    expect(single.status).toBe(201);
    expect(single.json.file_id).not.toBe(session.json.upload_id);
    // …and a spent single key does not answer a multipart create.
    const spent = await postFile(s, s.alice.token, "n.bin", utf8("67890"), { key: "reverse" });
    const created = await createSession(s.h, s.alice.token, "n.bin", 5, "reverse");
    expect(created.status).toBe(201);
    expect(created.json.upload_id).not.toBe(spent.json.file_id);
    expect(created.json.upload_url).toBeTruthy();
  });

  it("concurrent retries converge on one file or a retryable 409", async () => {
    const s = await setupSingle();
    const attempts = await Promise.all(
      Array.from({ length: 4 }, () =>
        postFile(s, s.alice.token, "race.bin", utf8("racing-bytes"), { key: "race" }),
      ),
    );
    for (const res of attempts) {
      if (res.status === 409) {
        expect(["part_in_progress", "session_conflict"]).toContain(errorCode(res.json));
      } else {
        expect(res.status).toBe(201);
      }
    }
    const winners = attempts.filter((r) => r.status === 201);
    expect(winners.length).toBeGreaterThan(0);
    expect(new Set(winners.map((r) => r.json.file_id)).size).toBe(1);
    expect(await rowCount(s, "upload_sessions")).toBe(1);
    expect(await rowCount(s, "files")).toBe(1);
    expect(s.h.testEnv.mock.messageCount()).toBe(1);
    const retry = await postFile(s, s.alice.token, "race.bin", utf8("racing-bytes"), {
      key: "race",
    });
    expect(retry.json.file_id).toBe(winners[0]?.json.file_id);
  });

  it("concurrent competing bytes under one key: one file, one 409", async () => {
    const s = await setupSingle();
    const attempts = await Promise.all([
      postFile(s, s.alice.token, "c.bin", utf8("content-one"), { key: "compete" }),
      postFile(s, s.alice.token, "c.bin", utf8("content-two"), { key: "compete" }),
    ]);
    expect(attempts.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = attempts.find((r) => r.status === 409);
    expect(errorCode(loser?.json as Record<string, unknown>)).toBe("idempotency_conflict");
    expect(await rowCount(s, "files")).toBe(1);
    expect(s.h.testEnv.mock.messageCount()).toBe(1);
  });

  it("failure after part acceptance resumes without resending the part", async () => {
    const s = await setupSingle();
    // Fail publication mid-batch (the upload-races technique): the
    // part is recorded, no file is visible, the request errors.
    await s.h.testEnv.db.exec(
      `CREATE TRIGGER injected_failure BEFORE INSERT ON file_chunks
       BEGIN SELECT RAISE(ABORT, 'injected'); END`,
    );
    const failed = await postFile(s, s.alice.token, "crash.bin", utf8("landed"), { key: "crash" });
    expect(failed.status).toBe(500);
    expect(s.h.testEnv.mock.messageCount()).toBe(1);
    expect(await rowCount(s, "files")).toBe(0);
    await s.h.testEnv.db.exec("DROP TRIGGER injected_failure");
    const retry = await postFile(s, s.alice.token, "crash.bin", utf8("landed"), { key: "crash" });
    expect(retry.status).toBe(201);
    expect(s.h.testEnv.mock.messageCount()).toBe(1); // recorded part, not resent
    await expectBytes(s, `/api/files/${retry.json.file_id}/content`, s.alice.token, utf8("landed"));
  });

  it("a Telegram failure keeps the key resumable; terminal and deleted never revive", async () => {
    const s = await setupSingle();
    s.h.testEnv.mock.failSend(TEST_BOT_ID, "transient");
    const failed = await postFile(s, s.alice.token, "later.bin", utf8("retry-me"), {
      key: "later",
    });
    expect(failed.status).toBe(502);
    expect(await rowCount(s, "files")).toBe(0);
    s.h.testEnv.mock.clearSendFailure(TEST_BOT_ID);
    const retry = await postFile(s, s.alice.token, "later.bin", utf8("retry-me"), { key: "later" });
    expect(retry.status).toBe(201);

    // Deleted: the key answers 409 and the file stays gone.
    const id = retry.json.file_id as string;
    expect((await s.h.call("DELETE", `/api/files/${id}`, { token: s.alice.token })).status).toBe(
      202,
    );
    const gone = await postFile(s, s.alice.token, "later.bin", utf8("retry-me"), { key: "later" });
    expect(gone.status).toBe(409);
    expect(errorCode(gone.json)).toBe("file_deleted");
    expect((await s.h.call("GET", `/api/files/${id}`, { token: s.alice.token })).status).toBe(404);

    // Expired session (cron reclaimed it): a new key is the way back.
    s.h.testEnv.mock.failSend(TEST_BOT_ID, "transient");
    expect(
      (await postFile(s, s.alice.token, "stale.bin", utf8("stale"), { key: "stale" })).status,
    ).toBe(502);
    s.h.testEnv.mock.clearSendFailure(TEST_BOT_ID);
    await s.h.testEnv.db
      .prepare("UPDATE upload_sessions SET status = 'expired' WHERE filename = 'stale.bin'")
      .run();
    const stale = await postFile(s, s.alice.token, "stale.bin", utf8("stale"), { key: "stale" });
    expect(stale.status).toBe(409);
    expect(errorCode(stale.json)).toBe("session_state");
    expect(
      (await postFile(s, s.alice.token, "stale.bin", utf8("stale"), { key: "fresh" })).status,
    ).toBe(201);
  });

  it("without a key a Telegram failure leaves no live session", async () => {
    const s = await setupSingle();
    s.h.testEnv.mock.failSend(TEST_BOT_ID, "transient");
    expect((await postFile(s, s.alice.token, "x.bin", utf8("doomed"))).status).toBe(502);
    const row = await s.h.testEnv.db
      .prepare("SELECT status FROM upload_sessions")
      .first<{ status: string }>();
    expect(row?.status).toBe("cancelled");
  });

  it("dedup crosses both paths; deleting one file spares the other", async () => {
    const s = await setupSingle();
    const bytes = utf8("shared-content");
    const multipart = await uploadAs(s.h, s.alice.token, "multi.bin", bytes);
    const single = await postFile(s, s.alice.token, "single.bin", bytes, { key: "dedup-1" });
    expect(single.status).toBe(201);
    expect(s.h.testEnv.mock.messageCount()).toBe(1); // zero new documents
    await s.h.call("DELETE", `/api/files/${multipart.fileId}`, { token: s.alice.token });
    await processDueCleanupJobs(s.h.testEnv.ctx);
    await expectBytes(s, `/api/files/${single.json.file_id}/content`, s.alice.token, bytes);

    const other = utf8("other-content!");
    const first = await postFile(s, s.alice.token, "first.bin", other, { key: "dedup-2" });
    const second = await uploadAs(s.h, s.alice.token, "second.bin", other);
    expect(s.h.testEnv.mock.messageCount()).toBe(2);
    await s.h.call("DELETE", `/api/files/${first.json.file_id}`, { token: s.alice.token });
    await processDueCleanupJobs(s.h.testEnv.ctx);
    await expectBytes(s, `/api/files/${second.fileId}/content`, s.alice.token, other);
  });
});
