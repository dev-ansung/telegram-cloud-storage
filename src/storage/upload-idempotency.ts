// Upload-create idempotency, scoped by owner (§8.1 step 6, migration
// 0006). The idempotency_keys table is shared: part reservations
// (`part:...`) and dedup content claims (`dedup:...`) are global on
// purpose, and its primary key is the key alone. So ownership is key
// composition, not a column: a create key is stored as
// `uploads:create:<owner>:<client key>` (`system` when there is no
// actor). Owner IDs contain no colon, so the composition is
// unambiguous, the same client key under two owners is two rows, and
// neither reservations nor dedup claims are touched. A column would
// have meant rebuilding the table around a composite key whose NULLs
// (the global claims) SQLite treats as distinct, silently un-claiming
// dedup.
//
// Keys stored before 0006 are the raw client key. They are still
// honoured, but only for the owner of the session they name, so an
// in-flight upload survives the deploy and another owner replaying the
// same string learns nothing and simply starts its own session.

import type { AppContext } from "../context";
import {
  type IdempotencyRow,
  type UploadSessionRow,
  findIdempotencyKey,
  findUploadSession,
} from "../db/repositories";
import { conflict } from "../http/errors";

const OPERATION = "uploads:create";

/** Stored form of a client create key for this caller. */
export function scopedUploadKey(ctx: AppContext, clientKey: string): string {
  return `${OPERATION}:${ctx.actor?.ownerId ?? "system"}:${clientKey}`;
}

function checkFingerprint(row: IdempotencyRow, fingerprint: string): void {
  if (row.request_fingerprint !== fingerprint) {
    throw conflict(
      "Idempotency-Key was already used with a different request",
      "idempotency_conflict",
    );
  }
}

/**
 * The session this key already created for this caller, or null to
 * create one. Same key with a different request conflicts, as before,
 * but only within the caller's own scope.
 */
export async function findIdempotentSessionRow(
  ctx: AppContext,
  clientKey: string,
  fingerprint: string,
): Promise<UploadSessionRow | null> {
  const scoped = await findIdempotencyKey(ctx.db, scopedUploadKey(ctx, clientKey));
  if (scoped?.operation === OPERATION) {
    checkFingerprint(scoped, fingerprint);
    return findUploadSession(ctx.db, scoped.resource_id);
  }
  const legacy = await findIdempotencyKey(ctx.db, clientKey);
  if (legacy?.operation !== OPERATION) return null;
  const session = await findUploadSession(ctx.db, legacy.resource_id);
  // Owner first, fingerprint second: another owner's key must not even
  // produce a conflict that confirms the string was used.
  if (!session || session.owner_id !== (ctx.actor?.ownerId ?? null)) return null;
  checkFingerprint(legacy, fingerprint);
  return session;
}
