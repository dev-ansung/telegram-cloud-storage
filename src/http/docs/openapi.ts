// The OpenAPI 3.1 document, hybrid by design (TECHNICAL.md §11.4):
// paths and methods are generated from the dispatch tables in
// route-table.ts, contracts are hand-written operation metadata keyed
// by "METHOD /path". The builder is strict in both directions — a
// dispatched route with no metadata and no stated exclusion, or
// metadata for a route that no longer exists, throws instead of
// serving a quietly wrong spec. Built lazily on first docs request,
// so a docs bug can never take the API down with it; CI builds it in
// test/api-docs.test.ts, which also probes scopes behaviourally.

import { routeInventory } from "../route-table";
import type { JsonObject } from "./helpers";
import { ADMIN_OPERATIONS } from "./operations-admin";
import { CHANNEL_OPERATIONS } from "./operations-channels";
import { FILE_OPERATIONS } from "./operations-files";
import { META_OPERATIONS } from "./operations-meta";
import { SHARING_OPERATIONS } from "./operations-sharing";
import { UPLOAD_OPERATIONS } from "./operations-uploads";
import { ADMIN_SCHEMAS } from "./schemas-admin";
import { CORE_SCHEMAS } from "./schemas-core";

/** Mirrors package.json and the MCP server version. */
export const API_VERSION = "0.1.0-beta";

/** Dispatched, deliberately not REST contract. Pages are described in
 *  /llms.txt; preflight is transport, not an operation. */
export const EXCLUDED_FROM_OPENAPI: Record<string, string> = {
  "GET /": "Simple files page (unauthenticated HTML; the page calls this API).",
  "GET /dashboard": "Admin dashboard (unauthenticated HTML; root token in the page).",
  "GET /request": "Guest upload page (unauthenticated HTML; invitation in the fragment).",
  "GET /admin": "302 to /dashboard.",
  "OPTIONS /api/*, /transfer/*, /healthz, /mcp":
    "CORS preflight, 204. OPTIONS anywhere else is 404.",
};

export const OPERATIONS: Record<string, JsonObject> = {
  ...UPLOAD_OPERATIONS,
  ...FILE_OPERATIONS,
  ...SHARING_OPERATIONS,
  ...ADMIN_OPERATIONS,
  ...CHANNEL_OPERATIONS,
  ...META_OPERATIONS,
};

const INFO_DESCRIPTION = [
  "Self-hosted file storage with Telegram as the only backend: files split into",
  "chunks striped across a pool of bots in one private channel, metadata in D1.",
  "",
  "**Auth.** Management routes take `Authorization: Bearer <token>` with the scope",
  "named per operation (`x-required-scopes` is an AND list; all 12 scopes are root).",
  "Transfer routes take no bearer token: a signed capability authorizes exactly one",
  "session's parts or one file's download. Signed URLs, invitations, guest",
  "capabilities, and generated short-link names are bearer secrets until they",
  "expire — never log them. A chosen public name is the opposite: a published",
  "URL serving bytes directly, no expiry, publicly cached.",
  "",
  "**Ownership.** Scopes say what a token may do; its owner says whose files. Listing",
  "is own-owner only, root included. Direct access by ID is the owner plus root;",
  "anyone else gets the same 404 as a row that does not exist, never a 403",
  "confirming the ID.",
  "",
  "**Conventions.** Errors are `{error: {code, message, request_id}}`. A known path",
  "with the wrong method is 404, not 405 (MCP is the only 405). JSON bodies must be",
  "objects, at most 65,536 characters (preflight: 1 MiB); empty means `{}`. CORS is",
  "open on every response; the token is the only gate. Timestamps are ISO 8601 UTC.",
  "",
  "**Defaults, not promises.** 16 MiB chunks, 10 GiB files, 1-hour upload sessions,",
  "15-minute download links. An instance may configure them; response fields",
  "(`chunk_size`, `expires_at`, `total_chunks`) are authoritative.",
  "",
  "Agents: start with `GET /llms.txt`. Humans: `GET /docs`.",
].join("\n");

const TAGS = [
  ["Uploads", "Resumable multipart sessions and signed part writes."],
  ["Files", "Metadata, streamed downloads with Range, deletion, stats."],
  ["Sharing", "Guest invitations, memorable short links, published names."],
  ["Tokens", "Scoped bearer tokens and owners. Root manages them."],
  ["Admin", "All owners' files and chunk maps. Root only."],
  ["Channels", "The bot pool: destinations, health, credentials."],
  ["Meta", "Health, Telegram errors, these docs, and MCP."],
].map(([name, description]) => ({ name, description }));

function errorResponse(description: string): JsonObject {
  return {
    description,
    content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
  };
}

const RESPONSES: Record<string, JsonObject> = {
  BadRequest: errorResponse("Invalid request: a field, parameter, or body is wrong."),
  Unauthorized: errorResponse(
    "Missing or invalid bearer token, or an invalid/expired signed capability " +
      "(invalid_capability).",
  ),
  Forbidden: errorResponse("The token lacks a required scope, or is not root."),
  NotFound: errorResponse("Not found or not visible. Another owner's row answers exactly this."),
  MethodNotAllowed: errorResponse("MCP only: it is POST-only."),
  Conflict: errorResponse("State conflict; the code names it (see the operation)."),
  TooLarge: errorResponse("Body, file, or part over its cap."),
  RangeNotSatisfiable: {
    ...errorResponse("Malformed, multiple, or unsatisfiable Range."),
    headers: {
      "Content-Range": { description: "bytes */{file_size}", schema: { type: "string" } },
    },
  },
  Unprocessable: errorResponse("Well-formed, but the instance cannot do it (see the code)."),
  RateLimited: {
    ...errorResponse("A budget or Telegram rate limit. Retry later."),
    headers: {
      "Retry-After": {
        description:
          "Seconds to wait, only when a Telegram rate limit maps to this 429 " +
          "and Telegram named a retry_after (also retry_after_seconds in " +
          "the body). Budget 429s carry none; a part PUT's rate limit is " +
          "a 502 carrying the same header and body field.",
        schema: { type: "integer" },
      },
    },
  },
  UpstreamError: {
    ...errorResponse(
      "Telegram failed the operation. Upload sessions stay resumable; retry the part.",
    ),
    headers: {
      "Retry-After": {
        description:
          "Seconds to wait, only when Telegram rate-limited the operation " +
          "and named a retry_after (also retry_after_seconds in the body).",
        schema: { type: "integer" },
      },
    },
  },
  Unavailable: errorResponse("Temporary failure; retry."),
};

/** Paths from the tables, operations from the metadata, strict both ways. */
function buildPaths(): Record<string, Record<string, JsonObject>> {
  const paths: Record<string, Record<string, JsonObject>> = {};
  const seen = new Set<string>();
  for (const { method, path } of routeInventory()) {
    const key = `${method} ${path}`;
    if (key in EXCLUDED_FROM_OPENAPI) continue;
    if (!OPERATIONS[key]) {
      throw new Error(
        [
          `API docs: ${key} is dispatched but has no operation metadata`,
          "(src/http/docs/operations-*.ts) and no stated exclusion",
        ].join(" "),
      );
    }
    seen.add(key);
  }
  const stale = Object.keys(OPERATIONS).filter((key) => !seen.has(key));
  const staleExclusions = Object.keys(EXCLUDED_FROM_OPENAPI).filter(
    (key) => !routeInventory().some((r) => `${r.method} ${r.path}` === key),
  );
  if (stale.length || staleExclusions.length) {
    throw new Error(
      `API docs: metadata or exclusions for routes that do not exist: ${[...stale, ...staleExclusions].join(", ")}`,
    );
  }
  // Display order is the metadata's (create before part writes),
  // membership is the tables', proved above.
  for (const [key, operation] of Object.entries(OPERATIONS)) {
    const split = key.indexOf(" ");
    const method = key.slice(0, split).toLowerCase();
    const path = key.slice(split + 1);
    paths[path] = { ...paths[path], [method]: operation };
  }
  return paths;
}

let cached: JsonObject | null = null;

export function openApiDocument(): JsonObject {
  cached ??= {
    openapi: "3.1.0",
    info: {
      title: "Telegram Cloud Storage",
      version: API_VERSION,
      description: INFO_DESCRIPTION,
      license: { name: "MIT" },
    },
    servers: [{ url: "/", description: "This instance." }],
    tags: TAGS,
    paths: buildPaths(),
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "Scoped API token (tcs_… when generated). Required scopes are per " +
            "operation in x-required-scopes; all 12 together are root. Signed " +
            "capabilities are explicit ?token= or X-Guest-Capability parameters, " +
            "not this scheme.",
        },
      },
      schemas: { ...CORE_SCHEMAS, ...ADMIN_SCHEMAS },
      responses: RESPONSES,
    },
  };
  return cached;
}

let cachedJson: string | null = null;

/** The serialized document, memoized like the HTML and Markdown:
 *  the spec is static per deploy, so /openapi.json stringifies once. */
export function openApiJson(): string {
  cachedJson ??= JSON.stringify(openApiDocument(), null, 2);
  return cachedJson;
}
