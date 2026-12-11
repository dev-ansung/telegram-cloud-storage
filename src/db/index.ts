// Parameterized D1 queries and transaction helpers (TECHNICAL.md §3.1, §7.3).
// Scaffold stub — see TECHNICAL.md. Not implemented yet; do not
// treat this as working behaviour.

export type Db = D1Database;

export function assertDb(db: unknown): asserts db is D1Database {
  if (db === null || typeof db !== "object") {
    throw new Error("D1 binding is missing");
  }
}
