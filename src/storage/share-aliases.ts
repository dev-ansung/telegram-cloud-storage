// Memorable sharing URLs: capability aliasing, an indirection layer
// over the signed links (TECHNICAL.md §12.5, issue #14).
//
// An alias is a short name for one capability's claims, never a second
// transfer engine and never a capability at rest. A download row
// holds the file and a fixed expiry; a guest row holds the invitation
// claims. Resolution validates the row, re-signs those exact claims —
// same expiry, same invitation identity, every time — and redirects
// into the existing signed path. So expiry, scope, redemption, Range,
// and cleanup are all the signed link's own, unchanged; the only new
// state is the name, and the only new power is revoking it.
//
// What the name costs is stated where it belongs (SECURITY.md): a
// generated alias is ~64 bits inside the link's short expiry, not a
// signed link's unguessability, and the alias itself rides in a path,
// so platform access logs can hold it. Custom names are guessable by
// construction: downloads only, explicit public opt-in, and no layer
// of this file will mint one for a guest upload.

import type { AuthContext } from "../auth/middleware";
import { canAccess } from "../auth/ownership";
import {
  mintDownloadCapabilityAt,
  mintInvitationCapability,
  signingKeyGeneration,
} from "../auth/signing";
import type { AppContext } from "../context";
import { findFileById } from "../db/repositories";
import { type AliasRow, findAlias, insertAlias, revokeAliasRow } from "../db/share-aliases";
import { HttpError, badRequest, conflict, forbidden, notFound, rateLimited } from "../http/errors";
import { invitationClaims } from "./guest-upload";
import { generateAlias, isAliasShape, normalizeCustomAlias } from "./share-alias-names";

/** Generated-name attempts before giving up. At 64 bits one collision
 *  is already astonishing; five is a broken random source, not luck. */
const GENERATED_ATTEMPTS = 5;

export interface MintedAlias {
  alias: string;
  /** Path only; the route makes it absolute. */
  path: string;
  expires_at: string;
  custom: boolean;
  max_size_bytes?: number;
}

/** What a mint decides. The key generation is not the caller's to
 *  choose: it is read off the live signing secret at insert. */
type AliasTarget = Omit<AliasRow, "alias" | "revoked_at" | "key_generation">;

/** One row, bound to the signing-secret generation that minted it. */
async function boundRow(ctx: AppContext, target: AliasTarget, alias: string): Promise<AliasRow> {
  return {
    ...target,
    alias,
    revoked_at: null,
    key_generation: await signingKeyGeneration(ctx.signingSecret),
  };
}

const limitError = () =>
  rateLimited("Too many memorable links for now — let some expire, or use a signed link.");

/** Claim a generated name for one target, retrying collisions with a
 *  fresh draw. The generator is injectable so the retry is testable
 *  without waiting for a 64-bit coincidence. */
export async function claimGeneratedAlias(
  ctx: AppContext,
  target: AliasTarget,
  generate: () => string = () => generateAlias(),
): Promise<string> {
  for (let attempt = 0; attempt < GENERATED_ATTEMPTS; attempt++) {
    const alias = generate();
    const result = await insertAlias(
      ctx.db,
      await boundRow(ctx, target, alias),
      ctx.now().toISOString(),
    );
    if (result === "inserted") return alias;
    if (result === "limit") throw limitError();
  }
  throw new HttpError(503, "unavailable", "Could not find a free link name — try again.");
}

/** Whole seconds, the precision a capability carries: the stored
 *  expiry and the signed one are then the same instant, exactly. */
function expiryAfter(ctx: AppContext, ttlSeconds: number): Date {
  return new Date(Math.floor((ctx.now().getTime() + ttlSeconds * 1000) / 1000) * 1000);
}

/**
 * Mint a download alias for one file. Same authorization as the signed
 * link — the route required files:download, the file must be active
 * and visible to the caller — and the same expiry the signed link
 * would have had. A custom name additionally requires the caller's
 * explicit public opt-in; without it the name is refused, not
 * silently generated instead.
 */
export async function mintDownloadAlias(
  ctx: AppContext,
  auth: AuthContext,
  fileId: string,
  request: { alias?: unknown; public?: unknown },
): Promise<MintedAlias> {
  const file = await findFileById(ctx.db, fileId);
  if (!file || file.status !== "active" || !canAccess(ctx.actor, file.owner_id)) {
    throw notFound("File not found or not visible");
  }
  const expiresAt = expiryAfter(ctx, ctx.config.downloadTtlSeconds);
  const target: AliasTarget = {
    type: "download",
    owner_id: auth.ownerId,
    file_id: file.id,
    file_owner_id: file.owner_id,
    invitation_id: null,
    max_size: null,
    custom: request.alias === undefined ? 0 : 1,
    created_at: ctx.now().toISOString(),
    expires_at: expiresAt.toISOString(),
  };
  let alias: string;
  if (request.alias === undefined) {
    alias = await claimGeneratedAlias(ctx, target);
  } else {
    if (request.public !== true) {
      throw badRequest(
        "A chosen name is guessable: pass public: true to confirm anyone who guesses it can download this file until it expires",
      );
    }
    alias = normalizeCustomAlias(request.alias);
    const result = await insertAlias(
      ctx.db,
      await boundRow(ctx, target, alias),
      ctx.now().toISOString(),
    );
    // Taken is taken: live, expired, and revoked names answer alike,
    // and none of them will ever point at anything else.
    if (result === "collision") throw conflict("That name is taken. Pick another.", "alias_taken");
    if (result === "limit") throw limitError();
  }
  return {
    alias,
    path: `/s/${alias}`,
    expires_at: expiresAt.toISOString(),
    custom: target.custom === 1,
  };
}

/**
 * Mint a guest-upload alias: generated, always. The invitation claims
 * come from the one minting rule (uploads:create + uploads:complete,
 * the caller's own owner, 15 minutes, 1 GiB clamp); a caller asking
 * for a chosen name is refused here, whatever any client offered.
 */
export async function mintGuestAlias(
  ctx: AppContext,
  auth: AuthContext,
  request: { alias?: unknown },
): Promise<MintedAlias> {
  if (request.alias !== undefined) {
    throw badRequest(
      "Upload links cannot have chosen names — a guessable upload link is an open door",
    );
  }
  const claims = invitationClaims(ctx, auth);
  const alias = await claimGeneratedAlias(ctx, {
    type: "guest",
    owner_id: claims.ownerId,
    file_id: null,
    file_owner_id: null,
    invitation_id: claims.invitationId,
    max_size: claims.maxSize,
    custom: 0,
    created_at: ctx.now().toISOString(),
    expires_at: claims.expiresAt.toISOString(),
  });
  return {
    alias,
    path: `/u/${alias}`,
    expires_at: claims.expiresAt.toISOString(),
    custom: false,
    max_size_bytes: claims.maxSize,
  };
}

/** The live row for one resolver, or the one generic 404. Missing,
 *  malformed, expired, revoked, tombstoned, the other type, and a
 *  row minted under another signing-secret generation are
 *  indistinguishable from outside — the resolver is no oracle. The
 *  name is opaque here: a shape gate and a primary-key lookup, never
 *  a parse of how some generator built it, so changing the naming
 *  scheme can never strand names already minted. */
async function liveAlias(ctx: AppContext, raw: string, type: AliasRow["type"]): Promise<AliasRow> {
  // Names are stored lowercase and the alphabet is lowercase, so a
  // phone that capitalized the first letter still lands — no entropy
  // was ever in the case.
  const alias = raw.toLowerCase();
  if (!isAliasShape(alias)) throw notFound();
  const row = await findAlias(ctx.db, alias);
  if (
    !row ||
    row.type !== type ||
    row.revoked_at !== null ||
    row.expires_at <= ctx.now().toISOString()
  ) {
    throw notFound();
  }
  // Rotation revokes short links like every signed link: claims
  // minted under the old secret are never re-signed under the new
  // one. NULL (pre-0009) fails closed the same way.
  if (row.key_generation !== (await signingKeyGeneration(ctx.signingSecret))) {
    throw notFound();
  }
  return row;
}

/** GET /s/:alias — the file must still be the file that was shared:
 *  active, same owner. The signed URL underneath carries the alias's
 *  stored expiry exactly, so resolution never renews anything. */
export async function resolveDownloadAlias(ctx: AppContext, alias: string): Promise<string> {
  const row = await liveAlias(ctx, alias, "download");
  if (!row.file_id) throw notFound();
  const file = await findFileById(ctx.db, row.file_id);
  if (!file || file.status !== "active" || file.owner_id !== row.file_owner_id) throw notFound();
  const capability = await mintDownloadCapabilityAt(
    file.id,
    new Date(row.expires_at),
    ctx.signingSecret,
  );
  return `/transfer/downloads/${file.id}?token=${capability}`;
}

/** GET /u/:alias — re-sign the stored invitation claims. Signing is
 *  deterministic, so every resolution is the identical invitation:
 *  one identity, one redemption, the §12.4 guarantees untouched. The
 *  capability rides in the fragment, never a query string. */
export async function resolveGuestAlias(ctx: AppContext, alias: string): Promise<string> {
  const row = await liveAlias(ctx, alias, "guest");
  if (!row.invitation_id || row.max_size === null) throw notFound();
  const capability = await mintInvitationCapability(
    row.invitation_id,
    row.owner_id,
    row.max_size,
    new Date(row.expires_at),
    ctx.signingSecret,
  );
  return `/request#${capability}`;
}

/**
 * Revoke one alias: future resolution stops; a signed URL already
 * issued and a guest session already redeemed run to their own expiry,
 * which is the documented limit of revoking a name. The minter's
 * owner may revoke, the file's owner may revoke a download alias to
 * their file, root may revoke anything — everyone else gets the same
 * 404 as a name that never existed. Scope follows the type, so a
 * read-only token revokes nothing.
 */
export async function revokeAlias(
  ctx: AppContext,
  auth: AuthContext,
  alias: string,
): Promise<void> {
  const row = isAliasShape(alias) ? await findAlias(ctx.db, alias) : null;
  if (!row || (!canAccess(auth, row.owner_id) && auth.ownerId !== row.file_owner_id)) {
    throw notFound();
  }
  const scope = row.type === "download" ? "files:download" : "uploads:create";
  if (!auth.scopes.includes(scope)) throw forbidden(`Revoking this link requires ${scope}`);
  await revokeAliasRow(ctx.db, alias, ctx.now().toISOString());
}
