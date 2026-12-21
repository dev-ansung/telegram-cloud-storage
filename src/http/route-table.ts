// The route tables (TECHNICAL.md §11.1): one source of truth for what
// this Worker serves. router.ts dispatches from them, and the API docs
// (src/http/docs/) generate their paths and methods from them, so a
// route cannot exist undocumented — the docs builder refuses a table
// entry with no operation metadata and no stated exclusion.
//
// ROUTES is the pattern table: literals or `:param` segments, first
// entry whose method and pattern both match wins, a known path with
// the wrong method is a 404, never a 405. PUBLIC_ROUTES is exact
// paths, matched before it: pages, health, docs, and MCP keep their
// exact-match behaviour (`/dashboard/` is a 404, as it always was).
// Public handlers live in public-routes.ts keyed by name, because the
// docs handlers read this table and the table must not import them.

import {
  telemetryArchiveDownloadRoute,
  telemetryArchivesRoute,
  telemetryEventsRoute,
  telemetrySummaryRoute,
} from "../telemetry/routes";
import { adminFilesRoute, fileMetadataRoute } from "./admin-file-routes";
import {
  createDownloadAliasRoute,
  createGuestAliasRoute,
  resolveDownloadAliasRoute,
  resolveGuestAliasRoute,
  revokeAliasRoute,
} from "./alias-routes";
import {
  createChannelRoute,
  disableChannelRoute,
  getChannelHealthRoute,
  getChannelRoute,
  listChannelsRoute,
  retireCredentialRoute,
  rotateCredentialRoute,
  updateChannelRoute,
} from "./channel-routes";
import {
  cancelUploadRoute,
  completeUploadRoute,
  createDownloadUrlRoute,
  createUploadRoute,
  deleteFileRoute,
  fileContentRoute,
  getCleanupJobRoute,
  getFileRoute,
  getStatsRoute,
  getUploadRoute,
  listFilesRoute,
  preflightUploadRoute,
  singleUploadRoute,
} from "./file-routes";
import {
  createInvitationRoute,
  guestCancelRoute,
  guestCompleteRoute,
  guestStatusRoute,
  redeemInvitationRoute,
} from "./guest-routes";
import type { RouteEntry } from "./route-helpers";
import { createTokenRoute, listTokensRoute, meRoute, revokeTokenRoute } from "./token-routes";
import { getTransferDownload, putUploadPart } from "./transfer-routes";

export const ROUTES: RouteEntry[] = [
  {
    methods: ["PUT"],
    pattern: ["transfer", "uploads", ":uploadId", ":part"],
    handler: putUploadPart,
  },
  {
    methods: ["GET", "HEAD"],
    pattern: ["transfer", "downloads", ":fileId"],
    handler: getTransferDownload,
  },
  { methods: ["POST"], pattern: ["api", "uploads"], handler: createUploadRoute },
  // File requests (§12.4): authenticated mint, capability-only guest
  // calls. Capabilities ride in bodies and a header, never the path,
  // so route names and resource IDs stay clean in telemetry.
  { methods: ["POST"], pattern: ["api", "upload-invitations"], handler: createInvitationRoute },
  {
    methods: ["POST"],
    pattern: ["api", "upload-invitations", "alias"],
    handler: createGuestAliasRoute,
  },
  { methods: ["POST"], pattern: ["api", "guest", "redeem"], handler: redeemInvitationRoute },
  { methods: ["GET"], pattern: ["api", "guest", "uploads", ":id"], handler: guestStatusRoute },
  {
    methods: ["POST"],
    pattern: ["api", "guest", "uploads", ":id", "complete"],
    handler: guestCompleteRoute,
  },
  { methods: ["DELETE"], pattern: ["api", "guest", "uploads", ":id"], handler: guestCancelRoute },
  { methods: ["GET"], pattern: ["api", "uploads", ":id"], handler: getUploadRoute },
  {
    methods: ["POST"],
    pattern: ["api", "uploads", ":id", "preflight"],
    handler: preflightUploadRoute,
  },
  {
    methods: ["POST"],
    pattern: ["api", "uploads", ":id", "complete"],
    handler: completeUploadRoute,
  },
  { methods: ["DELETE"], pattern: ["api", "uploads", ":id"], handler: cancelUploadRoute },
  { methods: ["GET"], pattern: ["api", "files"], handler: listFilesRoute },
  // Single-request upload (§8.8): the filename rides in the query, so
  // the pattern — all telemetry ever records — stays clean.
  { methods: ["POST"], pattern: ["api", "files"], handler: singleUploadRoute },
  { methods: ["GET"], pattern: ["api", "files", ":id"], handler: getFileRoute },
  {
    methods: ["GET", "HEAD"],
    pattern: ["api", "files", ":id", "content"],
    handler: fileContentRoute,
  },
  {
    methods: ["POST"],
    pattern: ["api", "files", ":id", "download-url"],
    handler: createDownloadUrlRoute,
  },
  {
    methods: ["POST"],
    pattern: ["api", "files", ":id", "share-alias"],
    handler: createDownloadAliasRoute,
  },
  { methods: ["POST"], pattern: ["api", "aliases", "revoke"], handler: revokeAliasRoute },
  // Memorable links (§12.5): :alias, never :id, so telemetry records
  // the pattern and no bearer name ever becomes a resource ID.
  { methods: ["GET"], pattern: ["s", ":alias"], handler: resolveDownloadAliasRoute },
  { methods: ["GET"], pattern: ["u", ":alias"], handler: resolveGuestAliasRoute },
  { methods: ["DELETE"], pattern: ["api", "files", ":id"], handler: deleteFileRoute },
  { methods: ["GET"], pattern: ["api", "files", ":id", "metadata"], handler: fileMetadataRoute },
  { methods: ["GET"], pattern: ["api", "admin", "files"], handler: adminFilesRoute },
  { methods: ["GET"], pattern: ["api", "cleanup-jobs", ":id"], handler: getCleanupJobRoute },
  { methods: ["GET"], pattern: ["api", "stats"], handler: getStatsRoute },
  { methods: ["GET"], pattern: ["api", "me"], handler: meRoute },
  { methods: ["GET"], pattern: ["api", "tokens"], handler: listTokensRoute },
  { methods: ["POST"], pattern: ["api", "tokens"], handler: createTokenRoute },
  { methods: ["DELETE"], pattern: ["api", "tokens", ":id"], handler: revokeTokenRoute },
  { methods: ["GET"], pattern: ["api", "telemetry", "events"], handler: telemetryEventsRoute },
  { methods: ["GET"], pattern: ["api", "telemetry", "summary"], handler: telemetrySummaryRoute },
  { methods: ["GET"], pattern: ["api", "telemetry", "archives"], handler: telemetryArchivesRoute },
  {
    methods: ["GET"],
    pattern: ["api", "telemetry", "archives", ":day", "download"],
    handler: telemetryArchiveDownloadRoute,
  },
  { methods: ["GET"], pattern: ["api", "channels"], handler: listChannelsRoute },
  { methods: ["POST"], pattern: ["api", "channels"], handler: createChannelRoute },
  { methods: ["GET"], pattern: ["api", "channels", ":id"], handler: getChannelRoute },
  {
    methods: ["GET"],
    pattern: ["api", "channels", ":id", "health"],
    handler: getChannelHealthRoute,
  },
  { methods: ["PATCH"], pattern: ["api", "channels", ":id"], handler: updateChannelRoute },
  { methods: ["DELETE"], pattern: ["api", "channels", ":id"], handler: disableChannelRoute },
  {
    methods: ["POST"],
    pattern: ["api", "channels", ":id", "credentials"],
    handler: rotateCredentialRoute,
  },
  {
    methods: ["POST"],
    pattern: ["api", "channels", ":id", "credentials", ":credentialId", "retire"],
    handler: retireCredentialRoute,
  },
];
export interface PublicRouteDef {
  /** Exact methods, or `["*"]` when the handler decides (MCP: POST
   *  works, everything else is its own 405). */
  methods: string[];
  path: string;
  name: string;
  /** Methods the API docs describe, when dispatch accepts more. */
  documentedMethods?: string[];
}

export const PUBLIC_ROUTES = [
  { methods: ["GET"], path: "/healthz", name: "healthz" },
  { methods: ["GET"], path: "/", name: "root" },
  { methods: ["GET"], path: "/dashboard", name: "dashboard" },
  { methods: ["GET"], path: "/request", name: "request" },
  { methods: ["GET"], path: "/admin", name: "admin" },
  { methods: ["GET"], path: "/openapi.json", name: "openapi" },
  { methods: ["GET"], path: "/llms.txt", name: "llms" },
  { methods: ["GET"], path: "/docs", name: "docs" },
  { methods: ["GET"], path: "/docs.md", name: "docsMarkdown" },
  { methods: ["GET"], path: "/swagger", name: "swagger" },
  { methods: ["*"], path: "/mcp", name: "mcp", documentedMethods: ["POST"] },
] as const satisfies readonly PublicRouteDef[];

export type PublicRouteName = (typeof PUBLIC_ROUTES)[number]["name"];

/** CORS preflight: OPTIONS under these prefixes or on these exact
 *  paths is a 204; OPTIONS anywhere else is a 404. */
export const CORS_PREFLIGHT = {
  prefixes: ["api", "transfer"],
  paths: ["/healthz", "/mcp"],
} as const;

export interface InventoryRoute {
  method: string;
  /** OpenAPI template form: `:id` becomes `{id}`. */
  path: string;
}

/**
 * Every dispatched method+path, derived from the tables above — the
 * docs builder's input and the drift test's ground truth. MCP
 * contributes its documented POST (other methods are a 405, stated in
 * that operation); the CORS preflight contributes one pseudo-entry so
 * its exclusion from the spec is explicit, not an oversight.
 */
export function routeInventory(): InventoryRoute[] {
  const out: InventoryRoute[] = [];
  for (const entry of ROUTES) {
    const path = `/${entry.pattern
      .map((segment) => (segment.startsWith(":") ? `{${segment.slice(1)}}` : segment))
      .join("/")}`;
    for (const method of entry.methods) out.push({ method, path });
  }
  for (const entry of PUBLIC_ROUTES) {
    const methods = "documentedMethods" in entry ? entry.documentedMethods : entry.methods;
    for (const method of methods) out.push({ method, path: entry.path });
  }
  const preflight = [
    ...CORS_PREFLIGHT.prefixes.map((prefix) => `/${prefix}/*`),
    ...CORS_PREFLIGHT.paths,
  ].join(", ");
  out.push({ method: "OPTIONS", path: preflight });
  return out;
}
