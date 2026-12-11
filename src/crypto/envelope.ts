// AES-256-GCM encryption/decryption and key-version handling (TECHNICAL.md §13).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

export interface EncryptedCredential {
  ciphertext: string;
  nonce: string;
  keyVersion: string;
}

export async function encryptCredential(
  _plaintext: string,
  _aad: string,
  _key: CryptoKey,
  _keyVersion: string,
): Promise<EncryptedCredential> {
  throw new Error("not implemented: AES-256-GCM credential encryption (TECHNICAL.md §13)");
}

export async function decryptCredential(
  _encrypted: EncryptedCredential,
  _aad: string,
  _key: CryptoKey,
): Promise<string> {
  throw new Error("not implemented: AES-256-GCM credential decryption (TECHNICAL.md §13)");
}
