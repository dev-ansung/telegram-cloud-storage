// Shared memorable-link test moves (issue #14): mint as a token,
// resolve with no token at all, exactly as a phone typing the name.

import { expect } from "vitest";
import type { HttpResult, McpHarness } from "./mcp-helpers";

export async function mintDownloadAlias(
  h: McpHarness,
  token: string,
  fileId: string,
  body: Record<string, unknown> = {},
): Promise<HttpResult> {
  return h.call("POST", `/api/files/${fileId}/share-alias`, { token, body });
}

export async function mintGuestAlias(
  h: McpHarness,
  token: string,
  body: Record<string, unknown> = {},
): Promise<HttpResult> {
  return h.call("POST", "/api/upload-invitations/alias", { token, body });
}

/** A mint that must succeed; returns the alias and the whole response. */
export function minted(res: HttpResult): { alias: string; json: Record<string, unknown> } {
  expect(res.status).toBe(201);
  return { alias: res.json.alias as string, json: res.json };
}

export function revoke(h: McpHarness, token: string, alias: string): Promise<HttpResult> {
  return h.call("POST", "/api/aliases/revoke", { token, body: { alias } });
}

/** The resolver's answer with the request ID stripped: what an
 *  outsider can distinguish, and nothing more. */
export function publicAnswer(res: HttpResult): Record<string, unknown> {
  const error = (res.json.error ?? {}) as Record<string, unknown>;
  return {
    status: res.status,
    code: error.code ?? null,
    message: error.message ?? null,
    location: res.headers.get("location"),
  };
}

export const GENERIC_404 = {
  status: 404,
  code: "not_found",
  message: "Resource not found or not visible",
  location: null,
};

/** Capability claims, decoded the way any holder could. */
export function claimsOf(capability: string): Record<string, unknown> {
  const payload = (capability.split(".")[0] as string).replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)) as Record<string, unknown>;
}

export async function sql(h: McpHarness, statement: string, ...params: unknown[]): Promise<void> {
  await h.testEnv.db
    .prepare(statement)
    .bind(...params)
    .run();
}

/** Seed alias rows directly, for limits and tombstones. */
export async function seedAliases(
  h: McpHarness,
  ownerId: string,
  count: number,
  options: { expiresAt: string; createdAt?: string; prefix: string },
): Promise<void> {
  for (let i = 0; i < count; i++) {
    await sql(
      h,
      `INSERT INTO share_aliases
         (alias, type, owner_id, file_id, custom, created_at, expires_at)
       VALUES (?, 'download', ?, 'upl_seed', 0, ?, ?)`,
      `${options.prefix}-${i}`,
      ownerId,
      options.createdAt ?? new Date().toISOString(),
      options.expiresAt,
    );
  }
}
