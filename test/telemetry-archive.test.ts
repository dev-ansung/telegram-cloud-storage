// Telemetry cold-archive tests (TECHNICAL.md §17): encrypted regular
// file upload, manifest, two-day hot overlap, on-demand decrypt,
// empty day, idempotency, and wrong-key/AAD failure.

import { describe, expect, it } from "vitest";
import { randomBytes } from "../src/crypto/utils";
import { decryptArchive, encryptArchive, gzipBytes } from "../src/telemetry/archive-crypto";
import {
  archiveAndPruneTelemetry,
  archiveTelemetryDay,
  loadTelemetryDay,
  loadTelemetryRange,
} from "../src/telemetry/archive-service";
import type { TelemetryEvent } from "../src/telemetry/events";
import { listHotEvents } from "../src/telemetry/repository";
import { makeTestChannel, makeTestEnv } from "./test-context";

function sampleEvent(day: string, seq: number): TelemetryEvent {
  return {
    id: `evt_${day}_${seq}`,
    created_at: `${day}T0${seq}:00:00.000Z`,
    day,
    request_id: `req-${day}`,
    seq,
    category: seq === 1 ? "http" : "db",
    name: seq === 1 ? "GET /api/stats" : "first",
    outcome: "ok",
    duration_ms: 3,
    status_code: seq === 1 ? 200 : null,
    error_code: null,
    actor_token_id: "tok_test",
    channel_id: null,
    resource_id: null,
    bytes: 42,
    detail: { fingerprint: "abcd1234" },
  };
}

async function seedEvents(db: D1Database, events: TelemetryEvent[]): Promise<void> {
  for (const e of events) {
    await db
      .prepare(
        `INSERT INTO telemetry_events
          (id, created_at, day, request_id, seq, category, name, outcome,
           duration_ms, status_code, error_code, actor_token_id, channel_id,
           resource_id, bytes, detail_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        e.id,
        e.created_at,
        e.day,
        e.request_id,
        e.seq,
        e.category,
        e.name,
        e.outcome,
        e.duration_ms,
        e.status_code,
        e.error_code,
        e.actor_token_id,
        e.channel_id,
        e.resource_id,
        e.bytes,
        JSON.stringify(e.detail),
      )
      .run();
  }
}

describe("telemetry cold archive", () => {
  it("archives, keeps two hot days, prunes older, loads on demand", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    let now = new Date("2026-12-12T12:00:00.000Z");
    env.ctx.now = () => now;
    const day10 = [sampleEvent("2026-12-10", 1), sampleEvent("2026-12-10", 2)];
    const day11 = [sampleEvent("2026-12-11", 1)];
    const day12 = [sampleEvent("2026-12-12", 1)];
    await seedEvents(env.db, [...day10, ...day11, ...day12]);

    // Dec 12 cron: archives oldest unarchived complete day (Dec 10),
    // prunes it because it is older than yesterday; Dec 11+12 stay hot.
    const first = await archiveAndPruneTelemetry(env.ctx);
    expect(first.archivedDay).toBe("2026-12-10");
    expect(await listHotEvents(env.db, "2026-12-10")).toEqual([]);
    expect((await listHotEvents(env.db, "2026-12-11")).length).toBe(1);
    expect((await listHotEvents(env.db, "2026-12-12")).length).toBe(1);

    // Archive is a regular visible file with ciphertext only.
    const files = await env.db
      .prepare("SELECT filename, status FROM files")
      .all<{ filename: string; status: string }>();
    expect(files.results?.map((f) => f.filename)).toContain("telemetry-2026-12-10.jsonl.gz.enc");

    // Older day loads decrypted on demand with the same event shape.
    const loaded = await loadTelemetryDay(env.ctx, "2026-12-10");
    expect(loaded.source).toBe("archive");
    expect(loaded.events.map((e) => e.id)).toEqual(day10.map((e) => e.id));
    expect(loaded.archive?.status).toBe("complete");
    expect(loaded.archive?.row_count).toBe(2);
    expect(loaded.archive?.sha256).toHaveLength(64);
    expect(loaded.archive?.nonce.length).toBeGreaterThan(0);

    // Idempotent: archiving the same day again uploads nothing new.
    const messagesBefore = env.mock.messageCount();
    const again = await archiveTelemetryDay(env.ctx, "2026-12-10");
    expect(again.file_id).toBe(loaded.archive?.file_id);
    expect(env.mock.messageCount()).toBe(messagesBefore);

    // Next day: Dec 11 archives and is pruned; Dec 12+13 stay hot.
    now = new Date("2026-12-13T12:00:00.000Z");
    await seedEvents(env.db, [sampleEvent("2026-12-13", 1)]);
    const second = await archiveAndPruneTelemetry(env.ctx);
    expect(second.archivedDay).toBe("2026-12-11");
    expect(await listHotEvents(env.db, "2026-12-11")).toEqual([]);
    expect((await listHotEvents(env.db, "2026-12-12")).length).toBe(1);
    const loaded11 = await loadTelemetryDay(env.ctx, "2026-12-11");
    expect(loaded11.events.map((e) => e.id)).toEqual(day11.map((e) => e.id));
  });

  it("loads a local-day range across UTC partitions, archive plus hot", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    env.ctx.now = () => new Date("2026-12-12T12:00:00.000Z");
    const at = (id: string, createdAt: string): TelemetryEvent => ({
      ...sampleEvent(createdAt.slice(0, 10), 1),
      id,
      created_at: createdAt,
      request_id: `req-${id}`,
    });
    await seedEvents(env.db, [
      at("before", "2026-12-10T07:59:59.000Z"),
      at("archive-part", "2026-12-10T20:00:00.000Z"),
      at("hot-part", "2026-12-11T07:00:00.000Z"),
      at("after", "2026-12-11T08:00:00.000Z"),
    ]);
    await archiveTelemetryDay(env.ctx, "2026-12-10");
    await env.db.prepare("DELETE FROM telemetry_events WHERE day = ?").bind("2026-12-10").run();

    // America/Los_Angeles local day 2026-12-10 is 08:00Z to next 08:00Z.
    const loaded = await loadTelemetryRange(
      env.ctx,
      "2026-12-10",
      "2026-12-10T08:00:00.000Z",
      "2026-12-11T08:00:00.000Z",
    );
    expect(loaded.day).toBe("2026-12-10");
    expect(loaded.source).toBe("mixed");
    expect(loaded.events.map((e) => e.id)).toEqual(["archive-part", "hot-part"]);
  });

  it("empty day archives as a complete manifest with no file", async () => {
    const env = await makeTestEnv(16);
    await makeTestChannel(env.ctx);
    env.ctx.now = () => new Date("2026-12-12T12:00:00.000Z");
    const manifest = await archiveTelemetryDay(env.ctx, "2026-12-09");
    expect(manifest.status).toBe("complete");
    expect(manifest.row_count).toBe(0);
    expect(manifest.file_id).toBeNull();
    const loaded = await loadTelemetryDay(env.ctx, "2026-12-09");
    expect(loaded.source).toBe("archive");
    expect(loaded.events).toEqual([]);
  });

  it("wrong key or wrong day/AAD fails decryption", async () => {
    const key = randomBytes(32);
    const gzipped = await gzipBytes(new TextEncoder().encode('{"id":"evt_1"}\n'));
    const encrypted = await encryptArchive(key, "2026-12-10", 1, gzipped);
    await expect(
      decryptArchive(randomBytes(32), "2026-12-10", 1, encrypted.nonce, encrypted.ciphertext),
    ).rejects.toThrow(/decryption failed/);
    await expect(
      decryptArchive(key, "2026-12-11", 1, encrypted.nonce, encrypted.ciphertext),
    ).rejects.toThrow(/decryption failed/);
    const ok = await decryptArchive(key, "2026-12-10", 1, encrypted.nonce, encrypted.ciphertext);
    expect(ok).toEqual(gzipped);
  });
});
