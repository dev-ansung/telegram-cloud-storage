// API-token generation, hashing, verification, revocation (TECHNICAL.md §12.1).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

export interface ApiToken {
  id: string;
  name: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string | null;
}

export function generateApiToken(): string {
  throw new Error("not implemented: API-token generation (TECHNICAL.md §12.1)");
}

export async function hashApiToken(_token: string): Promise<string> {
  throw new Error("not implemented: API-token hashing (TECHNICAL.md §12.1)");
}

export async function verifyApiToken(_token: string, _db: D1Database): Promise<ApiToken | null> {
  throw new Error("not implemented: API-token verification (TECHNICAL.md §12.1)");
}
