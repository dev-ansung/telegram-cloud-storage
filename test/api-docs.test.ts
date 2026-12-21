// API docs drift and shape (TECHNICAL.md §11.4). Paths and methods in
// the spec are generated from the dispatch tables, so parity here is
// mostly proving the generator and its exclusions stay honest; the
// behavioural half — scopes actually enforced, responses actually
// shaped as documented — is api-docs-scopes and api-docs-flow.

import { type APIDocument, validate } from "@readme/openapi-parser";
import { describe, expect, it } from "vitest";
import { SCOPES } from "../src/auth/api-tokens";
import {
  EXCLUDED_FROM_OPENAPI,
  OPERATIONS,
  openApiDocument,
  openApiJson,
} from "../src/http/docs/openapi";
import { routeInventory } from "../src/http/route-table";
import { MCP_TOOL_NAMES } from "../src/mcp/shared";
import { makeDocsHarness } from "./docs-helpers";

type Obj = Record<string, unknown>;
const asObject = (value: unknown): Obj =>
  typeof value === "object" && value !== null ? (value as Obj) : {};

const spec = openApiDocument();
const specOperations = Object.entries(asObject(spec.paths)).flatMap(([path, methods]) =>
  Object.entries(asObject(methods)).map(([method, operation]) => ({
    key: `${method.toUpperCase()} ${path}`,
    method: method.toUpperCase(),
    path,
    operation: asObject(operation),
  })),
);

describe("OpenAPI generation (§11.4)", () => {
  it("covers every dispatched route, exclusions stated, nothing stale", () => {
    const dispatched = routeInventory().map((r) => `${r.method} ${r.path}`);
    // One entry per method+path in the tables themselves.
    expect(new Set(dispatched).size).toBe(dispatched.length);
    for (const key of Object.keys(EXCLUDED_FROM_OPENAPI)) {
      expect(dispatched, `stale exclusion ${key}`).toContain(key);
      expect(EXCLUDED_FROM_OPENAPI[key]?.length).toBeGreaterThan(10);
    }
    const documented = dispatched.filter((key) => !(key in EXCLUDED_FROM_OPENAPI));
    expect(specOperations.map((o) => o.key).sort()).toEqual([...documented].sort());
    expect(Object.keys(OPERATIONS).sort()).toEqual([...documented].sort());
    // The pages and preflight are the only way out, and they are named.
    expect(Object.keys(EXCLUDED_FROM_OPENAPI).sort()).toEqual([
      "GET /",
      "GET /admin",
      "GET /dashboard",
      "GET /request",
      "OPTIONS /api/*, /transfer/*, /healthz, /mcp",
    ]);
  });

  it("passes a standards OpenAPI 3.1 validator, warnings included", async () => {
    // @readme/openapi-parser (dev only): the official 3.1 schema plus
    // semantic rules a schema cannot state — duplicate operationIds
    // or parameters, undeclared path parameters, unresolved $refs.
    // It does not check JSON Schema keyword values inside schemas
    // (type: "str" passes), which is why the shape and response
    // tests around this one stay. Parsed from the served bytes, both
    // to validate exactly what /openapi.json returns and because the
    // validator dereferences its input in place — the cached spec
    // object must not be handed to it.
    const served = () => JSON.parse(openApiJson()) as Obj;
    expect(served()).toEqual(JSON.parse(JSON.stringify(spec)));
    const result = await validate(served() as APIDocument);
    expect(result.valid, result.valid ? "" : result.errors.map((e) => e.message).join("\n")).toBe(
      true,
    );
    expect(result.specification).toBe("OpenAPI");
    expect(result.warnings).toEqual([]);

    // Negative controls, so a validator that quietly stops
    // validating fails here instead of passing forever: one schema
    // violation, one semantic (it reports the schema layer first, so
    // they cannot share a document).
    const schemaBroken = served();
    schemaBroken.notAField = true;
    const semanticBroken = served();
    const paths = asObject(semanticBroken.paths);
    asObject(asObject(paths["/healthz"]).get).operationId = asObject(
      asObject(paths["/docs"]).get,
    ).operationId;
    for (const [broken, needle] of [
      [schemaBroken, "notAField"],
      [semanticBroken, "operationId"],
    ] as const) {
      const rejected = await validate(broken as APIDocument);
      expect(rejected.valid, needle).toBe(false);
      expect(rejected.valid ? "" : rejected.errors.map((e) => e.message).join(" ")).toContain(
        needle,
      );
    }
  });

  it("is structurally sound OpenAPI 3.1", () => {
    expect(spec.openapi).toBe("3.1.0");
    expect(asObject(spec.info).title).toBe("Telegram Cloud Storage");
    expect(spec.servers).toEqual([{ url: "/", description: "This instance." }]);
    const schemes = asObject(asObject(spec.components).securitySchemes);
    expect(asObject(schemes.bearerAuth).scheme).toBe("bearer");

    const tags = new Set((spec.tags as Obj[]).map((t) => t.name));
    const ids = specOperations.map((o) => o.operation.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const { key, path, operation } of specOperations) {
      expect(operation.summary, key).toBeTruthy();
      expect(operation["x-auth"], key).toBeTruthy();
      for (const tag of operation.tags as string[]) expect(tags.has(tag), key).toBe(true);
      const template = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      const declared = ((operation.parameters as Obj[]) ?? [])
        .filter((p) => p.in === "path")
        .map((p) => p.name as string)
        .sort();
      expect(declared, `${key} path parameters`).toEqual(template);
      const responses = asObject(operation.responses);
      expect(Object.keys(responses).length, key).toBeGreaterThan(0);
      for (const code of Object.keys(responses)) {
        expect(Number(code), key).toBeGreaterThanOrEqual(200);
        expect(Number(code), key).toBeLessThan(600);
      }
    }
  });

  it("names only real scopes, root as all twelve", () => {
    for (const { key, operation } of specOperations) {
      for (const field of ["x-required-scopes", "x-required-scopes-any-of"]) {
        for (const scope of (operation[field] as string[]) ?? []) {
          expect(SCOPES as readonly string[], `${key} scope`).toContain(scope);
        }
      }
      if (operation["x-auth"] === "root") {
        expect(operation["x-required-scopes"], key).toEqual([...SCOPES]);
      }
    }
  });

  it("resolves every $ref and keeps examples synthetic", () => {
    const text = JSON.stringify(spec);
    const components = asObject(spec.components);
    for (const [, kind, name] of text.matchAll(/#\/components\/(schemas|responses)\/(\w+)/g)) {
      expect(asObject(components[kind as string])[name as string], `${kind}/${name}`).toBeTruthy();
    }
    expect(text).toContain("storage.example.com");
    expect(text).toContain("signed-capability-example");
    // No credential-shaped examples: no bot tokens, no long tcs_ values.
    expect(text).not.toMatch(/\d{8,}:[A-Za-z0-9_-]{30,}/);
    expect(text).not.toMatch(/tcs_[A-Za-z0-9_-]{20,}/);
  });
});

describe("docs endpoints (§11.4)", () => {
  it("serves spec, guide, HTML, Markdown, and the swagger redirect, unauthenticated", async () => {
    const h = await makeDocsHarness();

    const openapi = await h.call("GET", "/openapi.json");
    expect(openapi.status).toBe(200);
    expect(openapi.headers.get("content-type")).toContain("application/json");
    expect(openapi.headers.get("cache-control")).toBe("no-store");
    expect(openapi.json.openapi).toBe("3.1.0");
    expect(openapi.headers.get("link")).toContain('rel="service-desc"');
    expect(openapi.headers.get("link")).toContain('rel="service-doc"');

    const llms = await h.call("GET", "/llms.txt");
    expect(llms.status).toBe(200);
    expect(llms.headers.get("content-type")).toContain("text/plain");
    for (const tool of MCP_TOOL_NAMES) expect(llms.text).toContain(tool);
    for (const scope of SCOPES) expect(llms.text).toContain(scope);
    for (const fact of [
      "16 MiB",
      "20 MiB",
      "session_expired",
      "accepted_parts",
      "Idempotency-Key",
      "files:read sees metadata, never bytes",
      "POST /mcp",
      "put_part",
      "bearer secrets",
    ]) {
      expect(llms.text, fact).toContain(fact);
    }

    const docs = await h.call("GET", "/docs");
    expect(docs.status).toBe(200);
    expect(docs.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(docs.text).not.toContain("<script");
    expect(docs.text).not.toContain("<input");
    expect(docs.text).not.toMatch(/https?:\/\/(?!storage\.example\.com)/);
    for (const { path } of specOperations) expect(docs.text).toContain(path);
    expect(docs.text).toContain("put_part");

    const markdown = await h.call("GET", "/docs.md");
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toContain("text/markdown");
    expect(markdown.text).toContain("### POST /api/uploads");
    expect(markdown.text).toContain("put_part");

    const swagger = await h.call("GET", "/swagger");
    expect(swagger.status).toBe(302);
    expect(swagger.headers.get("location")).toBe("/docs");

    for (const path of ["/healthz", "/"]) {
      const res = await h.call("GET", path);
      expect(res.status).toBe(200);
      expect(res.headers.get("link"), path).toContain("</openapi.json>");
      expect(res.headers.get("link"), path).toContain("</docs>");
    }
    // Exact paths keep their behaviour; wrong method is 404, not 405.
    expect((await h.call("GET", "/docs/")).status).toBe(404);
    expect((await h.call("POST", "/docs")).status).toBe(404);
    expect((await h.call("GET", "/dashboard/")).status).toBe(404);
  });

  it("states the isolation rule where it is decided, matrix in /docs only", async () => {
    const h = await makeDocsHarness();
    // llms.txt: near the top, before the auth section an agent may skim.
    const llms = (await h.call("GET", "/llms.txt")).text;
    const rule = llms.indexOf("tokens do not create isolation; owners do");
    expect(rule).toBeGreaterThan(-1);
    expect(rule).toBeLessThan(llms.indexOf("## Auth"));
    // The token-creation operation itself carries the warning, so a
    // client generated from the spec sees it at the call site.
    const create = specOperations.find((o) => o.key === "POST /api/tokens");
    expect(String(create?.operation.description)).toContain("A new token is not isolation");
    expect(String(create?.operation.description)).toContain("GET /api/me");
    // /docs owns the app pattern; llms.txt and docs.md do not repeat it.
    const docs = (await h.call("GET", "/docs")).text;
    expect(docs).toContain('id="ownership-pattern"');
    for (const row of [
      "app_public",
      "app_private",
      "Guest invitations",
      "no invitation-only scope",
    ]) {
      expect(docs, row).toContain(row);
    }
    expect(llms).not.toContain("app_public");
    expect((await h.call("GET", "/docs.md")).text).not.toContain("app_public");
  });

  it("writes no telemetry rows for static docs", async () => {
    const h = await makeDocsHarness();
    for (const path of ["/openapi.json", "/llms.txt", "/docs", "/docs.md", "/swagger"]) {
      await h.call("GET", path);
    }
    const row = await h.test.db
      .prepare("SELECT COUNT(*) AS n FROM telemetry_events")
      .first<{ n: number }>();
    expect(row?.n).toBe(0);
  });

  it("ENABLE_API_DOCS=false hides every docs route and the Link headers, API untouched", async () => {
    for (const flag of ["false", "0"]) {
      const h = await makeDocsHarness(flag);
      for (const path of ["/openapi.json", "/llms.txt", "/docs", "/docs.md", "/swagger"]) {
        expect((await h.call("GET", path)).status, `${flag} ${path}`).toBe(404);
      }
      const health = await h.call("GET", "/healthz");
      expect(health.status).toBe(200);
      expect(health.headers.get("link")).toBeNull();
      expect((await h.call("GET", "/api/files")).status).toBe(401);
    }
  });
});
