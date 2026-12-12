// Encrypted telemetry archive format (TECHNICAL.md §17).
//
// Plaintext is JSONL (one uniform event per line), gzipped, then
// AES-256-GCM encrypted under a domain-separated subkey derived from
// MASTER_ENCRYPTION_KEY via HKDF. AAD binds ciphertext to the archive
// day and schema version. The nonce and key version live in the
// telemetry_archives manifest; the archive file itself is a regular
// visible storage file containing ciphertext only.

import { base64Decode, base64Encode, randomBytes, toArrayBuffer, utf8Bytes } from "../crypto/utils";

export const TELEMETRY_SCHEMA_VERSION = 1;

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.length;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([toArrayBuffer(bytes)])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return collect(stream);
}

export async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([toArrayBuffer(bytes)])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return collect(stream);
}

/** HKDF subkey for telemetry archives, domain-separated from the
 * credential-encryption use of the master key. */
export async function deriveArchiveKey(masterKeyBytes: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", toArrayBuffer(masterKeyBytes), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(utf8Bytes("telegram-cloud-storage")),
      info: toArrayBuffer(utf8Bytes("telemetry-archive-v1")),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function archiveAad(day: string, schemaVersion: number): Uint8Array {
  return utf8Bytes(`telemetry-archive|${day}|${schemaVersion}`);
}

export interface EncryptedArchive {
  ciphertext: Uint8Array;
  nonce: string;
}

export async function encryptArchive(
  masterKeyBytes: Uint8Array,
  day: string,
  schemaVersion: number,
  gzippedPlaintext: Uint8Array,
): Promise<EncryptedArchive> {
  const key = await deriveArchiveKey(masterKeyBytes);
  const nonce = randomBytes(12);
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(nonce),
      additionalData: toArrayBuffer(archiveAad(day, schemaVersion)),
    },
    key,
    toArrayBuffer(gzippedPlaintext),
  );
  return { ciphertext: new Uint8Array(ciphertext), nonce: base64Encode(nonce) };
}

export async function decryptArchive(
  masterKeyBytes: Uint8Array,
  day: string,
  schemaVersion: number,
  nonceBase64: string,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  const key = await deriveArchiveKey(masterKeyBytes);
  let nonce: Uint8Array;
  try {
    nonce = base64Decode(nonceBase64);
  } catch {
    throw new Error("telemetry archive decryption failed: malformed nonce");
  }
  if (nonce.length !== 12) {
    throw new Error("telemetry archive decryption failed: invalid nonce");
  }
  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(nonce),
        additionalData: toArrayBuffer(archiveAad(day, schemaVersion)),
      },
      key,
      toArrayBuffer(ciphertext),
    );
    return new Uint8Array(plaintext);
  } catch {
    // Wrong key, wrong day/AAD, or tampered ciphertext: never fall
    // back to partial plaintext.
    throw new Error("telemetry archive decryption failed: authentication tag mismatch");
  }
}
