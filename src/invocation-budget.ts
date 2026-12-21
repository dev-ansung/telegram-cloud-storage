// Per-invocation platform budget for background work
// (TECHNICAL.md §10.2, DESIGN.md §12). Cloudflare's D1 limits page gives the
// free plan 50 D1 queries per Worker invocation (one db.batch() is
// one query); the Workers limits page gives 50 external subrequests
// and 1,000 to internal services. Those pages disagree about D1, so
// cron budgets to the smaller number: a run that fits 50 fits either
// reading, and a backlog simply drains over more runs.
//
// The counter wraps the D1 binding and counts executions, not
// statements prepared: first/all/run/raw are one query each, batch()
// is one however many statements it carries. Callers reserve the
// worst case of the next unit of work (plus finalization and the
// steps that must still run) before starting it, so the limit is
// never discovered by hitting it.

export const FREE_D1_QUERIES_PER_INVOCATION = 50;
export const FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION = 50;

export class InvocationBudget {
  d1Used = 0;
  readonly #externalBaseline: number;

  constructor(externalCallsSoFar = 0) {
    this.#externalBaseline = externalCallsSoFar;
  }

  /** External (Telegram) attempts since this budget started. */
  externalUsed(externalCallsSoFar: number): number {
    return externalCallsSoFar - this.#externalBaseline;
  }

  canAffordD1(queries: number): boolean {
    return this.d1Used + queries <= FREE_D1_QUERIES_PER_INVOCATION;
  }

  canAffordExternal(externalCallsSoFar: number, attempts: number): boolean {
    return (
      this.externalUsed(externalCallsSoFar) + attempts <= FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION
    );
  }
}

/** Wrap a D1 binding so every execution lands in `budget`. */
export function countedDb(db: D1Database, budget: InvocationBudget): D1Database {
  // batch() must hand the binding its own statements (real D1 rejects
  // wrappers), so remember what each wrapper stands for.
  const inner = new WeakMap<object, D1PreparedStatement>();
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const counted =
      <A extends unknown[], R>(fn: (...args: A) => R) =>
      (...args: A): R => {
        budget.d1Used++;
        return fn(...args);
      };
    const wrapped = {
      bind: (...params: unknown[]) => wrap(stmt.bind(...params)),
      first: counted(stmt.first.bind(stmt)),
      all: counted(stmt.all.bind(stmt)),
      run: counted(stmt.run.bind(stmt)),
      raw: stmt.raw ? counted(stmt.raw.bind(stmt)) : undefined,
    };
    inner.set(wrapped, stmt);
    return wrapped as unknown as D1PreparedStatement;
  };
  return {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: (statements: D1PreparedStatement[]) => {
      budget.d1Used++; // one batch() is one D1 query, any statement count
      return db.batch(statements.map((s) => inner.get(s) ?? s));
    },
    exec: (sql: string) => {
      budget.d1Used++;
      return db.exec(sql);
    },
    dump: () => db.dump(),
  } as unknown as D1Database;
}

/**
 * A clone of `ctx` whose D1 executions are counted, or `ctx` itself
 * when it already carries a budget (cron shares one across its
 * steps). The original is never mutated: a reused context gets a
 * fresh budget per run, like a fresh invocation would.
 */
export function ensureInvocationBudget<
  T extends { db: D1Database; log: { telegramCalls: number }; invocationBudget?: InvocationBudget },
>(ctx: T): T & { invocationBudget: InvocationBudget } {
  if (ctx.invocationBudget) return ctx as T & { invocationBudget: InvocationBudget };
  const invocationBudget = new InvocationBudget(ctx.log.telegramCalls);
  return { ...ctx, db: countedDb(ctx.db, invocationBudget), invocationBudget };
}
