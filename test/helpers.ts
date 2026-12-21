// Test-only helpers. No live Cloudflare or Telegram calls are made here.
//
// FakeD1 wraps Node's built-in SQLite (node:sqlite) behind the
// D1Database interface, so the real migration SQL and the real
// parameterized queries from src/ run against a real SQL engine in
// tests. It is test-only: production code uses the Workers D1 binding.

import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
// node:sqlite has no bundled types here; describe the constructor shape
// structurally instead of casting through any.
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (path: string) => SqliteDb;
};

type SqliteDb = {
  exec: (sql: string) => void;
  prepare: (sql: string) => {
    get: (...params: unknown[]) => Record<string, unknown> | undefined;
    all: (...params: unknown[]) => Record<string, unknown>[];
    run: (...params: unknown[]) => { changes: number; lastInsertRowid: number | bigint };
  };
};

function plain(row: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!row) return null;
  return { ...row };
}

export class FakeD1Statement {
  readonly #db: SqliteDb;
  readonly #sql: string;
  #params: unknown[] = [];

  constructor(db: SqliteDb, sql: string) {
    this.#db = db;
    this.#sql = sql;
  }

  bind(...params: unknown[]): this {
    this.#params = params;
    return this;
  }

  async first<T>(): Promise<T | null> {
    const row = this.#db.prepare(this.#sql).get(...this.#params);
    return (plain(row) as T | null) ?? null;
  }

  async all<T>(): Promise<{ results: T[]; success: boolean; meta: Record<string, unknown> }> {
    const rows = this.#db.prepare(this.#sql).all(...this.#params);
    return { results: rows.map((r) => ({ ...r }) as T), success: true, meta: {} };
  }

  async run(): Promise<{ success: boolean; meta: { changes: number }; results: unknown[] }> {
    // Real D1 returns a SELECT's rows from run()/batch() too.
    if (/^\s*(SELECT|WITH)\b/i.test(this.#sql)) {
      const rows = this.#db.prepare(this.#sql).all(...this.#params);
      return { success: true, meta: { changes: 0 }, results: rows.map((r) => ({ ...r })) };
    }
    const result = this.#db.prepare(this.#sql).run(...this.#params);
    return { success: true, meta: { changes: result.changes }, results: [] };
  }
}

export class FakeD1 {
  readonly #db: SqliteDb;
  #batchQueue: Promise<unknown> = Promise.resolve();

  constructor() {
    this.#db = new DatabaseSync(":memory:");
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }

  prepare(sql: string): FakeD1Statement {
    return new FakeD1Statement(this.#db, sql);
  }

  async batch(
    statements: FakeD1Statement[],
  ): Promise<Array<{ success: boolean; meta: { changes: number }; results: unknown[] }>> {
    // D1 batch() is atomic and D1 serializes writes; one SQLite
    // connection here would otherwise see BEGIN inside BEGIN when two
    // requests batch concurrently, so queue batches like D1 does.
    const run = () => this.#batchNow(statements);
    const result = this.#batchQueue.then(run, run);
    this.#batchQueue = result.catch(() => {});
    return result;
  }

  async #batchNow(
    statements: FakeD1Statement[],
  ): Promise<Array<{ success: boolean; meta: { changes: number }; results: unknown[] }>> {
    this.#db.exec("BEGIN");
    try {
      const results = [];
      for (const stmt of statements) results.push(await stmt.run());
      this.#db.exec("COMMIT");
      return results;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}

/** Fresh in-memory D1 with every real migration applied in order. */
export function createTestDb(): D1Database {
  const fake = new FakeD1();
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    const migration = readFileSync(join(dir, file), "utf-8");
    for (const statement of migration.split(";")) {
      const trimmed = statement.trim();
      if (trimmed) fake.exec(trimmed);
    }
  }
  return fake as unknown as D1Database;
}
