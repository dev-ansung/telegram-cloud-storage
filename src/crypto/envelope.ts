// AES-256-GCM encryption/decryption and key-version handling (TECHNICAL.md §13).
// 32-byte master key, fresh cryptographically random 12-byte nonce per
// encryption, AAD binds ciphertext to `credential_id|bot_identity_id|version`.
// Ciphertext and nonce are stored base64 in D1 (token_ciphertext, token_nonce).

import {
  base64Decode,
  base64Encode,
  randomBytes,
  toArrayBuffer,
  utf8Bytes,
  utf8String,
} from "./utils";

export interface EncryptedCredential {
  ciphertext: string;
  nonce: string;
  keyVersion: string;
}

export const DEFAULT_KEY_VERSION = "1";

export function buildAad(credentialId: string, botIdentityId: string, version: number): string {
  return `${credentialId}|${botIdentityId}|${version}`;
}

export async function encryptCredential(
  plaintext: string,
  aad: string,
  key: CryptoKey,
  keyVersion: string,
): Promise<EncryptedCredential> {
  const nonce = randomBytes(12);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(utf8Bytes(aad)) },
    key,
    toArrayBuffer(utf8Bytes(plaintext)),
  );
  return {
    ciphertext: base64Encode(new Uint8Array(ciphertext)),
    nonce: base64Encode(nonce),
    keyVersion,
  };
}

export async function decryptCredential(
  encrypted: EncryptedCredential,
  aad: string,
  key: CryptoKey,
): Promise<string> {
  let ciphertext: Uint8Array;
  let nonce: Uint8Array;
  try {
    ciphertext = base64Decode(encrypted.ciphertext);
    nonce = base64Decode(encrypted.nonce);
  } catch {
    throw new Error("credential decryption failed: malformed stored value");
  }
  if (nonce.length !== 12) {
    throw new Error("credential decryption failed: invalid nonce");
  }
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(utf8Bytes(aad)) },
      key,
      toArrayBuffer(ciphertext),
    );
  } catch {
    // Authentication-tag failure: never fall back to plaintext (§13).
    throw new Error("credential decryption failed: authentication tag mismatch");
  }
  return utf8String(new Uint8Array(plaintext));
}
