// Operation metadata for guest invitations and memorable links,
// keyed by "METHOD /path" as route-table.ts dispatches it. Every
// credential here is a bearer secret: an invitation, a guest
// capability, or the alias name itself.

import {
  AUTH_ERRORS,
  type JsonObject,
  bool,
  capability,
  enumStr,
  errs,
  headerParam,
  int,
  jsonBody,
  jsonResponse,
  obj,
  op,
  pathParam,
  ref,
  scoped,
  str,
} from "./helpers";

const guestHeader = headerParam(
  "X-Guest-Capability",
  "The guest_capability from redeem. Names one session; expires with it.",
  true,
);
const guestId = pathParam("id", "Guest upload session ID.");
const INVITE_SCOPES =
  "Scopes: uploads:create and uploads:complete — the guest will do both. " +
  "Always the caller's own owner, root included; there is no owner parameter.";
const ALIAS_LIMITS =
  "Generated names: 429 over 50 live or 200 per rolling day for the owner; " +
  "503 only if five generated names in a row collide.";
const CUSTOM_LIMITS =
  "Published names have their own pool: 10,000 live, 1,000 created per " +
  "rolling day, per owner.";

function redirect(description: string): JsonObject {
  return {
    description,
    headers: {
      Location: { description: "The signed path. No-store, no-referrer.", schema: str() },
    },
  };
}

export const SHARING_OPERATIONS: Record<string, JsonObject> = {
  "POST /api/upload-invitations": op({
    id: "createUploadInvitation",
    tag: "Sharing",
    summary: "Request a file: mint a guest upload link",
    description: [
      INVITE_SCOPES,
      "One file up to 1 GiB, 15 minutes to redeem, one browser. The invitation rides",
      "in the URL fragment, so it never reaches a server log until the guest page",
      "POSTs it in a body. No body.",
    ].join(" "),
    auth: scoped("uploads:create", "uploads:complete"),
    responses: {
      "201": jsonResponse(ref("Invitation")),
      ...errs(...AUTH_ERRORS),
    },
  }),
  "POST /api/guest/redeem": op({
    id: "redeemInvitation",
    tag: "Sharing",
    summary: "Claim an invitation, or recover its session",
    description:
      "No bearer token; the invitation in the body is the credential. Redemption " +
      "is atomic and recoverable: the same guest_secret with the same file " +
      "finds or finishes creating the one session, even after the invitation " +
      "expired — expiry stops new redemptions only. A different secret is 409 " +
      "invitation_redeemed, a different file 409 invitation_file_mismatch. " +
      "413 over the link's allowance (the link is not consumed), 422 when no " +
      "bot is enabled, 429 over the owner's live-session cap (the reservation " +
      "survives; retry). Then PUT parts to upload_url exactly like a signed-in " +
      "upload. Guests never preflight and never pin a bot.",
    auth: capability("upload-invitation"),
    requestBody: jsonBody(
      obj(
        {
          invitation: str("The signed invitation from the request_url fragment."),
          guest_secret: str(
            "32-128 URL-safe characters, generated and kept by the guest client. " +
              "It is what makes recovery yours and nobody else's.",
          ),
          filename: str(),
          size: int("Exact bytes, positive."),
          mime_type: str("Default application/octet-stream."),
        },
        ["mime_type"],
      ),
    ),
    responses: {
      "201": jsonResponse(ref("GuestUpload"), "Session plus guest_capability."),
      ...errs(400, 401, 409, 413, 422, 429),
    },
  }),
  "GET /api/guest/uploads/{id}": op({
    id: "getGuestUpload",
    tag: "Sharing",
    summary: "Guest session status",
    description:
      "That session only: progress, accepted digests for resume verification, " +
      "and a fresh signed part URL while it accepts parts.",
    auth: capability("guest-session"),
    parameters: [guestId, guestHeader],
    responses: { "200": jsonResponse(ref("GuestUpload")), ...errs(401, 404) },
  }),
  "POST /api/guest/uploads/{id}/complete": op({
    id: "completeGuestUpload",
    tag: "Sharing",
    summary: "Publish the guest file",
    description:
      "Idempotent, same validation as signed-in completion. The guest learns " +
      "the upload landed, not the file's address in the owner's storage. No body.",
    auth: capability("guest-session"),
    parameters: [guestId, guestHeader],
    responses: {
      "200": jsonResponse(
        obj({
          upload_id: str(),
          status: enumStr(["completed"]),
          filename: str(),
          size_bytes: int(),
        }),
      ),
      ...errs(401, 404, 409),
    },
  }),
  "DELETE /api/guest/uploads/{id}": op({
    id: "cancelGuestUpload",
    tag: "Sharing",
    summary: "Cancel the guest session",
    description: "Same semantics as signed-in cancel, for this session only.",
    auth: capability("guest-session"),
    parameters: [guestId, guestHeader],
    responses: { "200": jsonResponse(ref("CancelledUpload")), ...errs(401, 404, 409) },
  }),
  "POST /api/files/{id}/share-alias": op({
    id: "createDownloadAlias",
    tag: "Sharing",
    summary: "Mint a short download link",
    description: [
      "Scope: files:download. Empty body generates a typeable name for the same",
      "claims the signed link would carry — same expiry, revocable, never",
      "recycled, about 64 bits inside the short window. A chosen name with",
      "public: true publishes the file: bytes served directly at /s/name, no",
      "expiry until the name is revoked or the file deleted, publicly cached",
      "(Cache-Control: public, max-age=86400; edge cache up to 10 MiB). Anyone",
      "who knows the name can download it; revoking cannot purge other colos or",
      "shared caches, which may serve for up to a day. 409 alias_taken covers",
      "live, expired, and revoked names alike.",
      ALIAS_LIMITS,
      CUSTOM_LIMITS,
    ].join(" "),
    auth: scoped("files:download"),
    parameters: [pathParam("id", "File ID.")],
    requestBody: jsonBody(
      obj(
        {
          alias: str(
            "Chosen name: 3-64 lowercase letters, digits, and single interior " +
              "hyphens, not reserved. Omit to generate.",
          ),
          public: bool("Required true with alias: publishes the file under that name, no expiry."),
        },
        ["alias", "public"],
      ),
      false,
    ),
    responses: {
      "201": jsonResponse(ref("AliasMinted")),
      ...errs(400, ...AUTH_ERRORS, 404, 409, 413, 429, 503),
    },
  }),
  "POST /api/upload-invitations/alias": op({
    id: "createGuestAlias",
    tag: "Sharing",
    summary: "Mint a short guest upload link",
    description: [
      INVITE_SCOPES,
      "Generated names only, ever — a guessable upload link is an open door, so",
      "sending alias is 400. The name stores the invitation claims and re-signs them",
      "at resolution; one identity, one redemption.",
      ALIAS_LIMITS,
    ].join(" "),
    auth: scoped("uploads:create", "uploads:complete"),
    requestBody: jsonBody(obj({}, []), false),
    responses: {
      "201": jsonResponse(ref("AliasMinted")),
      ...errs(400, ...AUTH_ERRORS, 413, 429, 503),
    },
  }),
  "POST /api/aliases/revoke": op({
    id: "revokeAlias",
    tag: "Sharing",
    summary: "Revoke a short link",
    description:
      "Bearer token; the scope follows the link's type — files:download for a " +
      "download name, uploads:create for a guest name. The minter's owner, the " +
      "file's owner, or root; everyone else gets the same 404 as a name that " +
      "never existed. Future resolution stops; a signed URL already issued and " +
      "a guest session already redeemed run to their own expiry, and cached " +
      "copies of a published name may serve for up to a day (this colo is " +
      "purged). The name is in the body, not a logged path.",
    auth: {
      security: [{ bearerAuth: [] }],
      "x-auth": "bearer",
      "x-required-scopes-any-of": ["files:download", "uploads:create"],
    },
    requestBody: jsonBody(obj({ alias: str("The short name, without /s/ or /u/.") })),
    responses: {
      "200": jsonResponse(obj({ status: enumStr(["revoked"]) })),
      ...errs(400, ...AUTH_ERRORS, 404, 413),
    },
  }),
  "GET /s/{alias}": op({
    id: "resolveDownloadAlias",
    tag: "Sharing",
    summary: "Follow a short download link, or fetch a published file",
    description:
      "Generated name: the name is the credential; 302 into the signed download " +
      "path at the alias's stored expiry exactly, no-store — resolution never " +
      "renews anything. Chosen public name: the file's bytes directly, " +
      "Cache-Control: public, max-age=86400, ETag/If-None-Match 304, single " +
      "Range as 206 no-store (never cached), edge-cached up to 10 MiB. " +
      "Missing, malformed, expired, revoked, wrong type, and a file no longer " +
      "active are one generic 404; the resolver is no oracle. A cached " +
      "published copy may answer for up to a day after revoke or delete.",
    auth: capability("alias"),
    parameters: [
      pathParam("alias", "Short name. Case is folded; names are lowercase."),
      headerParam("Range", "Single byte range; published names only.", false),
      headerParam("If-None-Match", "ETag revalidation; published names only.", false),
    ],
    responses: {
      "200": {
        description: "Published file bytes (chosen public name).",
        headers: {
          "Cache-Control": { description: "public, max-age=86400.", schema: str() },
          ETag: { description: "Strong validator, the file ID.", schema: str() },
        },
        content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
      },
      "206": { description: "Published range, no-store, never cached." },
      "302": redirect("Generated name: into /transfer/downloads/… signed."),
      "304": { description: "ETag still current (published name)." },
      ...errs(404, 416),
    },
  }),
  "HEAD /s/{alias}": op({
    id: "headDownloadAlias",
    tag: "Sharing",
    summary: "Headers for a short download link or published file",
    description:
      "Same resolution as GET /s/{alias} without a body: 302 for a generated " +
      "name, published headers for a chosen public name.",
    auth: capability("alias"),
    parameters: [pathParam("alias", "Short name.")],
    responses: {
      "200": { description: "Published file headers." },
      "302": redirect("Generated name: into /transfer/downloads/… signed."),
      ...errs(404),
    },
  }),
  "GET /u/{alias}": op({
    id: "resolveGuestAlias",
    tag: "Sharing",
    summary: "Follow a short guest upload link",
    description:
      "Re-signs the stored invitation claims — every resolution is the identical " +
      "invitation — and redirects to the guest page with it in the fragment. " +
      "One generic 404 for everything not live.",
    auth: capability("alias"),
    parameters: [pathParam("alias", "Short name.")],
    responses: {
      "302": redirect("To /request#… with the invitation in the fragment."),
      ...errs(404),
    },
  }),
};
