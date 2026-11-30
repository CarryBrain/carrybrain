// The SQL adapter (src/sql.ts) on a Durable Object's SQLite storage: ctx.storage.sql.exec for statements and
// ctx.storage.transactionSync for transactions.
//
// Differences from better-sqlite3 that the core never relies on, kept small on purpose:
//   - Named parameters (@name, :name, $name with one object argument) are rewritten to positional ? here.
//   - run() reads changes() and last_insert_rowid() with one extra SELECT.
//   - A transaction inside a transaction joins the outer one (no savepoint), so an inner throw that the outer
//     code catches does not undo the inner writes. Brain never catches inside a transaction.
//   - close() is a no-op: the runtime owns the database.
//   - stats adds up every statement's rowsRead / rowsWritten (what Cloudflare bills), for the budget tests.

import type { RunResult, SqlDb, SqlStatement } from '../src/sql.js';

type Params = unknown[];

function isNamed(params: Params): params is [Record<string, unknown>] {
  const p = params[0];
  return params.length === 1 && typeof p === 'object' && p !== null && !Array.isArray(p) && !(p instanceof ArrayBuffer) && !ArrayBuffer.isView(p);
}

/** Rewrites @name / :name / $name outside quotes and comments to ?, returning the names in order. */
export function rewriteNamed(sql: string): { sql: string; names: string[] } {
  const names: string[] = [];
  let out = '';
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`') {
      const end = sql.indexOf(c, i + 1);
      const stop = end < 0 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop - 1;
    } else if (c === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end < 0 ? sql.length : end;
      out += sql.slice(i, stop);
      i = stop - 1;
    } else if ((c === '@' || c === ':' || c === '$') && /[A-Za-z_]/.test(sql[i + 1] ?? '')) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i + 1))!;
      names.push(m[0]);
      out += '?';
      i += m[0].length;
    } else {
      out += c;
    }
  }
  return { sql: out, names };
}

/** Rows read and written by the statements of one DoSqlDb (cursor.rowsRead / rowsWritten, what Cloudflare bills). */
export interface SqlStats { rowsRead: number; rowsWritten: number }

class DoStatement implements SqlStatement {
  private plucked = false;
  private named?: { sql: string; names: string[] };

  constructor(private readonly sqlApi: SqlStorage, private readonly sql: string, private readonly stats: SqlStats) {}

  private count<T extends SqlStorageCursor<Record<string, SqlStorageValue>>>(cursor: T): T {
    this.stats.rowsRead += cursor.rowsRead;
    this.stats.rowsWritten += cursor.rowsWritten;
    return cursor;
  }

  pluck(toggle = true): SqlStatement {
    this.plucked = toggle;
    return this;
  }

  private exec(params: Params): SqlStorageCursor<Record<string, SqlStorageValue>> {
    if (isNamed(params)) {
      this.named ??= rewriteNamed(this.sql);
      const obj = params[0];
      const args = this.named.names.map((n) => {
        if (!(n in obj)) throw new Error(`Missing named parameter "${n}"`);
        return obj[n];
      });
      return this.sqlApi.exec(this.named.sql, ...args);
    }
    return this.sqlApi.exec(this.sql, ...params);
  }

  get(...params: Params): unknown {
    const rows = this.all(...params);
    return rows[0];
  }

  all(...params: Params): unknown[] {
    const cursor = this.exec(params);
    const rows = this.plucked ? [...cursor.raw()].map((r) => r[0]) : cursor.toArray();
    this.count(cursor); // the counts are final once the cursor is consumed
    return rows;
  }

  run(...params: Params): RunResult {
    const cursor = this.exec(params);
    cursor.toArray(); // consume, so the statement has fully run
    this.count(cursor);
    const r = this.sqlApi.exec('SELECT changes() AS changes, last_insert_rowid() AS id').one() as { changes: number; id: number };
    return { changes: Number(r.changes), lastInsertRowid: Number(r.id) };
  }
}

export class DoSqlDb implements SqlDb {
  private depth = 0;
  /** Running totals for this adapter (tests read and reset them). */
  readonly stats: SqlStats = { rowsRead: 0, rowsWritten: 0 };

  constructor(private readonly storage: DurableObjectStorage) {}

  prepare(sql: string): SqlStatement {
    return new DoStatement(this.storage.sql, sql, this.stats);
  }

  exec(sql: string): void {
    const cursor = this.storage.sql.exec(sql);
    cursor.toArray();
    this.stats.rowsRead += cursor.rowsRead;
    this.stats.rowsWritten += cursor.rowsWritten;
  }

  transaction<T>(fn: () => T): () => T {
    return () => {
      if (this.depth > 0) return fn(); // joins the outer transaction
      this.depth++;
      try {
        return this.storage.transactionSync(fn);
      } finally {
        this.depth--;
      }
    };
  }

  close(): void {}
}
