// Signed transfer capability creation and verification
// (TECHNICAL.md §8.2, §12.3).
// HMAC-SHA-256 over a canonical JSON serialization, token form
// `base64url(payload).base64url(mac)`. Verified with a constant-time MAC
// comparison. Capabilities bind version, subject, scope, expiry, method,
// and (for uploads) max part size to one upload or file.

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
}

export const UPLOAD_SCOPE = "upload:part";
export const DOWNLOAD_SCOPE = "download";

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    utf8Bytes(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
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
  const mac = await crypto.subtle.sign("HMAC", key, utf8Bytes(payload));
  return `${payload}.${base64UrlEncode(new Uint8Array(mac))}`;
}

export async function verifyCapability(token: string, secret: string): Promise<SignedCapability> {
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
  const key = await hmacKey(secret);
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8Bytes(payload)));
  if (!timingSafeEqual(macBytes, expected)) throw fail();
  let capability: SignedCapability;
  try {
    capability = JSON.parse(new TextDecoder().decode(payloadBytes)) as SignedCapability;
  } catch {
    throw fail();
  }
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
  if (capability.exp * 1000 <= Date.now()) throw fail();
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
