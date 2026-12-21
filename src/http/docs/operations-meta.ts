// Operation metadata for Telegram errors, health, docs, and MCP, keyed by
// "METHOD /path" as route-table.ts dispatches it (see openapi.ts).

import {
  AUTH_ERRORS,
  type JsonObject,
  anyToken,
  arr,
  bool,
  capability,
  enumStr,
  errs,
  headerParam,
  int,
  jsonResponse,
  obj,
  op,
  queryParam,
  ref,
  rootOnly,
  str,
} from "./helpers";

const DOCS_OFF = "404 when the instance sets ENABLE_API_DOCS=false.";

/** What the MCP SDK accepts in MCP-Protocol-Version, pinned by
 *  test/api-docs-mcp.test.ts against the live transport. */
const MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
];

function textResponse(contentType: string, description: string): JsonObject {
  return { description, content: { [contentType]: { schema: str() } } };
}

export const META_OPERATIONS: Record<string, JsonObject> = {
  "GET /api/telegram-errors": op({
    id: "listTelegramErrors",
    tag: "Meta",
    summary: "Recent Telegram failures",
    description: [
      "Root only (all 12 scopes): bot health is operator data, not a",
      "scoped client's. Best-effort rows for Telegram failures with no",
      "client retry left, at most 10 per request, kept 30 days; a lost",
      "write never fails the operation. Client cancellations and deleting",
      "an already-gone message write nothing. A row does not mean the",
      "request failed: it can precede a successful failover. method is",
      "usually a Bot API method, but the file-byte fetch is",
      "downloadFileBytes. General request history is in Cloudflare",
      "Workers Logs, not this API. available is false, with an empty",
      "list, when the table's migration has not been applied or the D1",
      "read fails.",
    ].join(" "),
    auth: rootOnly(),
    parameters: [queryParam("limit", "1-200, default 50.", { ...int(), minimum: 1, maximum: 200 })],
    responses: {
      "200": jsonResponse(
        obj({ available: bool(), errors: arr(ref("TelegramError"), "Newest first.") }),
      ),
      ...errs(400, ...AUTH_ERRORS),
    },
  }),
  "GET /healthz": op({
    id: "healthz",
    tag: "Meta",
    summary: "Liveness",
    description:
      "Public. Still needs valid instance configuration: a broken config is 500 " +
      "on every route, this one included. Carries Link headers to the docs " +
      "while they are enabled.",
    auth: capability("public"),
    responses: { "200": jsonResponse(obj({ ok: bool() })) },
  }),
  "GET /openapi.json": op({
    id: "getOpenApi",
    tag: "Meta",
    summary: "This OpenAPI 3.1 document",
    description: `Public. Paths and methods are generated from the dispatch tables. ${DOCS_OFF}`,
    auth: capability("public"),
    responses: {
      "200": jsonResponse({ type: "object" }, "OpenAPI 3.1."),
      ...errs(404),
    },
  }),
  "GET /llms.txt": op({
    id: "getLlmsTxt",
    tag: "Meta",
    summary: "Agent guide",
    description: `Public. Auth, the multipart flow and its gotchas, MCP, pitfalls. ${DOCS_OFF}`,
    auth: capability("public"),
    responses: { "200": textResponse("text/plain", "Plain text."), ...errs(404) },
  }),
  "GET /docs": op({
    id: "getDocs",
    tag: "Meta",
    summary: "Human API reference",
    description: [
      "Public, self-contained HTML rendered from the same spec object. No interactive",
      "console and no token field, on purpose.",
      DOCS_OFF,
    ].join(" "),
    auth: capability("public"),
    responses: { "200": textResponse("text/html", "HTML."), ...errs(404) },
  }),
  "GET /docs.md": op({
    id: "getDocsMarkdown",
    tag: "Meta",
    summary: "The same reference as Markdown",
    description: `Public. ${DOCS_OFF}`,
    auth: capability("public"),
    responses: { "200": textResponse("text/markdown", "Markdown."), ...errs(404) },
  }),
  "GET /swagger": op({
    id: "getSwaggerRedirect",
    tag: "Meta",
    summary: "Redirect to /docs",
    description: `Public. The name people guess; the docs are not Swagger UI. ${DOCS_OFF}`,
    auth: capability("public"),
    responses: {
      "302": {
        description: "To /docs.",
        headers: { Location: { schema: str() } },
      },
      ...errs(404),
    },
  }),
  "POST /mcp": op({
    id: "mcp",
    tag: "Meta",
    summary: "MCP (stateless Streamable HTTP)",
    description:
      "Any valid bearer token, initialize included; tools/list shows only what " +
      "the token's scopes allow and handlers enforce scope again. JSON-RPC 2.0 " +
      "in and out, JSON responses, no session. Every other method is 405 (the " +
      "CORS OPTIONS preflight is 204); bodies over 64 KiB are 413. " +
      // No Accept parameter: OpenAPI 3.1 says a header parameter named
      // Accept (or Content-Type) SHALL be ignored, so the description
      // is the only place tools will keep this requirement.
      "Headers are enforced, not decorative: Content-Type must be " +
      "application/json (415 otherwise), and Accept must list both " +
      "application/json and text/event-stream (406 otherwise — " +
      "application/json alone and */* do not count), even though a " +
      "request always answers JSON, never an event stream. A " +
      "notification (no id, e.g. notifications/initialized) answers " +
      "202 with an empty body. Tool " +
      "failures are MCP isError results with a stable {code, message}, not HTTP " +
      "errors. Bytes never move through MCP: create_upload returns a signed " +
      "part-URL template, get_download_url a signed download URL. A subset of " +
      "REST — no token management, Telegram errors, admin files, channel health, " +
      "/api/me, or authenticated content download. Tool names and scopes: " +
      "GET /llms.txt; schemas come from tools/list itself.",
    auth: anyToken(),
    parameters: [
      {
        ...headerParam(
          "MCP-Protocol-Version",
          [
            `Optional. Send the version negotiated at initialize (${MCP_PROTOCOL_VERSIONS.join(", ")});`,
            "an unsupported value is 400. Omitted is accepted, and initialize",
            "itself ignores the header.",
          ].join(" "),
        ),
        schema: enumStr(MCP_PROTOCOL_VERSIONS),
      },
    ],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: obj(
            {
              jsonrpc: str('Always "2.0".'),
              id: { type: ["string", "integer", "null"] },
              method: str("e.g. initialize, tools/list, tools/call."),
              params: { type: "object" },
            },
            ["id", "params"],
          ),
        },
      },
    },
    responses: {
      "200": jsonResponse({ type: "object" }, "A request's JSON-RPC response, always JSON."),
      "202": { description: "Notification accepted (no id). Empty body." },
      // JSON-RPC errors, not the REST error envelope.
      "400": jsonResponse(
        { type: "object" },
        "Malformed JSON or JSON-RPC, or an unsupported MCP-Protocol-Version " +
          "(the SDK's protocol error).",
      ),
      "401": jsonResponse({ type: "object" }, "No valid bearer token."),
      "405": jsonResponse({ type: "object" }, "Other methods on /mcp; MCP is POST-only."),
      "406": jsonResponse(
        { type: "object" },
        "Accept does not list both application/json and text/event-stream.",
      ),
      "413": jsonResponse({ type: "object" }, "Body over 64 KiB."),
      "415": jsonResponse({ type: "object" }, "Content-Type is not application/json."),
    },
  }),
};
