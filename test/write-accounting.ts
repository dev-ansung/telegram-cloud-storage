// D1 rows_written accounting for the write-budget test.
//
// The fake D1 is real SQLite, but SQLite's changes() counts table rows
// only; D1 also counts index rows ("Indexes will add an additional
// written row when writes include the indexed column" — Cloudflare D1
// pricing docs). So this module records every write statement the app
// actually runs, with SQLite's real rows-changed, then prices it from
// the migrated schema itself (PRAGMA index_list/index_info, which
// includes the autoindexes behind TEXT/composite primary keys and
// UNIQUE constraints; an INTEGER PRIMARY KEY has none).
//
// Pricing model, per changed table row:
//   INSERT  1 + every index on the table
//   UPDATE  1 + each index covering a SET column (same value included)
//   DELETE  1, however many indexes the table has
// The docs only promise "at least one" extra row per index a write
// touches, so this was measured against the real counter before it
// was trusted: local workerd D1 (Miniflare) meta.rows_written, on
// probe tables and then on these whole flows, matched it exactly —
// including DELETE at one row per row, index cleanup uncounted, and
// a same-value UPDATE of an indexed column still paying its indexes.
// Production D1 is the same SQLite engine and counter; if that ever
// stops being true the probe is the way to notice. A statement that
// changed zero rows (a lost CAS, an ignored insert, a delete with
// nothing to delete) costs zero. There are no triggers
// and no ON DELETE CASCADE in the migrations, so nothing writes
// behind a statement's back; a write issued through first()/all()
// would, so the recorder refuses those instead of missing them.

export interface WriteRecord {
  verb: "INSERT" | "UPDATE" | "DELETE";
  table: string;
  /** SET columns for UPDATE, empty otherwise. */
  setColumns: string[];
  changes: number;
  /** meta.rows_written, when the binding reports it (real D1 does,
   *  the fake does not) — how the model was checked. */
  reported?: number;
  sql: string;
}

export interface IndexInfo {
  name: string;
  columns: string[];
}

export type Schema = Map<string, IndexInfo[]>;

const WRITE_RE =
  /^\s*(INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(\w+)/i;

/** Split on commas that sit at parenthesis depth zero. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth--;
    else if (text[i] === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** The SET clause of an UPDATE: up to a top-level WHERE / FROM / RETURNING. */
function setColumns(sql: string): string[] {
  const set = /\bSET\b/i.exec(sql);
  if (!set) throw new Error(`UPDATE without SET: ${sql}`);
  const rest = sql.slice(set.index + set[0].length);
  let depth = 0;
  let end = rest.length;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "(") depth++;
    else if (rest[i] === ")") depth--;
    else if (depth === 0 && /^(WHERE|FROM|RETURNING)\b/i.test(rest.slice(i))) {
      end = i;
      break;
    }
  }
  return splitTopLevel(rest.slice(0, end)).map((assignment) => {
    const column = /^\s*(?:\w+\.)?(\w+)\s*=/.exec(assignment)?.[1];
    if (!column) throw new Error(`unparsed SET assignment: ${assignment} in ${sql}`);
    return column;
  });
}

function parseWrite(sql: string): Omit<WriteRecord, "changes" | "reported"> | null {
  const match = WRITE_RE.exec(sql);
  const head = match?.[1];
  const table = match?.[2];
  if (!head || !table) return null;
  const verb = head.toUpperCase().startsWith("UPDATE")
    ? "UPDATE"
    : head.toUpperCase().startsWith("DELETE")
      ? "DELETE"
      : "INSERT";
  return {
    verb,
    table,
    setColumns: verb === "UPDATE" ? setColumns(sql) : [],
    sql: sql.replace(/\s+/g, " ").trim(),
  };
}

/**
 * Wrap a D1Database so every write statement (run() and batch() alike)
 * lands in `records` with its real rows-changed. Reads pass through.
 */
export function recordingDb(db: D1Database, records: WriteRecord[]): D1Database {
  // batch() must hand the binding its own statements (real D1 rejects
  // wrappers), so remember what each wrapper stands for.
  const inner = new WeakMap<
    object,
    { stmt: D1PreparedStatement; write: ReturnType<typeof parseWrite> }
  >();
  const record = (write: ReturnType<typeof parseWrite>, result: D1Result) => {
    if (!write) return;
    const meta = result.meta as { changes?: number; rows_written?: number } | undefined;
    records.push({ ...write, changes: meta?.changes ?? 0, reported: meta?.rows_written });
  };
  const wrapStatement = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const write = parseWrite(sql);
    const wrapped = {
      bind: (...params: unknown[]) => wrapStatement(stmt.bind(...params), sql),
      first: (...args: unknown[]) => {
        if (write) throw new Error(`write through first(), accounting would miss it: ${sql}`);
        return (stmt.first as (...a: unknown[]) => unknown)(...args);
      },
      all: (...args: unknown[]) => {
        if (write) throw new Error(`write through all(), accounting would miss it: ${sql}`);
        return (stmt.all as (...a: unknown[]) => unknown)(...args);
      },
      run: async (...args: unknown[]) => {
        const result = await (stmt.run as (...a: unknown[]) => Promise<D1Result>)(...args);
        record(write, result);
        return result;
      },
      raw: (...args: unknown[]) => (stmt.raw as (...a: unknown[]) => unknown)(...args),
    };
    inner.set(wrapped, { stmt, write });
    return wrapped as unknown as D1PreparedStatement;
  };
  return {
    prepare: (sql: string) => wrapStatement(db.prepare(sql), sql),
    batch: async (statements: D1PreparedStatement[]) => {
      const parts = statements.map((s) => {
        const part = inner.get(s);
        if (!part) throw new Error("batch() statement was not prepared through the recorder");
        return part;
      });
      const results = await db.batch(parts.map((p) => p.stmt));
      results.forEach((result, i) => record(parts[i]?.write ?? null, result));
      return results;
    },
    exec: (sql: string) => db.exec(sql),
    dump: () => db.dump(),
  } as unknown as D1Database;
}

/** Every table's indexes, autoindexes included, from the live schema. */
export async function readSchema(db: D1Database): Promise<Schema> {
  const tables = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all<{ name: string }>();
  const schema: Schema = new Map();
  for (const { name } of tables.results) {
    const indexes = await db.prepare(`PRAGMA index_list(${name})`).all<{ name: string }>();
    const infos: IndexInfo[] = [];
    for (const index of indexes.results) {
      const columns = await db
        .prepare(`PRAGMA index_info(${index.name})`)
        .all<{ seqno: number; name: string | null }>();
      infos.push({
        name: index.name,
        columns: columns.results
          .sort((a, b) => a.seqno - b.seqno)
          .map((c) => {
            if (c.name === null) throw new Error(`expression index ${index.name} is not priced`);
            return c.name;
          }),
      });
    }
    schema.set(
      name,
      infos.sort((a, b) => a.name.localeCompare(b.name)),
    );
  }
  return schema;
}

/** Indexes a record is charged for: all on INSERT, SET-covering on
 *  UPDATE, none on DELETE. */
export function touchedIndexes(schema: Schema, record: WriteRecord): IndexInfo[] {
  const indexes = schema.get(record.table);
  if (!indexes) throw new Error(`write to unknown table ${record.table}`);
  if (record.verb === "DELETE") return [];
  if (record.verb === "INSERT") return indexes;
  return indexes.filter((index) => index.columns.some((c) => record.setColumns.includes(c)));
}

/** Counted rows written for a set of recorded statements. */
export function price(schema: Schema, records: WriteRecord[]): number {
  return records.reduce(
    (n, record) => n + record.changes * (1 + touchedIndexes(schema, record).length),
    0,
  );
}

/** One line per table+verb: logical rows, indexes touched, counted rows. */
export function breakdown(schema: Schema, records: WriteRecord[]): string[] {
  const groups = new Map<string, WriteRecord[]>();
  for (const record of records.filter((r) => r.changes > 0)) {
    const key = `${record.table} ${record.verb}${
      record.verb === "UPDATE" ? `(${record.setColumns.join(",")})` : ""
    }`;
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  return [...groups.entries()].map(([key, group]) => {
    const rows = group.reduce((n, r) => n + r.changes, 0);
    const first = group[0];
    const indexes = first ? touchedIndexes(schema, first).map((i) => i.name) : [];
    return `${key} x${group.length} rows=${rows} idx=[${indexes.join(", ")}] counted=${price(schema, group)}`;
  });
}
