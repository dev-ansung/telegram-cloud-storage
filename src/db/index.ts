// Parameterized D1 queries and transaction helpers (TECHNICAL.md §3.1, §7.3).
// All SQL uses bound parameters exclusively. State transitions that must
// commit together use D1 batch(), which is atomic. A D1 transaction is
// NEVER held open while calling Telegram: Telegram side effects happen
// outside batch() calls, and uncertain outcomes are recorded in the
// cleanup/reconciliation tables instead (TECHNICAL.md §2 rule 6, §8.3).

export type Db = D1Database;

export function assertDb(db: unknown): asserts db is D1Database {
  if (db === null || typeof db !== "object" || typeof (db as D1Database).prepare !== "function") {
    throw new Error("D1 binding is missing");
  }
}

export function nowIso(date = new Date()): string {
  return date.toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}${crypto.randomUUID()}`;
}

/** Run a single bound statement; returns rows changed / meta. */
export async function run(db: D1Database, sql: string, ...params: unknown[]): Promise<D1Result> {
  const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql);
  return stmt.run();
}

/** First row or null. */
export async function first<T>(
  db: D1Database,
  sql: string,
  ...params: unknown[]
): Promise<T | null> {
  const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql);
  const row = await stmt.first<T>();
  return row ?? null;
}

/** All rows (empty array when none). */
export async function all<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T[]> {
  const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql);
  const result = await stmt.all<T>();
  return result.results ?? [];
}

/**
 * Execute prepared statements atomically via D1 batch(). Each entry is
 * [sql, params]. Returns the number of rows changed per statement.
 */
export async function batch(
  db: D1Database,
  statements: Array<[string, unknown[]]>,
): Promise<number[]> {
  const prepared = statements.map(([sql, params]) =>
    params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql),
  );
  const results = await db.batch(prepared);
  return results.map((r) => r.meta?.changes ?? 0);
}

/**
 * Conditional update helper: runs an UPDATE with a version/state guard
 * and returns true when exactly one row changed (compare-and-swap).
 */
export async function casUpdate(
  db: D1Database,
  sql: string,
  ...params: unknown[]
): Promise<boolean> {
  const result = await run(db, sql, ...params);
  return (result.meta?.changes ?? 0) === 1;
}
