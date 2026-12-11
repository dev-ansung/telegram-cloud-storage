// Consistent-hash ring and candidate ordering (TECHNICAL.md §5.1).
// Deterministic ring: each destination's score is the minimum SHA-256
// hash over its virtual nodes, keyed by the upload id. `priority` has
// exactly one meaning here — the virtual-node count (weight) for the
// destination, clamped to [1, 1000]. The same upload id and the same
// pool always produce the same candidate order, so a persisted snapshot
// reproduces the order without consulting the current ring.

import { sha256Hex } from "../crypto/utils";

export interface PoolEntry {
  id: string;
  name: string;
  priority: number;
}

const MAX_VIRTUAL_NODES = 1000;

function virtualNodeCount(priority: number): number {
  if (!Number.isFinite(priority)) return 1;
  return Math.min(MAX_VIRTUAL_NODES, Math.max(1, Math.floor(priority)));
}

async function entryScore(uploadId: string, entry: PoolEntry): Promise<string> {
  const vnodes = virtualNodeCount(entry.priority);
  let best: string | null = null;
  for (let v = 0; v < vnodes; v++) {
    const hash = await sha256Hex(`${uploadId}|${entry.id}|${v}`);
    if (best === null || hash < best) best = hash;
  }
  return best ?? "";
}

export async function selectCandidates(uploadId: string, pool: PoolEntry[]): Promise<PoolEntry[]> {
  if (pool.length === 0) return [];
  const scored = await Promise.all(
    pool.map(async (entry) => ({ entry, score: await entryScore(uploadId, entry) })),
  );
  scored.sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : 0));
  return scored.map((s) => s.entry);
}
