// Shared guest-upload test moves (issue #13): mint a link as a token,
// redeem it with no token at all, exactly as the guest page does.

import { expect } from "vitest";
import type { HttpResult, McpHarness } from "./mcp-helpers";

export const SECRET_A = `guest-a-${"x".repeat(32)}`;
export const SECRET_B = `guest-b-${"y".repeat(32)}`;

export async function mintLink(
  h: McpHarness,
  token: string,
  body: Record<string, unknown> = {},
): Promise<{ url: string; invitation: string; json: Record<string, unknown> }> {
  const res = await h.call("POST", "/api/upload-invitations", { token, body });
  expect(res.status).toBe(201);
  const url = res.json.request_url as string;
  return { url, invitation: new URL(url).hash.slice(1), json: res.json };
}

export function redeem(
  h: McpHarness,
  invitation: string,
  options: {
    secret?: string;
    filename?: string;
    size?: number;
    extra?: Record<string, unknown>;
  } = {},
): Promise<HttpResult> {
  return h.call("POST", "/api/guest/redeem", {
    body: {
      invitation,
      guest_secret: options.secret ?? SECRET_A,
      filename: options.filename ?? "guest.txt",
      mime_type: "text/plain",
      size: options.size ?? 40,
      ...options.extra,
    },
  });
}

export function guestCall(
  h: McpHarness,
  method: string,
  path: string,
  capability: string,
): Promise<HttpResult> {
  return h.call(method, path, { headers: { "X-Guest-Capability": capability } });
}

/** One DB row from the raw test binding. */
export async function row(
  h: McpHarness,
  sql: string,
  ...params: unknown[]
): Promise<Record<string, unknown> | null> {
  return h.testEnv.db
    .prepare(sql)
    .bind(...params)
    .first<Record<string, unknown>>();
}
