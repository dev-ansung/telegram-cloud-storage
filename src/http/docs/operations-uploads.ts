// Operation metadata for the multipart upload engine, keyed by
// "METHOD /path" exactly as route-table.ts dispatches it. Paths and
// methods in the spec come from the table; this file is the contract
// hung on them (see openapi.ts).

import {
  AUTH_ERRORS,
  type JsonObject,
  capability,
  errs,
  headerParam,
  int,
  jsonBody,
  jsonResponse,
  op,
  pathParam,
  queryParam,
  ref,
  scoped,
  str,
} from "./helpers";

const uploadId = pathParam("id", "Upload session ID.");

export const UPLOAD_OPERATIONS: Record<string, JsonObject> = {
  "POST /api/files": op({
    id: "uploadFile",
    tag: "Uploads",
    summary: "Upload a small file in one request",
    description:
      "Scopes: uploads:create AND uploads:complete, both checked before the body " +
      "is read. The body is the file's raw bytes — no form data, no base64 — " +
      "1 byte through the instance's chunk size inclusive (16 MiB by default); " +
      "over that is 413, declared or streamed, and the answer is POST /api/uploads. " +
      "Content-Type is the file's MIME type (parameters dropped, lowercased; " +
      "omitted means application/octet-stream). The server runs the multipart " +
      "lifecycle internally — same placement, dedup, owner limits, and atomic " +
      "publication — and answers 201 with the published file, chunk_count 1. " +
      "No channel pinning, no preflight, no guest credentials, and no signed " +
      "URL in the response; multipart stays the path for larger files, resume, " +
      "pinned bots, and skipping bytes your storage already holds.\n\n" +
      "Idempotency-Key is optional and strongly recommended. It is scoped to " +
      "the caller's owner in this operation's own namespace (the same string " +
      "on POST /api/uploads is a different key) and bound to the SHA-256 of " +
      "the bytes plus filename, MIME type, and size: an exact retry returns " +
      "the original file, still 201 — a lost response costs one re-send — " +
      "while the same key with different bytes or metadata is 409 " +
      "idempotency_conflict, even after completion. Concurrent retries " +
      "converge on one file or answer a retryable 409 (part_in_progress / " +
      "session_conflict); retry with the same key, never a fresh one. Keys " +
      "are not expired: one key names one logical upload for good, a deleted " +
      "file answers 409 file_deleted and is never revived, and a cancelled " +
      "or expired session is 409 session_state / session_expired — use a new key for a new " +
      "upload. Without a key, repeats can create distinct files. Other " +
      "failures: 400 empty body or invalid name/type, 422 no_destination, " +
      "429 over 32 live sessions, 502 when Telegram fails, rate limiting " +
      "included — that 502 carries Retry-After + retry_after_seconds " +
      "when Telegram named a wait (with a key, the retry resumes the " +
      "same session; see the part PUT for the retry_after waits).\n\n" +
      "The filename rides in the URL. The app log records only the " +
      "route template, but external access logs (a proxy, Cloudflare) may " +
      "capture the name; use multipart when the name itself is sensitive.",
    auth: scoped("uploads:create", "uploads:complete"),
    parameters: [
      queryParam(
        "filename",
        "URL-encoded file name, decoded once, then sanitized as multipart " +
          "names are (path separators and controls removed, at most 255 " +
          "characters stored); the stored name may differ.",
        str(),
        true,
      ),
      headerParam(
        "Idempotency-Key",
        "Optional client key, at most 256 characters, scoped to the caller's " +
          "owner and this operation. One key per logical upload; reuse it " +
          "only to retry that exact upload.",
      ),
    ],
    requestBody: {
      required: true,
      description:
        "The file's raw bytes. Content-Type carries the MIME type, so any " +
        "media type is accepted as the file's own.",
      content: { "*/*": { schema: { type: "string", format: "binary" } } },
    },
    responses: {
      "201": jsonResponse(ref("CompletedFile"), "Published, or the idempotent original."),
      ...errs(400, ...AUTH_ERRORS, 409, 413, 422, 429, 502),
    },
  }),
  "POST /api/uploads": op({
    id: "createUpload",
    tag: "Uploads",
    summary: "Create an upload session",
    description:
      "Scope: uploads:create. Declares the exact size up front; the server fixes " +
      "chunk_size (16 MiB by default, capped at 20 MiB by Telegram's Bot API " +
      "download limit), stripes parts across the enabled bots, and returns a " +
      "signed part-upload URL. The session expires at expires_at (1 hour by " +
      "default) — a fixed lifetime, not extended by activity.\n\n" +
      "Idempotency-Key is per owner: same key and same request returns the " +
      "original session (still 201, possibly completed, with upload_url null " +
      "and file_id set); same key with a different filename, MIME type, size, " +
      "or channel is 409 idempotency_conflict. Other failures: 404 unknown " +
      "pinned channel, 413 over MAX_FILE_SIZE (10 GiB default) or 4096 chunks, " +
      "422 no_destination / channel_disabled, 429 over 32 live sessions for " +
      "the owner.",
    auth: scoped("uploads:create"),
    parameters: [
      headerParam(
        "Idempotency-Key",
        "Optional client key, scoped to the caller's owner. Reuse it when retrying " +
          "a create whose response was lost.",
      ),
    ],
    requestBody: jsonBody(ref("CreateUploadRequest")),
    responses: {
      "201": jsonResponse(ref("UploadCreated"), "Session created, or the idempotent original."),
      ...errs(400, ...AUTH_ERRORS, 404, 409, 413, 422, 429),
    },
  }),
  "GET /api/uploads/{id}": op({
    id: "getUpload",
    tag: "Uploads",
    summary: "Upload status — the resume endpoint",
    description:
      "Scope: uploads:read. Accepted and missing parts, accepted digests, and " +
      "the current assignment map. Verify accepted_parts against your local " +
      "chunks before resuming: same name and size is not same file. upload_url " +
      "and capability are minted fresh only while the session accepts parts " +
      "and only for a caller also holding uploads:create — the capability is a " +
      "write credential, so a read-only status check gets null. Another " +
      "owner's session is 404, never 403 (root sees all).",
    auth: scoped("uploads:read"),
    parameters: [uploadId],
    responses: {
      "200": jsonResponse(ref("UploadSession")),
      ...errs(...AUTH_ERRORS, 404),
    },
  }),
  "POST /api/uploads/{id}/preflight": op({
    id: "preflightUpload",
    tag: "Uploads",
    summary: "Adopt chunks your own storage already holds",
    description:
      "Scope: uploads:create. Source-side deduplication: offer the SHA-256 of " +
      "each local chunk, parts the caller's own owner already stores are " +
      "adopted without sending bytes, the rest upload normally. Own owner " +
      "only, root included — this answers existence questions, so it answers " +
      "them about the caller's files alone; there is no global hash lookup. " +
      "Pinned uploads adopt nothing. 409 session_state / session_expired, or " +
      "a digest contradicting a part that already landed. Body cap 1 MiB here, " +
      "not the usual 64 KiB.",
    auth: scoped("uploads:create"),
    parameters: [uploadId],
    requestBody: jsonBody(ref("PreflightRequest")),
    responses: {
      "200": jsonResponse(ref("PreflightResult")),
      ...errs(400, ...AUTH_ERRORS, 404, 409, 413),
    },
  }),
  "POST /api/uploads/{id}/complete": op({
    id: "completeUpload",
    tag: "Uploads",
    summary: "Publish the file",
    description:
      "Scope: uploads:complete. All parts must be present at their exact sizes. " +
      "Idempotent: repeating it returns the same file (file ID = upload ID). " +
      "409 incomplete_upload (session stays uploading — send the missing parts " +
      "and retry), session_state, or session_conflict (retry). No body.",
    auth: scoped("uploads:complete"),
    parameters: [uploadId],
    responses: {
      "200": jsonResponse(ref("CompletedFile")),
      ...errs(...AUTH_ERRORS, 404, 409),
    },
  }),
  "DELETE /api/uploads/{id}": op({
    id: "cancelUpload",
    tag: "Uploads",
    summary: "Cancel an upload session",
    description:
      "Scope: uploads:cancel. No further part writes; accepted parts are queued " +
      "for Telegram cleanup. Already cancelled or completed is a no-op and " +
      "still answers cancelled — check status first if that distinction " +
      "matters. 409 while finalizing, or on a concurrent change (retry).",
    auth: scoped("uploads:cancel"),
    parameters: [uploadId],
    responses: {
      "200": jsonResponse(ref("CancelledUpload")),
      ...errs(...AUTH_ERRORS, 404, 409),
    },
  }),
  "PUT /transfer/uploads/{uploadId}/{part}": op({
    id: "putUploadPart",
    tag: "Uploads",
    summary: "Upload one part (signed capability, no bearer token)",
    description:
      "The signed capability in ?token= authorizes exactly this session's parts; " +
      "take upload_url from create or status and insert /{part} before the " +
      "query string. The URL is a bearer secret until it expires — never log " +
      "it. Raw bytes, exactly chunk_size for every part but the last (the " +
      "remainder), any order, one part in flight per bot. Identical bytes " +
      "again are idempotent, even after completion; different bytes for a " +
      "landed part are 409. Also 409 session_expired / session_state / " +
      "part_in_progress (a concurrent PUT of the same part), 413 over the " +
      "capability's max part size, 502 when Telegram fails the part — rate " +
      "limiting included, and rate limits never trigger failover. While a " +
      "client retry remains, a retry_after of 60 seconds or less is slept in " +
      "full inside the request, so a PUT can block for minutes across " +
      "retries; over 60 seconds it surfaces at once, and once retries are " +
      "exhausted it is 502 either way. That 502 preserves the wait: " +
      "Retry-After header and retry_after_seconds in the error body, " +
      "when Telegram named one. Retry the part " +
      "later; the session stays resumable. " +
      "A hard bot failure re-places unlanded chunks inside the request and " +
      "returns the new part_assignments.",
    auth: capability("signed-upload-capability"),
    parameters: [
      pathParam("uploadId", "Upload session ID."),
      pathParam("part", "Zero-based part number.", { ...int(), minimum: 0 }),
      queryParam("token", "Signed upload capability from upload_url.", str(), true),
    ],
    requestBody: {
      required: true,
      content: {
        "application/octet-stream": { schema: { type: "string", format: "binary" } },
      },
    },
    responses: {
      "200": jsonResponse(ref("PartAccepted")),
      ...errs(400, 401, 404, 409, 413, 502),
    },
  }),
};
