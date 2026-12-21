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
  "429 over 50 live or 200 per rolling day for the owner; 503 only if five " +
  "generated names in a row collide.";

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
      "Scope: files:download. A typeable name for the same claims the signed link",
      "would carry — same expiry, revocable, never recycled. Empty body generates a",
      "name (about 64 bits inside the short window, a convenience mode, not a signed",
      "link's unguessability). A chosen name is guessable by construction, so it",
      "needs public: true; 409 alias_taken covers live, expired, and revoked names",
      "alike.",
      ALIAS_LIMITS,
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
          public: bool("Required true with alias: anyone who guesses it can download."),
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
      "a guest session already redeemed run to their own expiry. The name is " +
      "in the body, not a logged path.",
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
    summary: "Follow a short download link",
    description:
      "The name is the credential. Redirects into the signed download path with " +
      "the alias's stored expiry exactly — resolution never renews anything. " +
      "Missing, malformed, expired, revoked, wrong type, and a file no longer " +
      "active are one generic 404; the resolver is no oracle.",
    auth: capability("alias"),
    parameters: [pathParam("alias", "Short name. Case is folded; names are lowercase.")],
    responses: {
      "302": redirect("Into /transfer/downloads/… with a signed capability."),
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
