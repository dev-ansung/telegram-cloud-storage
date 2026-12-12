// Chunk striping placement (TECHNICAL.md §5.1). Chunks of one upload
// are assigned across the enabled bots by smooth weighted round-robin:
// `priority` is the weight, so a bot with twice the priority receives
// twice the chunks over a long file, while a short file still spreads
// as evenly as the weights allow (10 parts over 4 equal bots land
// 3/3/2/2). Entry order is the caller's candidate order — the first
// entry takes part 0, which keeps single-chunk files on the same
// destination the consistent-hash placement would have picked.
//
// Parallelism comes only from multiple bots: clients send one part in
// flight per bot, never concurrent parts to one bot.

import type { PoolEntry } from "./router";

function weightOf(entry: PoolEntry): number {
  if (!Number.isFinite(entry.priority)) return 1;
  return Math.min(1000, Math.max(1, Math.floor(entry.priority)));
}

/**
 * Assign `count` parts to pool entries, returning one channel id per
 * part in part order. Smooth weighted round-robin (the nginx
 * algorithm): each step adds every weight to a running score, picks
 * the highest, and subtracts the total weight from the winner, which
 * interleaves picks instead of bursting them per bot.
 */
export function assignParts(entries: PoolEntry[], count: number): string[] {
  if (entries.length === 0 || count <= 0) return [];
  const weights = entries.map(weightOf);
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  const scores = entries.map(() => 0);
  const assigned: string[] = [];
  for (let part = 0; part < count; part++) {
    let best = 0;
    for (let i = 0; i < entries.length; i++) {
      scores[i] = (scores[i] ?? 0) + (weights[i] ?? 1);
      if ((scores[i] ?? 0) > (scores[best] ?? 0)) best = i;
    }
    scores[best] = (scores[best] ?? 0) - totalWeight;
    const entry = entries[best];
    if (entry) assigned.push(entry.id);
  }
  return assigned;
}
