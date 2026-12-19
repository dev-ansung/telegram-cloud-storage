// Who may touch a file, session, or cleanup job (migration 0006).
//
// One rule, enforced in the shared services so REST and MCP inherit it:
// direct access by ID is the owner's, plus root (the full 12-scope
// token) for anything, system rows included. Everyone else gets the
// same 404 as a row that does not exist, never a 403 that would confirm
// the ID. Normal listing is stricter and lives in the list query: own
// owner only for everyone, root included, with the admin endpoints as
// the one all-owners view.
//
// A null actor is trusted internal work, never an unauthenticated
// caller: cron (cleanup, expiry, telemetry archive) and the signed
// transfer routes, where the capability the route already verified is
// the authorization. Minting a capability goes through an authenticated
// actor and is checked, using one is not, which is what makes a signed
// link shareable. Every bearer path (REST, MCP, telemetry) sets the
// actor before calling a service.

import { SCOPES } from "./api-tokens";
import type { AuthContext } from "./middleware";

/** Root: the full 12-scope set, whichever owner the token belongs to. */
export function isRoot(actor: AuthContext): boolean {
  return SCOPES.every((scope) => actor.scopes.includes(scope));
}

/**
 * May this actor access a row owned by `ownerId` (null = system)
 * directly by ID? False must be reported as not found.
 */
export function canAccess(actor: AuthContext | null, ownerId: string | null): boolean {
  if (actor === null) return true;
  return ownerId === actor.ownerId || isRoot(actor);
}
