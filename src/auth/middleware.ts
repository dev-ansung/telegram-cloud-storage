// Bearer authentication and scope enforcement (TECHNICAL.md §12).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

export interface AuthContext {
  tokenId: string;
  scopes: string[];
}

export async function authenticate(_request: Request, _db: D1Database): Promise<AuthContext> {
  throw new Error("not implemented: bearer authentication (TECHNICAL.md §12)");
}

export function requireScope(_auth: AuthContext, _scope: string): void {
  throw new Error("not implemented: scope enforcement (TECHNICAL.md §12.2)");
}
