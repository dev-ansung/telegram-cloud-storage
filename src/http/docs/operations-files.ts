// Operation metadata for files, downloads, cleanup, and stats, keyed
// by "METHOD /path" as route-table.ts dispatches it (see openapi.ts).

import {
  AUTH_ERRORS,
  type JsonObject,
  capability,
  errs,
  headerParam,
  int,
  jsonResponse,
  op,
  pathParam,
  queryParam,
  ref,
  scoped,
  str,
} from "./helpers";

const fileId = pathParam("id", "File ID (the upload ID it was published from).");

const rangeParams = [
  headerParam(
    "Range",
    "One range only: bytes=A-B, bytes=A-, or bytes=-N. Malformed, multiple, or " +
      "unsatisfiable ranges are 416 with Content-Range: bytes */{size}.",
  ),
  headerParam(
    "If-None-Match",
    "Weak comparison against the ETag; a match answers 304 with no " +
      "body, before Range is considered.",
  ),
  headerParam(
    "If-Range",
    "Honoured only on an exact strong ETag match; anything else ignores Range " +
      "and serves the full 200.",
  ),
];

const downloadHeaders: JsonObject = {
  "Content-Type": { description: "The file's stored MIME type.", schema: str() },
  "Content-Length": { schema: int() },
  "Content-Range": { description: "On 206 only.", schema: str() },
  "Accept-Ranges": { description: "bytes", schema: str() },
  ETag: { description: "Strong validator; a file ID names immutable bytes.", schema: str() },
  "Cache-Control": {
    description:
      "Signed downloads only: private, max-age=<seconds left on the " +
      "link>. Bearer content sends none.",
    schema: str(),
  },
  "Content-Disposition": {
    description:
      "Inline for browser-playable types (video, audio, image, PDF, text), " +
      "attachment otherwise.",
    schema: str(),
  },
};

/** Full or ranged bytes. Chunks are SHA-256 verified before emission;
 *  a chunk that fails mid-stream ends the stream, it cannot change a
 *  status already sent. */
function downloadResponses(head: boolean): Record<string, JsonObject> {
  const body = head ? {} : { content: { "*/*": { schema: { type: "string", format: "binary" } } } };
  return {
    "200": {
      description: head ? "Headers only." : "The whole file.",
      headers: downloadHeaders,
      ...body,
    },
    "206": { description: "The requested range.", headers: downloadHeaders, ...body },
    "304": {
      description: "If-None-Match matched; no body, no Telegram fetch.",
      headers: {
        ETag: downloadHeaders.ETag as JsonObject,
        "Cache-Control": downloadHeaders["Cache-Control"] as JsonObject,
      },
    },
  };
}

const DOWNLOAD_NOTE =
  "Streamed in chunk order, each chunk verified (size + SHA-256) before it is " +
  "emitted; the whole file is never buffered and chunk boundaries never show. " +
  "On the free plan a full GET tops out around 25 chunks (~400 MiB at 16 MiB " +
  "defaults: 2 Telegram fetches per chunk against 50 subrequests; retries or " +
  "failover lower that) — larger files need Range requests of at most 25 " +
  "chunks each, or a paid plan; the server does not split a GET. 502 is only " +
  "an incomplete chunk map, found before streaming starts. A Telegram " +
  "failure after streaming starts cannot change the status: the 200/206 " +
  "truncates mid-stream, so verify the received length against " +
  "Content-Length and resume with a Range from where it stopped.";

const CLEANUP_PACING =
  "Cron runs every 5 minutes and drains roughly 10 items a run across all " +
  "jobs under its per-invocation budget, unfinished jobs backing off before " +
  "their next claim — a many-chunk file can take hours to clear physically.";

export const FILE_OPERATIONS: Record<string, JsonObject> = {
  "GET /api/files": op({
    id: "listFiles",
    tag: "Files",
    summary: "List your files",
    description:
      "Scope: files:read. Active files of the caller's owner only — root " +
      "included; the admin listing is the one all-owners view. Cursor-paginated, " +
      "newest first.",
    auth: scoped("files:read"),
    parameters: [
      queryParam("limit", "1-100, default 50.", { ...int(), minimum: 1, maximum: 100 }),
      queryParam("cursor", "next_cursor from the previous page."),
    ],
    responses: {
      "200": jsonResponse(ref("FileList")),
      ...errs(400, ...AUTH_ERRORS),
    },
  }),
  "GET /api/files/{id}": op({
    id: "getFile",
    tag: "Files",
    summary: "File metadata",
    description:
      "Scope: files:read. Active only, owner or root; another owner's file is " +
      "the same 404 as a file that does not exist. files:read sees metadata, " +
      "never bytes.",
    auth: scoped("files:read"),
    parameters: [fileId],
    responses: { "200": jsonResponse(ref("FileInfo")), ...errs(...AUTH_ERRORS, 404) },
  }),
  "GET /api/files/{id}/content": op({
    id: "downloadFileContent",
    tag: "Files",
    summary: "Download bytes with a bearer token",
    description: [
      "Scope: files:download (files:read alone never gets bytes). Owner or root,",
      "active only.",
      DOWNLOAD_NOTE,
    ].join(" "),
    auth: scoped("files:download"),
    parameters: [fileId, ...rangeParams],
    responses: { ...downloadResponses(false), ...errs(...AUTH_ERRORS, 404, 416, 502) },
  }),
  "HEAD /api/files/{id}/content": op({
    id: "headFileContent",
    tag: "Files",
    summary: "Download headers only",
    description: "Scope: files:download. Same planning as GET, no body.",
    auth: scoped("files:download"),
    parameters: [fileId, ...rangeParams],
    responses: { ...downloadResponses(true), ...errs(...AUTH_ERRORS, 404, 416, 502) },
  }),
  "POST /api/files/{id}/download-url": op({
    id: "createDownloadUrl",
    tag: "Files",
    summary: "Mint a signed download link",
    description:
      "Scope: files:download. Minting is ownership-checked; using the link is " +
      "not — anyone holding it downloads until it expires (15 minutes by " +
      "default, instance-wide). There is no revocation list: short TTLs, " +
      "deleting the file, or rotating the signing secret are the controls. No body.",
    auth: scoped("files:download"),
    parameters: [fileId],
    responses: { "200": jsonResponse(ref("DownloadUrl")), ...errs(...AUTH_ERRORS, 404) },
  }),
  "DELETE /api/files/{id}": op({
    id: "deleteFile",
    tag: "Files",
    summary: "Delete a file",
    description: [
      "Scope: files:delete. Logical deletion is immediate; Telegram message",
      "removal is a durable, best-effort cleanup job. Chunks another file",
      "shares are kept.",
      CLEANUP_PACING,
      "409 when already deleting or deleted.",
    ].join(" "),
    auth: scoped("files:delete"),
    parameters: [fileId],
    responses: {
      "202": jsonResponse(ref("DeleteAccepted"), "Hidden now, cleanup queued."),
      ...errs(...AUTH_ERRORS, 404, 409),
    },
  }),
  "GET /transfer/downloads/{fileId}": op({
    id: "transferDownload",
    tag: "Files",
    summary: "Download through a signed link (no bearer token)",
    description: [
      "The capability in ?token= authorizes GET and HEAD for exactly this file until",
      "it expires; the file must still be active. The URL is a bearer secret — never",
      "log it.",
      DOWNLOAD_NOTE,
    ].join(" "),
    auth: capability("signed-download-capability"),
    parameters: [
      pathParam("fileId", "File ID."),
      queryParam("token", "Signed download capability.", str(), true),
      queryParam("download", "1 forces an attachment disposition."),
      ...rangeParams,
    ],
    responses: { ...downloadResponses(false), ...errs(401, 404, 416, 502) },
  }),
  "HEAD /transfer/downloads/{fileId}": op({
    id: "transferDownloadHead",
    tag: "Files",
    summary: "Signed-link headers only",
    description: "Same capability and planning as GET, no body.",
    auth: capability("signed-download-capability"),
    parameters: [
      pathParam("fileId", "File ID."),
      queryParam("token", "Signed download capability.", str(), true),
      queryParam("download", "1 forces an attachment disposition."),
      ...rangeParams,
    ],
    responses: { ...downloadResponses(true), ...errs(401, 404, 416, 502) },
  }),
  "GET /api/cleanup-jobs/{id}": op({
    id: "getCleanupJob",
    tag: "Files",
    summary: "Cleanup job status",
    description: [
      "Scope: files:read. Owner or root, through the file or session being",
      "cleaned up; system jobs are root-only.",
      CLEANUP_PACING,
      "Per item: deleted also covers a chunk kept because another reference",
      "still uses it (last_error_code still_referenced — nothing was removed),",
      "an already-retired chunk, and a message already gone, where only",
      "Telegram's exact message-to-delete-not-found answer counts as gone.",
      "Any other hard refusal (authentication, permission, invalid resource,",
      "permanent), or no usable channel/credential, is terminal unavailable:",
      "the message may remain in the channel. Transient and rate-limited",
      "failures are retry_wait, failed after 10 attempts.",
    ].join(" "),
    auth: scoped("files:read"),
    parameters: [pathParam("id", "Cleanup job ID.")],
    responses: { "200": jsonResponse(ref("CleanupJob")), ...errs(...AUTH_ERRORS, 404) },
  }),
  "GET /api/stats": op({
    id: "getStats",
    tag: "Files",
    summary: "Storage aggregates",
    description:
      "Scope: stats:read. Instance-wide bare aggregates, whichever owner asks — " +
      "Telegram errors themselves are root-only.",
    auth: scoped("stats:read"),
    responses: { "200": jsonResponse(ref("StorageStats")), ...errs(...AUTH_ERRORS) },
  }),
};
