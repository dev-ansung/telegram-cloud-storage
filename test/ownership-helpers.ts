// Shared ownership test setup: real router, one bot, a default-owner
// root token (the harness admin), and Alice/Bob file tokens created
// through the real token API. Files move over HTTP exactly as a client
// moves them: create, signed part PUTs, complete.

import { expect } from "vitest";
import { type McpHarness, makeMcpHarness } from "./mcp-helpers";
import { makeTestChannel } from "./test-context";

export interface OwnerToken {
  token: string;
  ownerId: string;
  ownerName: string;
}

export async function makeToken(
  h: McpHarness,
  caller: string,
  body: Record<string, unknown>,
): Promise<OwnerToken> {
  const res = await h.call("POST", "/api/tokens", { token: caller, body });
  expect(res.status).toBe(201);
  return {
    token: res.json.token as string,
    ownerId: res.json.owner_id as string,
    ownerName: res.json.owner_name as string,
  };
}

export async function setupOwnership() {
  const h = await makeMcpHarness();
  await makeTestChannel(h.testEnv.ctx, "bot-one");
  const alice = await makeToken(h, h.admin, {
    name: "alice-phone",
    preset: "files",
    owner_name: "Alice",
  });
  const bob = await makeToken(h, h.admin, {
    name: "bob-phone",
    preset: "files",
    owner_name: "Bob",
  });
  return { h, alice, bob };
}

export type OwnershipSetup = Awaited<ReturnType<typeof setupOwnership>>;

/** Create a session; returns the raw response so tests can assert it. */
export function createSession(
  h: McpHarness,
  token: string,
  filename: string,
  size: number,
  idempotencyKey?: string,
) {
  return h.call("POST", "/api/uploads", {
    token,
    body: { filename, size },
    ...(idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {}),
  });
}

/** PUT every 16-byte part through the signed URL, no bearer token. */
export async function putParts(
  h: McpHarness,
  uploadUrl: string,
  uploadId: string,
  data: Uint8Array,
): Promise<Array<Record<string, unknown>>> {
  const capability = new URL(uploadUrl).searchParams.get("token") ?? "";
  const results: Array<Record<string, unknown>> = [];
  for (let part = 0; part * 16 < data.length; part++) {
    const res = await h.call("PUT", `/transfer/uploads/${uploadId}/${part}?token=${capability}`, {
      rawBody: data.slice(part * 16, part * 16 + 16),
    });
    expect(res.status).toBe(200);
    results.push(res.json);
  }
  return results;
}

/** Upload and complete one file as `token`; returns its file ID. */
export async function uploadAs(
  h: McpHarness,
  token: string,
  filename: string,
  data: Uint8Array,
): Promise<{ fileId: string; parts: Array<Record<string, unknown>> }> {
  const created = await createSession(h, token, filename, data.length);
  expect(created.status).toBe(201);
  const uploadId = created.json.upload_id as string;
  const parts = await putParts(h, created.json.upload_url as string, uploadId, data);
  const done = await h.call("POST", `/api/uploads/${uploadId}/complete`, { token, body: {} });
  expect(done.status).toBe(200);
  return { fileId: done.json.file_id as string, parts };
}

/** Filenames in a normal or admin listing response. */
export function listedNames(json: Record<string, unknown>): string[] {
  return (json.files as Array<Record<string, unknown>>).map((f) => f.filename as string);
}
