// Shared single-request upload setup (§8.8): the ownership harness
// (real router, mock Telegram, fake D1, 16-byte chunks) plus the raw
// POST, row counts, and a direct-Request door for the cases a fetch
// helper cannot shape (no Content-Type, a streamed body with no
// Content-Length).

import { expect } from "vitest";
import { handleRequest } from "../src/http/router";
import { type OwnershipSetup, setupOwnership } from "./ownership-helpers";

export type SingleSetup = OwnershipSetup;
export const setupSingle = setupOwnership;

/** POST raw bytes exactly as the documented curl does. */
export function postFile(
  s: SingleSetup,
  token: string,
  filename: string,
  bytes: Uint8Array,
  options: { key?: string; mime?: string; encoded?: boolean } = {},
) {
  const name = options.encoded ? filename : encodeURIComponent(filename);
  return s.h.call("POST", `/api/files?filename=${name}`, {
    token,
    rawBody: bytes,
    headers: {
      ...(options.mime ? { "Content-Type": options.mime } : {}),
      ...(options.key ? { "Idempotency-Key": options.key } : {}),
    },
  });
}

export async function rowCount(s: SingleSetup, table: string): Promise<number> {
  const row = await s.h.testEnv.db
    .prepare(`SELECT COUNT(*) AS n FROM ${table}`)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Sessions and Telegram messages: what a rejected input must not move. */
export async function storageCounts(s: SingleSetup): Promise<[number, number]> {
  return [await rowCount(s, "upload_sessions"), s.h.testEnv.mock.messageCount()];
}

export function errorCode(json: Record<string, unknown>): string {
  return (json.error as { code: string }).code;
}

export function errorMessage(json: Record<string, unknown>): string {
  return (json.error as { message: string }).message;
}

/** A hand-built Request through the real router, headers untouched. */
export async function direct(
  s: SingleSetup,
  path: string,
  init: RequestInit & { duplex?: string },
): Promise<{ status: number; json: Record<string, unknown>; bytes: Uint8Array }> {
  const response = await handleRequest(
    new Request(`https://storage.example.com${path}`, init as RequestInit),
    s.h.env,
    { telegramFactory: s.h.factory },
  );
  const bytes = new Uint8Array(await response.arrayBuffer());
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { status: response.status, json, bytes };
}

/** Download and assert byte equality, bearer or signed. */
export async function expectBytes(
  s: SingleSetup,
  path: string,
  token: string | null,
  expected: Uint8Array,
): Promise<void> {
  const res = await direct(s, path, {
    method: "GET",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  expect(res.status).toBe(200);
  expect(res.bytes).toEqual(expected);
}
