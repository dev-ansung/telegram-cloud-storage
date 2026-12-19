// Guest upload invitations: an authorization path into the existing
// multipart engine, not a second one (TECHNICAL.md §12.4).
//
// An invitation is a stateless signed capability: one random ID, one
// owner, one size allowance, 15 minutes to redeem. Redemption is the
// only state, and it is a reservation protocol, because the claim and
// the session cannot be one transaction — the session insert is
// conditional on the owner's live-session cap and its routing snapshot
// is computed between the two. The invariants hold anyway:
//
//   1. Claim first. One row keyed by invitation ID (migration 0007),
//      storing a predetermined session ID, a hash of the guest's
//      browser-generated secret, and the file fingerprint. Concurrent
//      redemptions insert one row; everyone reads the winner's back.
//   2. Then create that exact session through createUpload, whose own
//      batch is atomic. A crash before it, a lost response after it,
//      or a 429 from the owner's session cap all leave the same
//      reservation, and the same guest retrying the same file either
//      finds the session or finishes creating it. A consumed
//      invitation with no recoverable session cannot occur.
//   3. Replay is bound to the guest secret plus the fingerprint. The
//      invitation ID alone recovers nothing, a second holder of the
//      link is refused, and a different file under one invitation is
//      refused rather than silently swapped.
//
// Invitation expiry stops new redemptions only; a redeemed guest
// recovers under the reservation's own retention, and the session
// follows the normal session TTL, budgets, dedup, and cleanup.

import type { AuthContext } from "../auth/middleware";
import {
  GUEST_SESSION_SCOPE,
  INVITATION_SCOPE,
  mintGuestSessionCapability,
  mintInvitationCapability,
  verifyCapability,
} from "../auth/signing";
import type { AppContext } from "../context";
import { newId, nowIso } from "../context";
import { sha256Hex, timingSafeEqual, utf8Bytes } from "../crypto/utils";
import {
  type RedemptionRow,
  claimRedemption,
  extendRedemption,
  findRedemption,
} from "../db/guest-redemptions";
import { findUploadSession } from "../db/repositories";
import { HttpError, badRequest, conflict, forbidden, notFound } from "../http/errors";
import {
  type UploadSessionInfo,
  createUpload,
  getUploadStatus,
  validateCreateInput,
} from "./upload-service";

/** Redemption window. Long enough to scan a QR and pick a file, short
 *  enough that a forwarded link is usually dead on arrival. */
export const INVITATION_TTL_SECONDS = 900;
/** One guest file, clamped to the configured maximum at mint and again
 *  at redemption. The owner's own uploads keep the full limit. */
export const MAX_GUEST_FILE_SIZE = 1024 * 1024 * 1024; // 1 GiB
/** Redemption rows outlive the session by this much, then cron drops
 *  them (db/guest-redemptions.ts). */
const RETENTION_GRACE_MS = 24 * 60 * 60 * 1000;

const invalidCapability = (message: string) => new HttpError(401, "invalid_capability", message);

export interface MintedInvitation {
  capability: string;
  expires_at: string;
  max_size_bytes: number;
}

/**
 * Mint an invitation for the caller's own owner. Creating *and*
 * completing uploads are both required — the guest will do both — and
 * there is no owner parameter at any layer, so root mints for its own
 * owner like everyone else. Placement is decided at redemption by the
 * normal striping; neither side pins a bot through a link.
 */
export interface InvitationClaims {
  invitationId: string;
  ownerId: string;
  maxSize: number;
  expiresAt: Date;
}

/** The claims one invitation binds, authorization included. The signed
 *  link signs them now; a memorable alias stores them and re-signs
 *  the same claims at resolution (§12.5), so both paths mint under
 *  exactly one rule and the alias never holds a capability at rest.
 *  Expiry is whole seconds, the precision the capability carries. */
export function invitationClaims(ctx: AppContext, auth: AuthContext): InvitationClaims {
  if (!auth.scopes.includes("uploads:create") || !auth.scopes.includes("uploads:complete")) {
    throw forbidden("Requesting a file requires uploads:create and uploads:complete");
  }
  return {
    invitationId: newId("inv_"),
    ownerId: auth.ownerId,
    maxSize: Math.min(MAX_GUEST_FILE_SIZE, ctx.config.maxFileSize),
    expiresAt: new Date(
      Math.floor((ctx.now().getTime() + INVITATION_TTL_SECONDS * 1000) / 1000) * 1000,
    ),
  };
}

export async function mintInvitation(
  ctx: AppContext,
  auth: AuthContext,
): Promise<MintedInvitation> {
  const claims = invitationClaims(ctx, auth);
  return {
    capability: await mintInvitationCapability(
      claims.invitationId,
      claims.ownerId,
      claims.maxSize,
      claims.expiresAt,
      ctx.signingSecret,
    ),
    expires_at: claims.expiresAt.toISOString(),
    max_size_bytes: claims.maxSize,
  };
}

export interface RedeemInput {
  invitation: string;
  guestSecret: string;
  filename: string;
  mime_type?: string;
  size: number;
}

export interface RedeemedUpload {
  info: UploadSessionInfo;
  /** Session-bound guest credential: status, complete, cancel. */
  guestCapability: string;
}

/** The row this redemption must match, claiming it first if it is new. */
async function claimOrFind(
  ctx: AppContext,
  row: RedemptionRow,
  invitationExpired: boolean,
): Promise<RedemptionRow> {
  const existing = await findRedemption(ctx.db, row.id);
  if (existing) return existing;
  if (invitationExpired) {
    throw invalidCapability("This upload link has expired. Ask for a new one.");
  }
  await claimRedemption(ctx.db, row);
  // The winner's row, ours or a concurrent caller's.
  const claimed = await findRedemption(ctx.db, row.id);
  if (!claimed) throw new HttpError(500, "internal_error", "Redemption could not be recorded");
  return claimed;
}

function checkReplay(row: RedemptionRow, secretHash: string, fingerprint: string): void {
  if (!timingSafeEqual(utf8Bytes(row.guest_secret_hash), utf8Bytes(secretHash))) {
    throw conflict(
      "This upload link was already used in another browser. Ask for a new one.",
      "invitation_redeemed",
    );
  }
  if (row.request_fingerprint !== fingerprint) {
    throw conflict(
      "This link already started an upload for a different file. Pick that file again to resume, or ask for a new link.",
      "invitation_file_mismatch",
    );
  }
}

/** The reserved session: the one that exists, or create it now. */
async function ensureSession(
  ctx: AppContext,
  row: RedemptionRow,
  file: { filename: string; mimeType: string; size: number },
): Promise<UploadSessionInfo> {
  if (await findUploadSession(ctx.db, row.upload_id)) return getUploadStatus(ctx, row.upload_id);
  if (row.expires_at <= nowIso(ctx)) {
    throw invalidCapability("This upload link has expired. Ask for a new one.");
  }
  try {
    // No channel, no failover choice, no idempotency key: placement is
    // the server's normal striping, and the predetermined ID is the
    // idempotency. Budgets and chunk caps are createUpload's own.
    return await createUpload(
      ctx,
      { filename: file.filename, mime_type: file.mimeType, size: file.size },
      { uploadId: row.upload_id, ownerId: row.owner_id },
    );
  } catch (error) {
    // A concurrent retry of the same redemption won the session insert
    // (this batch rolled back on the primary key). Anything else — the
    // owner's session cap included — propagates, reservation intact.
    if (await findUploadSession(ctx.db, row.upload_id)) return getUploadStatus(ctx, row.upload_id);
    throw error;
  }
}

export async function redeemInvitation(
  ctx: AppContext,
  input: RedeemInput,
): Promise<RedeemedUpload> {
  const capability = await verifyCapability(input.invitation, ctx.signingSecret, {
    allowExpired: true,
    now: ctx.now(),
  });
  if (
    capability.scope !== INVITATION_SCOPE ||
    !capability.methods.includes("POST") ||
    !capability.owner ||
    !Number.isSafeInteger(capability.max_size)
  ) {
    throw invalidCapability("Capability is not an upload invitation");
  }
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(input.guestSecret)) {
    throw badRequest("guest_secret must be 32-128 URL-safe characters");
  }
  // Size before any state: an oversized file must not consume the link.
  const allowance = Math.min(capability.max_size as number, ctx.config.maxFileSize);
  if (Number.isSafeInteger(input.size) && input.size > allowance) {
    throw new HttpError(413, "too_large", `This link accepts one file up to ${allowance} bytes`);
  }
  const file = validateCreateInput(ctx, {
    filename: input.filename,
    mime_type: input.mime_type,
    size: input.size,
  });
  const now = ctx.now();
  const fingerprint = await sha256Hex(
    JSON.stringify({ filename: file.filename, mime_type: file.mimeType, size: file.size }),
  );
  const secretHash = await sha256Hex(`tcs/guest-secret/v1\n${input.guestSecret}`);
  const row = await claimOrFind(
    ctx,
    {
      id: capability.sub,
      owner_id: capability.owner,
      upload_id: newId("upl_"),
      guest_secret_hash: secretHash,
      request_fingerprint: fingerprint,
      created_at: now.toISOString(),
      // Recovery window if creation is refused or never reached: the
      // session TTL (after which a capped owner's sessions have
      // expired) plus an hour. Extended below once a session exists.
      expires_at: new Date(
        now.getTime() + ctx.config.uploadTtlSeconds * 1000 + 60 * 60 * 1000,
      ).toISOString(),
    },
    capability.exp * 1000 <= now.getTime(),
  );
  if (row.owner_id !== capability.owner) throw invalidCapability("Invitation owner mismatch");
  checkReplay(row, secretHash, fingerprint);
  const info = await ensureSession(ctx, row, file);
  await extendRedemption(
    ctx.db,
    row.id,
    new Date(Date.parse(info.expires_at) + RETENTION_GRACE_MS).toISOString(),
  );
  return {
    info,
    guestCapability: await mintGuestSessionCapability(
      info.upload_id,
      row.owner_id,
      info.expires_at,
      ctx.signingSecret,
    ),
  };
}

/**
 * Authorize one guest session call. The capability names the session,
 * the method, and the owner; the session row must agree. Everything
 * else about the instance — listing, reading, deleting, admin — has no
 * guest route at all.
 */
export async function authorizeGuestSession(
  ctx: AppContext,
  token: string,
  uploadId: string,
  method: string,
): Promise<void> {
  const capability = await verifyCapability(token, ctx.signingSecret, { now: ctx.now() });
  if (
    capability.scope !== GUEST_SESSION_SCOPE ||
    capability.sub !== uploadId ||
    !capability.methods.includes(method) ||
    !capability.owner
  ) {
    throw invalidCapability("Capability does not authorize this upload");
  }
  const session = await findUploadSession(ctx.db, uploadId);
  if (!session || session.owner_id !== capability.owner) throw notFound("Upload session not found");
}
