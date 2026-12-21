// Operation metadata for identity, tokens, and admin files, keyed by
// "METHOD /path" as route-table.ts dispatches it (see openapi.ts).
// Root is the full 12-scope set; there is no separate admin scope, so
// a limited token can never escalate itself.

import {
  AUTH_ERRORS,
  type JsonObject,
  anyToken,
  bool,
  enumStr,
  errs,
  int,
  jsonBody,
  jsonResponse,
  obj,
  op,
  pathParam,
  queryParam,
  ref,
  rootOnly,
  str,
} from "./helpers";

const ROOT = "Root only (all 12 scopes).";

export const ADMIN_OPERATIONS: Record<string, JsonObject> = {
  "GET /api/me": op({
    id: "getMe",
    tag: "Tokens",
    summary: "Who this token is",
    description: "Any valid token. Scopes say what it may do; its owner says whose files.",
    auth: anyToken(),
    responses: { "200": jsonResponse(ref("Me")), ...errs(401) },
  }),
  "GET /api/tokens": op({
    id: "listTokens",
    tag: "Tokens",
    summary: "List active tokens and owners",
    description: `${ROOT} Plaintext and hashes never appear; token_suffix is the last four characters.`,
    auth: rootOnly(),
    responses: { "200": jsonResponse(ref("TokenList")), ...errs(...AUTH_ERRORS) },
  }),
  "POST /api/tokens": op({
    id: "createToken",
    tag: "Tokens",
    summary: "Create a token",
    description: [
      ROOT,
      "Plaintext is returned exactly once; a SHA-256 hash and the last four characters are stored. A chosen",
      "value that was ever used — revoked included — is 409 token_exists. Give an",
      "agent only the scopes it needs. **A new token is not isolation:** under an",
      "existing owner it reaches that owner's files, per its scopes — omitting both",
      "owner fields means the caller's own owner, not a fresh space. A separate app",
      "or person needs a separate owner (owner_name creates one). Verify with",
      "GET /api/me after minting.",
    ].join(" "),
    auth: rootOnly(),
    requestBody: jsonBody(ref("CreateTokenRequest")),
    responses: {
      "201": jsonResponse(ref("CreatedToken")),
      ...errs(400, ...AUTH_ERRORS, 409, 413),
    },
  }),
  "DELETE /api/tokens/{id}": op({
    id: "revokeToken",
    tag: "Tokens",
    summary: "Revoke a token",
    description: [
      ROOT,
      "Refused for the last live admin (409 last_admin) and for the token you are",
      "using (409 current_token) — hand-written SQL is the only way back from",
      "revoking every admin, so the server simply refuses.",
    ].join(" "),
    auth: rootOnly(),
    parameters: [pathParam("id", "Token ID.")],
    responses: {
      "200": jsonResponse(obj({ id: str(), revoked: bool() })),
      ...errs(...AUTH_ERRORS, 404, 409),
    },
  }),
  "GET /api/admin/files": op({
    id: "listAdminFiles",
    tag: "Admin",
    summary: "All owners' files, paged and filtered",
    description: [
      ROOT,
      "The one all-owners view: real pages, server-side sort and filter, deleted",
      "files on request. The normal file list stays own-owner only.",
    ].join(" "),
    auth: rootOnly(),
    parameters: [
      queryParam("page", "From 1, default 1.", { ...int(), minimum: 1 }),
      queryParam("page_size", "1-100, default 25.", { ...int(), minimum: 1, maximum: 100 }),
      queryParam("q", "Filename search, at most 200 characters."),
      queryParam("owner_id", 'Exact owner ID, or "system" for NULL-owner legacy rows.'),
      queryParam("include_deleted", "0 or 1, default 0.", enumStr(["0", "1"])),
      queryParam("sort", "Default uploaded.", enumStr(["name", "size", "uploaded"])),
      queryParam("dir", "Default desc.", enumStr(["asc", "desc"])),
    ],
    responses: { "200": jsonResponse(ref("AdminFilePage")), ...errs(400, ...AUTH_ERRORS) },
  }),
  "GET /api/files/{id}/metadata": op({
    id: "getFileMetadata",
    tag: "Admin",
    summary: "Full file metadata and chunk map",
    description: [
      ROOT,
      "Deleted files included: every chunk's bot, credential version, Telegram",
      "message, digest, and live references, plus the manifest hash.",
    ].join(" "),
    auth: rootOnly(),
    parameters: [pathParam("id", "File ID.")],
    responses: { "200": jsonResponse(ref("FileMetadata")), ...errs(...AUTH_ERRORS, 404) },
  }),
};
