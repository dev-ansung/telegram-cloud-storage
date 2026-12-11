// Consistent-hash ring and candidate ordering (TECHNICAL.md §5.1).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

export interface PoolEntry {
  id: string;
  name: string;
  priority: number;
}

export function selectCandidates(_uploadId: string, _pool: PoolEntry[]): PoolEntry[] {
  throw new Error("not implemented: consistent-hash routing (TECHNICAL.md §5.1)");
}
