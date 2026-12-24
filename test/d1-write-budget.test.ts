// D1 write budget: counted rows_written per operation, exactly.
//
// D1's free tier is 100,000 rows written a day and indexes count, so
// a small file's metadata — not its bytes — sets the ceiling. These
// numbers are the app's real statements (real router, mock Telegram,
// real migrations) priced by test/write-accounting.ts, whose model
// was checked statement by statement against local workerd D1
// meta.rows_written. Exact assertions on purpose: a new index, a new
// staging row, or a new state transition should fail here and be a
// decision, not a discovery when the daily cap lands. Set
// WRITE_BUDGET_REPORT=1 to print the per-table breakdown.
//
// Headlines at four bots: a unique one-chunk file is 52 counted rows
// (36 + 4 per bot — the candidate snapshot is 3 to insert and 1 to
// delete per bot), a deduplicated one 45, each further chunk 21
// unique or 14 deduplicated, downloads and an idle cron zero. That
// is about 1,900 small files a day on the free tier, 1,388 at nine
// bots; the file itself (file, chunk map, physical chunk)
// is 12 of the 52.

import { describe, expect, it } from "vitest";
import { runCron } from "../src/cron";
import { createChannel } from "../src/pool/service";
import { guestCall, mintLink, redeem } from "./guest-helpers";
import { type McpHarness, makeMcpHarness } from "./mcp-helpers";
import { TEST_CHAT_ID } from "./test-context";
import {
  type Schema,
  type WriteRecord,
  breakdown,
  price,
  readSchema,
  recordingDb,
} from "./write-accounting";

interface Rig {
  h: McpHarness;
  records: WriteRecord[];
  schema: Schema;
}

/** Real router over a recording DB, `bots` bots on one shared channel. */
async function rig(bots: number, chunkSize = 16 * 1024 * 1024): Promise<Rig> {
  const h = await makeMcpHarness();
  h.env.CHUNK_SIZE = String(chunkSize);
  h.env.MAX_FILE_SIZE = String(64 * 1024 * 1024);
  h.testEnv.ctx.config.chunkSize = chunkSize;
  for (let i = 0; i < bots; i++) {
    const token = `mock-budget-token-${i + 1}`;
    h.testEnv.mock.registerBot(token, { id: 3001 + i, username: `budget_bot_${i + 1}` });
    h.testEnv.mock.registerChannel(TEST_CHAT_ID, 3001 + i);
    await createChannel(h.testEnv.ctx, {
      name: `budget-bot-${i + 1}`,
      chat_id: TEST_CHAT_ID,
      bot_token: token,
    });
  }
  const schema = await readSchema(h.testEnv.db);
  const records: WriteRecord[] = [];
  const wrapped = recordingDb(h.testEnv.db, records);
  h.env.DB = wrapped;
  h.testEnv.ctx.db = wrapped;
  // Warm last_used_at: one row, at most every five minutes per token,
  // so it belongs to no single operation below.
  expect((await h.call("GET", "/api/files", { token: h.admin })).status).toBe(200);
  records.length = 0;
  return { h, records, schema };
}

/** Run one operation; return its result and its counted rows written. */
async function counted<T>(
  r: Rig,
  label: string,
  fn: () => Promise<T>,
): Promise<{ out: T; rows: number }> {
  const start = r.records.length;
  const out = await fn();
  const records = r.records.slice(start);
  const rows = price(r.schema, records);
  if (process.env.WRITE_BUDGET_REPORT) {
    console.log(`\n## ${label}: counted=${rows}`);
    for (const line of breakdown(r.schema, records)) console.log(`  ${line}`);
  }
  return { out, rows };
}

function bytes(seed: string, size: number): Uint8Array {
  const unit = new TextEncoder().encode(`${seed}|`);
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = unit[i % unit.length] ?? 0;
  return out;
}

async function single(r: Rig, name: string, data: Uint8Array, key?: string): Promise<string> {
  const res = await r.h.call("POST", `/api/files?filename=${name}`, {
    token: r.h.admin,
    rawBody: data,
    headers: key ? { "Idempotency-Key": key } : {},
  });
  expect(res.status, res.text).toBe(201);
  return res.json.file_id as string;
}

async function multipart(r: Rig, name: string, data: Uint8Array, chunk: number): Promise<string> {
  const created = await r.h.call("POST", "/api/uploads", {
    token: r.h.admin,
    body: { filename: name, size: data.length },
  });
  expect(created.status, created.text).toBe(201);
  const id = created.json.upload_id as string;
  const cap = new URL(created.json.upload_url as string).searchParams.get("token") ?? "";
  for (let p = 0; p * chunk < data.length; p++) {
    const res = await r.h.call("PUT", `/transfer/uploads/${id}/${p}?token=${cap}`, {
      rawBody: data.slice(p * chunk, p * chunk + chunk),
    });
    expect(res.status, res.text).toBe(200);
  }
  const done = await r.h.call("POST", `/api/uploads/${id}/complete`, {
    token: r.h.admin,
    body: {},
  });
  expect(done.status, done.text).toBe(200);
  return done.json.file_id as string;
}

describe("D1 write budget", () => {
  it("prices a small file, its download, and its deletion at four bots", async () => {
    const r = await rig(4);
    const data = bytes("unique-one", 15 * 1024);

    // 22 logical rows, 55 counted: session 7 (0013 composite index), candidates 12+4,
    // assignment 3+1, part reservation and content claim 4+1,
    // physical chunk 4, staging part 4+1, three status transitions
    // 6, file 5, chunk map 3. Single-request drives the multipart
    // lifecycle, so the two doors cost the same.
    const up = await counted(r, "single unique", () => single(r, "a.srt", data));
    expect(up.rows).toBe(55);
    expect(
      (
        await counted(r, "multipart one chunk", () =>
          multipart(r, "m.srt", bytes("unique-m", 15 * 1024), 16 * 1024 * 1024),
        )
      ).rows,
    ).toBe(55);
    // Dedup saves the physical chunk and the content claim only.
    expect((await counted(r, "single dedup", () => single(r, "b.srt", data))).rows).toBe(48);
    // A client idempotency key is one row plus its primary-key index.
    expect(
      (
        await counted(r, "single with key", () =>
          single(r, "c.srt", bytes("unique-c", 15 * 1024), "key-1"),
        )
      ).rows,
    ).toBe(57);

    // Reads are reads: no telemetry table, stateless signed URLs.
    const download = await counted(r, "download", () =>
      r.h.call("GET", `/api/files/${up.out}/content`, { token: r.h.admin }),
    );
    expect(download.out.status).toBe(200);
    expect(download.rows).toBe(0);
    const mint = await counted(r, "signed URL mint", () =>
      r.h.call("POST", `/api/files/${up.out}/download-url`, { token: r.h.admin, body: {} }),
    );
    expect(mint.rows).toBe(0);
    const url = new URL(mint.out.json.download_url as string);
    const signed = await counted(r, "signed download", () =>
      r.h.call("GET", `${url.pathname}${url.search}`),
    );
    expect(signed.out.status).toBe(200);
    expect(signed.rows).toBe(0);

    // Deletion, sole reference: job and item inserts and the file
    // transition now; lease, retiring, retired, item, job, and file
    // transitions in the cron. A shared chunk skips the two physical
    // transitions (13 becomes 9) and Telegram keeps the message.
    const doomed = await single(r, "doomed.srt", bytes("doomed", 15 * 1024));
    expect(
      (
        await counted(r, "delete logical", () =>
          r.h.call("DELETE", `/api/files/${doomed}`, { token: r.h.admin }),
        )
      ).rows,
    ).toBe(11);
    expect((await counted(r, "cron cleanup", () => runCron(r.h.testEnv.ctx))).rows).toBe(13);
    expect(
      (
        await counted(r, "delete shared", () =>
          r.h.call("DELETE", `/api/files/${up.out}`, { token: r.h.admin }),
        )
      ).rows,
    ).toBe(11);
    expect((await counted(r, "cron cleanup shared", () => runCron(r.h.testEnv.ctx))).rows).toBe(9);

    // The five-minute cron with nothing due: four statements, zero
    // rows changed, zero counted. 288 runs a day cost nothing.
    expect((await counted(r, "cron idle", () => runCron(r.h.testEnv.ctx))).rows).toBe(0);
  });

  it("scales with bots and chunks, and prices a guest upload", async () => {
    // 39 + 4 per bot: every bot added to the pool taxes every file,
    // however small, because the candidate snapshot names them all.
    for (const [bots, rows] of [
      [1, 43],
      [9, 75],
    ] as const) {
      const r = await rig(bots);
      const up = await counted(r, `single ${bots} bots`, () =>
        single(r, "a.srt", bytes(`bots-${bots}`, 15 * 1024)),
      );
      expect(up.rows, `${bots} bots`).toBe(rows);
    }

    // Each chunk past the first: 21 unique (assignment 4, reservation
    // and claim 5, physical 4, staging 5, chunk map 3), 14 when the
    // content already exists. At 16 MiB chunks a 1 GiB file is about
    // 1,400 rows — large files never meet this budget.
    const r = await rig(4, 16);
    const big = new Uint8Array(11 * 16);
    for (let i = 0; i < 11; i++) big.set(bytes(`big${i}-`.padEnd(8, "z"), 16), i * 16);
    expect((await counted(r, "11 chunks", () => multipart(r, "big.bin", big, 16))).rows).toBe(265);
    expect(
      (await counted(r, "11 chunks dedup", () => multipart(r, "big2.bin", big, 16))).rows,
    ).toBe(188);

    // Guest: minting is stateless; redemption adds the invitation row
    // and its expiry touch to the same lifecycle (55 + 4 + 2).
    const g = await rig(4);
    const link = await counted(g, "guest mint", () => mintLink(g.h, g.h.admin));
    expect(link.rows).toBe(0);
    const guest = await counted(g, "guest upload", async () => {
      const session = await redeem(g.h, link.out.invitation, {
        filename: "g.srt",
        size: 15 * 1024,
      });
      expect(session.status, session.text).toBeLessThan(300);
      const id = session.json.upload_id as string;
      const cap = new URL(session.json.upload_url as string).searchParams.get("token") ?? "";
      const put = await g.h.call("PUT", `/transfer/uploads/${id}/0?token=${cap}`, {
        rawBody: bytes("guest-unique", 15 * 1024),
      });
      expect(put.status, put.text).toBe(200);
      return guestCall(
        g.h,
        "POST",
        `/api/guest/uploads/${id}/complete`,
        session.json.guest_capability as string,
      );
    });
    expect(guest.out.status).toBe(200);
    expect(guest.rows).toBe(61);

    // A cold token's first request: last_used_at, no indexed column.
    const token = await g.h.scopedToken(["files:read"]);
    const cold = await counted(g, "cold auth", () => g.h.call("GET", "/api/files", { token }));
    expect(cold.rows).toBe(1);
  });
});
