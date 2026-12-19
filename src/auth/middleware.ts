// Bearer authentication and scope enforcement (TECHNICAL.md §12).
// Tool visibility is not authorization: every management handler enforces
// its scope here, matching its REST equivalent.

import { forbidden, unauthorized } from "../http/errors";
import { verifyApiToken } from "./api-tokens";

export interface AuthContext {
  tokenId: string;
  name: string;
  scopes: string[];
  /** Owner the token acts for; every ownership check reads this. */
  ownerId: string;
  ownerName: string;
}

export async function authenticate(
  request: Request,
  db: D1Database,
  now: string,
): Promise<AuthContext> {
  const header = request.headers.get("Authorization");
  if (!header || !header.startsWith("Bearer ")) {
    throw unauthorized();
  }
  const token = header.slice("Bearer ".length).trim();
  if (!token) throw unauthorized();
  const verified = await verifyApiToken(token, db, now);
  if (!verified) throw unauthorized();
  return {
    tokenId: verified.id,
    name: verified.name,
    scopes: verified.scopes,
    ownerId: verified.ownerId,
    ownerName: verified.ownerName,
  };
}

export function requireScope(auth: AuthContext, scope: string): void {
  if (!auth.scopes.includes(scope)) throw forbidden();
}

export function hasScope(auth: AuthContext, scope: string): boolean {
  return auth.scopes.includes(scope);
}
