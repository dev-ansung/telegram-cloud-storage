// Signed transfer capability creation and verification
// (TECHNICAL.md §8.2, §12.3).
// HMAC-SHA-256 over a canonical JSON serialization, token form
// `base64url(payload).base64url(mac)`. Verified with a constant-time MAC
// comparison. Capabilities bind version, subject, scope, expiry, method,
// and (for uploads) max part size to one upload or file.
//
// Four capability types, one per scope: part write, download, upload
// invitation, guest session. The scope is domain separation, not just a
// claim: the MAC covers `tcs/capability/v1/<scope>` before the payload,
// so a MAC minted for one type can never verify as another even if a
// future claim shape collides. Part and download links minted before
// domain separation (MAC over the payload alone) still verify, for those
// two scopes only — invitations and guest sessions never existed in the
// legacy form, so they get no legacy path.

import {
  base64UrlDecode,
  base64UrlEncode,
  canonicalJson,
  timingSafeEqual,
  utf8Bytes,
} from "../crypto/utils";
import { HttpError } from "../http/errors";

export interface SignedCapability {
  v: 1;
  sub: string;
  scope: string;
  exp: number;
  max_part_size?: number;
  methods: string[];
  /** Invitation and guest session only: the owner the upload belongs to. */
  owner?: string;
  /** Invitation only: largest file, in bytes, the guest may start. */
  max_size?: number;
}

export const UPLOAD_SCOPE = "upload:part";
export const DOWNLOAD_SCOPE = "download";
export const INVITATION_SCOPE = "upload:invite";
export const GUEST_SESSION_SCOPE = "upload:guest";

/** Scopes that existed before domain-separated MACs. */
const LEGACY_SCOPES = new Set([UPLOAD_SCOPE, DOWNLOAD_SCOPE]);

function macInput(scope: string, payload: string): string {
  return `tcs/capability/v1/${scope}\n${payload}`;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    utf8Bytes(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

/**
 * Identifier for one signing-secret generation: a domain-separated
 * HMAC of a fixed label under the secret, never the secret itself.
 * Share-alias rows store it at mint (§12.5) because they hold claims,
 * not a signed capability — without it, rotating the secret would
 * leave the resolver happily re-signing old claims under the new key.
 * The label shares no domain with any capability MAC, so this value
 * signs nothing. It does let a database reader test guesses at a
 * weak, hand-chosen secret offline; generated secrets (the setup
 * default, 32-character floor) are out of reach of that.
 */
export async function signingKeyGeneration(secret: string): Promise<string> {
  const key = await hmacKey(secret);
  const mac = await crypto.subtle.sign("HMAC", key, utf8Bytes("tcs/key-generation/v1/share-alias"));
  return base64UrlEncode(new Uint8Array(mac));
}

export async function signCapability(
  capability: SignedCapability,
  secret: string,
): Promise<string> {
  if (capability.v !== 1) throw new Error("capability version must be 1");
  if (!capability.sub) throw new Error("capability subject is required");
  if (!Number.isSafeInteger(capability.exp) || capability.exp <= 0) {
    throw new Error("capability expiry must be a positive epoch-seconds value");
  }
  const payload = base64UrlEncode(utf8Bytes(canonicalJson(capability)));
  const key = await hmacKey(secret);
  const mac = await crypto.subtle.sign("HMAC", key, utf8Bytes(macInput(capability.scope, payload)));
  return `${payload}.${base64UrlEncode(new Uint8Array(mac))}`;
}

/** Domain-separated MAC, plus the legacy payload-only MAC for the two
 *  scopes that predate it. */
async function macMatches(
  scope: string,
  payload: string,
  macBytes: Uint8Array,
  secret: string,
): Promise<boolean> {
  const key = await hmacKey(secret);
  const sign = async (input: string) =>
    new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8Bytes(input)));
  if (timingSafeEqual(macBytes, await sign(macInput(scope, payload)))) return true;
  return LEGACY_SCOPES.has(scope) && timingSafeEqual(macBytes, await sign(payload));
}

export interface VerifyOptions {
  /** Skip the expiry check. Only invitation redemption uses this: expiry
   *  stops a *new* redemption, but a guest recovering the session it
   *  already redeemed must not be locked out by the 15-minute window.
   *  The caller enforces expiry itself for anything new. */
  allowExpired?: boolean;
  now?: Date;
}

export async function verifyCapability(
  token: string,
  secret: string,
  options: VerifyOptions = {},
): Promise<SignedCapability> {
  const fail = () =>
    new HttpError(401, "invalid_capability", "Invalid or expired transfer capability");
  const parts = token.split(".");
  if (parts.length !== 2) throw fail();
  const [payload, macB64] = parts;
  if (payload === undefined || macB64 === undefined) throw fail();
  let macBytes: Uint8Array;
  let payloadBytes: Uint8Array;
  try {
    macBytes = base64UrlDecode(macB64);
    payloadBytes = base64UrlDecode(payload);
  } catch {
    throw fail();
  }
  let capability: SignedCapability;
  try {
    capability = JSON.parse(new TextDecoder().decode(payloadBytes)) as SignedCapability;
  } catch {
    throw fail();
  }
  // The scope is read before the MAC checks out, but only to pick the
  // domain the MAC must cover: editing the scope edits the expected MAC
  // input too, so nothing here trusts the payload.
  if (typeof capability.scope !== "string") throw fail();
  if (!(await macMatches(capability.scope, payload, macBytes, secret))) throw fail();
  if (
    capability.v !== 1 ||
    typeof capability.sub !== "string" ||
    !capability.sub ||
    typeof capability.scope !== "string" ||
    !Number.isSafeInteger(capability.exp) ||
    !Array.isArray(capability.methods) ||
    capability.methods.length === 0
  ) {
    throw fail();
  }
  if (!options.allowExpired && capability.exp * 1000 <= (options.now?.getTime() ?? Date.now())) {
    throw fail();
  }
  return capability;
}

/** Mint an upload capability for one session (TECHNICAL.md §8.2). */
export async function mintUploadCapability(
  uploadId: string,
  chunkSize: number,
  ttlSeconds: number,
  secret: string,
): Promise<string> {
  return signCapability(
    {
      v: 1,
      sub: uploadId,
      scope: UPLOAD_SCOPE,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
      max_part_size: chunkSize,
      methods: ["PUT"],
    },
    secret,
  );
}

/** Mint a download capability for one file (TECHNICAL.md §12.3). */
export async function mintDownloadCapability(
  fileId: string,
  ttlSeconds: number,
  secret: string,
): Promise<string> {
  return signCapability(
    {
      v: 1,
      sub: fileId,
      scope: DOWNLOAD_SCOPE,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
      methods: ["GET", "HEAD"],
    },
    secret,
  );
}

/** Mint a download capability expiring at one exact instant, not a
 *  TTL from now (§12.5): alias resolution re-signs the stored expiry,
 *  so following a memorable link can never extend the link. */
export async function mintDownloadCapabilityAt(
  fileId: string,
  expiresAt: Date,
  secret: string,
): Promise<string> {
  return signCapability(
    {
      v: 1,
      sub: fileId,
      scope: DOWNLOAD_SCOPE,
      exp: Math.floor(expiresAt.getTime() / 1000),
      methods: ["GET", "HEAD"],
    },
    secret,
  );
}

/** Mint a one-file upload invitation (TECHNICAL.md §12.4). The subject is
 *  the invitation's random ID; owner and size allowance are bound in, so
 *  the guest chooses neither. */
export async function mintInvitationCapability(
  invitationId: string,
  ownerId: string,
  maxSize: number,
  expiresAt: Date,
  secret: string,
): Promise<string> {
  return signCapability(
    {
      v: 1,
      sub: invitationId,
      scope: INVITATION_SCOPE,
      exp: Math.floor(expiresAt.getTime() / 1000),
      methods: ["POST"],
      owner: ownerId,
      max_size: maxSize,
    },
    secret,
  );
}

/** Mint the guest's credential for one redeemed session (§12.4): status,
 *  complete, cancel — that session only, expiring with the session. */
export async function mintGuestSessionCapability(
  uploadId: string,
  ownerId: string,
  sessionExpiresAt: string,
  secret: string,
): Promise<string> {
  return signCapability(
    {
      v: 1,
      sub: uploadId,
      scope: GUEST_SESSION_SCOPE,
      exp: Math.floor(Date.parse(sessionExpiresAt) / 1000),
      methods: ["GET", "POST", "DELETE"],
      owner: ownerId,
    },
    secret,
  );
}
