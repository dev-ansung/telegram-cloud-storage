// Scope parity, behaviourally (TECHNICAL.md §11.4). The router table
// declares methods and paths but handlers enforce scopes, so no
// declarative comparison can prove the spec's scopes — probing can.
// For every bearer operation in the spec: a token with exactly the
// documented scopes must not get 403 (no hidden extra scope), and a
// token holding everything except one documented scope must get 403,
// for each documented scope (no invented or wrong scope). Dummy IDs
// and empty bodies keep probes side-effect-free in effect: handlers
// authenticate first, then answer 400/404/200 from an empty instance.
//
// Two stated exceptions, probed by hand below: alias revoke (scope
// follows the link's type, and lookup precedes the scope check so
// other owners learn nothing) and the capability routes (no bearer
// scopes at all).

import { describe, expect, it } from "vitest";
import { SCOPES, type Scope, createApiToken } from "../src/auth/api-tokens";
import { openApiDocument } from "../src/http/docs/openapi";
import { type DocsHarness, makeDocsHarness } from "./docs-helpers";

type Obj = Record<string, unknown>;
const asObject = (value: unknown): Obj =>
  typeof value === "object" && value !== null ? (value as Obj) : {};

const spec = openApiDocument();
const operations = Object.entries(asObject(spec.paths)).flatMap(([path, methods]) =>
  Object.entries(asObject(methods)).map(([method, operation]) => ({
    method: method.toUpperCase(),
    path,
    operation: asObject(operation),
  })),
);

/** Dummy path parameters: shaped like IDs, naming nothing. */
function probePath(path: string): string {
  return path
    .replaceAll("{day}", "2026-01-01")
    .replaceAll("{part}", "0")
    .replaceAll("{alias}", "sleepy-blue-panda-k7m9-x2p8")
    .replace(/\{(\w+)\}/g, "dummy_id");
}

async function tokenCache(h: DocsHarness) {
  const cache = new Map<string, string>();
  let n = 0;
  return async (scopes: Scope[]): Promise<string> => {
    const key = [...scopes].sort().join(",");
    const hit = cache.get(key);
    if (hit) return hit;
    n += 1;
    const { plaintext } = await createApiToken(
      h.test.db,
      `probe-${n}`,
      scopes,
      null,
      new Date().toISOString(),
    );
    cache.set(key, plaintext);
    return plaintext;
  };
}

describe("documented scopes are the enforced scopes (§11.4)", () => {
  it("probes every bearer operation both ways", async () => {
    const h = await makeDocsHarness();
    const tokenFor = await tokenCache(h);
    const bearer = operations.filter((o) => Array.isArray(o.operation["x-required-scopes"]));
    expect(bearer.length).toBeGreaterThan(25);

    for (const { method, path, operation } of bearer) {
      const scopes = operation["x-required-scopes"] as Scope[];
      const body = method === "POST" || method === "PATCH" ? {} : undefined;
      const url = probePath(path);

      const unauthenticated = await h.call(method, url, { body });
      expect(unauthenticated.status, `${method} ${path} unauthenticated`).toBe(401);

      const exact = await h.call(method, url, { body, token: await tokenFor(scopes) });
      expect(exact.status, `${method} ${path} with exactly ${scopes.join("+")}`).not.toBe(403);
      expect(exact.status, `${method} ${path} exact`).not.toBe(401);

      for (const missing of scopes) {
        const rest = SCOPES.filter((s) => s !== missing);
        const denied = await h.call(method, url, { body, token: await tokenFor(rest) });
        expect(denied.status, `${method} ${path} without ${missing}`).toBe(403);
      }
    }
  }, 60_000);

  it("alias revoke: scope follows the link type, strangers get 404", async () => {
    const h = await makeDocsHarness();
    const tokenFor = await tokenCache(h);
    const minter = await tokenFor(["uploads:create", "uploads:complete"]);
    const minted = await h.call("POST", "/api/upload-invitations/alias", {
      token: minter,
      body: {},
    });
    expect(minted.status).toBe(201);
    const alias = minted.json.alias as string;

    // A download scope does not revoke a guest name.
    const wrong = await h.call("POST", "/api/aliases/revoke", {
      token: await tokenFor(["files:download"]),
      body: { alias },
    });
    expect(wrong.status).toBe(403);
    // An unknown name is 404 before any scope question.
    const unknown = await h.call("POST", "/api/aliases/revoke", {
      token: await tokenFor(["files:read"]),
      body: { alias: "sleepy-blue-panda-k7m9-x2p8" },
    });
    expect(unknown.status).toBe(404);
    expect((await h.call("POST", "/api/aliases/revoke", { body: { alias } })).status).toBe(401);
    const revoked = await h.call("POST", "/api/aliases/revoke", {
      token: await tokenFor(["uploads:create"]),
      body: { alias },
    });
    expect(revoked.status).toBe(200);
  });

  it("capability routes refuse missing credentials as documented", async () => {
    const h = await makeDocsHarness();
    expect(
      (await h.call("PUT", "/transfer/uploads/dummy_id/0", { rawBody: new Uint8Array(1) })).status,
    ).toBe(401);
    expect((await h.call("GET", "/transfer/downloads/dummy_id")).status).toBe(401);
    expect((await h.call("GET", "/api/guest/uploads/dummy_id")).status).toBe(401);
    expect(
      (
        await h.call("POST", "/api/guest/redeem", {
          body: {
            invitation: "not-a-capability",
            guest_secret: "x".repeat(32),
            filename: "a.bin",
            size: 1,
          },
        })
      ).status,
    ).toBe(401);
    expect((await h.call("GET", "/s/sleepy-blue-panda-k7m9-x2p8")).status).toBe(404);
    expect((await h.call("GET", "/u/sleepy-blue-panda-k7m9-x2p8")).status).toBe(404);
    expect(
      (await h.call("POST", "/mcp", { body: { jsonrpc: "2.0", method: "tools/list" } })).status,
    ).toBe(401);
    expect((await h.call("GET", "/mcp")).status).toBe(405);
  });
});
