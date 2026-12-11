// Immutable credential versions and rotation lifecycle (TECHNICAL.md §4.3).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

export async function rotateCredential(_db: D1Database, _channelId: string, _token: string): Promise<string> {
  throw new Error("not implemented: credential rotation (TECHNICAL.md §4.3)");
}

export async function retireCredential(_db: D1Database, _credentialId: string): Promise<void> {
  throw new Error("not implemented: credential retirement (TECHNICAL.md §4.3)");
}
