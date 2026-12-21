// Content-claim coordination for chunk deduplication (issue #7,
// TECHNICAL.md §8.7). Sequential duplicates simply hit the atomic reuse
// insert in db/physical-chunks.ts — the one place reuse eligibility is
// defined. Reuse is global across owners on purpose: the digest is
// computed from bytes the uploader just sent, so no content crosses
// the boundary and access stays per-file (a hit does reveal that the
// same chunk exists somewhere, the accepted price of dedup). This
// module only handles the concurrent case: the first
// uploader of new content claims its key while sending, others poll
// briefly for the confirmed chunk. If the claim vanishes (send failed)
// or the wait expires, the caller sends its own copy. A duplicate
// physical document under a slow race is correct, just not perfectly
// deduplicated; there is no lease or coordinator subsystem.

import type { AppContext } from "../context";
import { nowIso } from "../context";
import { deleteContentClaim, insertReusedPart } from "../db/physical-chunks";
import {
  type UploadPartRow,
  deleteIdempotencyKey,
  findIdempotencyKey,
  findUploadPart,
  insertIdempotencyKey,
} from "../db/repositories";

const CLAIM_TTL_MS = 5 * 60_000;
// Each poll is 2 D1 queries against the per-invocation limit
// (50 on the free D1 page): 8 polls 2 s apart waits as long as
// 30 at 500 ms did, for 16 queries instead of 60.
const POLL_ATTEMPTS = 8;
const POLL_MS = 2_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface DedupOutcome {
  /** The reused staging row, or null when the caller must send. */
  reused: UploadPartRow | null;
  /** Release the content claim, if this caller holds one. */
  release: () => Promise<void>;
}

const NO_RELEASE = async (): Promise<void> => {};

/**
 * Try reuse, then claim the content key, then poll a concurrent
 * claimant. Only confirmed, recorded chunks can be reused; an
 * ambiguous Telegram send (#3) records nothing and counts for nobody.
 */
export async function acquireChunkContent(
  ctx: AppContext,
  uploadId: string,
  partNumber: number,
  sha256: string,
  sizeBytes: number,
): Promise<DedupOutcome> {
  const tryReuse = async (): Promise<UploadPartRow | null> => {
    const hit = await insertReusedPart(
      ctx.db,
      uploadId,
      partNumber,
      sha256,
      sizeBytes,
      nowIso(ctx),
    );
    return hit ? findUploadPart(ctx.db, uploadId, partNumber) : null;
  };

  const immediate = await tryReuse();
  if (immediate) return { reused: immediate, release: NO_RELEASE };

  const key = `dedup:${sha256}:${sizeBytes}`;
  const owner = `${uploadId}:${partNumber}`;
  const prior = await findIdempotencyKey(ctx.db, key);
  if (prior && new Date(prior.expires_at).getTime() <= ctx.now().getTime()) {
    await deleteIdempotencyKey(ctx.db, key);
  }
  const claimed = await insertIdempotencyKey(ctx.db, {
    key,
    operation: "dedup:content",
    request_fingerprint: sha256,
    resource_id: owner,
    created_at: nowIso(ctx),
    expires_at: new Date(ctx.now().getTime() + CLAIM_TTL_MS).toISOString(),
  });
  if (claimed) {
    // A chunk may have landed between the reuse miss and the claim.
    const landed = await tryReuse();
    if (landed) {
      await deleteContentClaim(ctx.db, key, owner);
      return { reused: landed, release: NO_RELEASE };
    }
    return { reused: null, release: () => deleteContentClaim(ctx.db, key, owner) };
  }

  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
    await sleep(POLL_MS);
    const reused = await tryReuse();
    if (reused) return { reused, release: NO_RELEASE };
    if (!(await findIdempotencyKey(ctx.db, key))) break; // claimant failed
  }
  // Slow claimant or expired wait: send our own confirmed copy.
  return { reused: null, release: NO_RELEASE };
}
