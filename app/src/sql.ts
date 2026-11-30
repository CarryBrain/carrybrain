// The SQL adapter: the small subset of the better-sqlite3 API that the core (Brain, tenancy, migrations) uses.
// Two implementations:
//   Node:           better-sqlite3 itself (src/db.ts). It satisfies this interface as is, so self-host behaves as before.
//   Durable Object: worker/do-sql.ts, on top of ctx.storage.sql, with transactions through ctx.storage.transactionSync.
// Nothing in this file imports a runtime module, so both runtimes can load it.

import { MIGRATIONS, type MigrationSet } from './migrations.js';

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

/**
 * A prepared statement. Parameters are positional (`?`), or one object for named parameters (`@name`, `:name`, `$name`).
 * pluck() makes get/all return the first column instead of a row object.
 */
export interface SqlStatement {
  get(...params: any[]): unknown;
  all(...params: any[]): unknown[];
  run(...params: any[]): RunResult;
  pluck(toggle?: boolean): SqlStatement;
}

export interface SqlDb {
  prepare(sql: string): SqlStatement;
  /** Runs one or more statements, no parameters. */
  exec(sql: string): unknown;
  /**
   * Wraps fn in a transaction: everything fn writes commits together, or rolls back if fn throws.
   * fn must be synchronous. Like better-sqlite3, it returns a function that runs the transaction when called.
   */
  transaction<T>(fn: () => T): () => T;
  close(): void;
}

/** Kept for existing imports: the database type the core works with. */
export type DB = SqlDb;

/**
 * Applies the migrations of one set that haven't run yet, each in its own transaction, and records them in
 * schema_migrations. `only` limits which migrations run (tests use it to build a brain on an older schema).
 */
export function runMigrations(db: SqlDb, set: MigrationSet, opts: { only?: (name: string) => boolean } = {}): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const done = new Set(db.prepare('SELECT name FROM schema_migrations').pluck().all() as string[]);
  for (const m of MIGRATIONS[set]) {
    if (done.has(m.name) || (opts.only && !opts.only(m.name))) continue;
    db.transaction(() => {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(m.name, new Date().toISOString());
    })();
  }
}

// ---------------------------------------------------------------- the async adapter (hosted accounts)
// The user directory (src/hosted/) runs on D1 on Workers, which is async, and on a better-sqlite3 file on Node.
// AsyncSql is the small surface it needs. D1: worker/d1-sql.ts. Node: asyncSql() below wraps a SqlDb.

export interface AsyncSql {
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  run(sql: string, ...params: unknown[]): Promise<{ changes: number }>;
  /** Runs the statements in order, atomically: all of them commit, or none. */
  batch(statements: Array<[sql: string, ...params: unknown[]]>): Promise<void>;
}

/** A SqlDb (better-sqlite3 on Node) as an AsyncSql. */
export function asyncSql(db: SqlDb): AsyncSql {
  return {
    async get<T>(sql: string, ...params: unknown[]) { return db.prepare(sql).get(...params) as T | undefined; },
    async all<T>(sql: string, ...params: unknown[]) { return db.prepare(sql).all(...params) as T[]; },
    async run(sql: string, ...params: unknown[]) { return { changes: db.prepare(sql).run(...params).changes }; },
    async batch(statements) { db.transaction(() => { for (const [sql, ...p] of statements) db.prepare(sql).run(...p); })(); },
  };
}

/** One migration's SQL as single statements (the accounts set has no triggers, so ";" at a line end splits it). */
export function splitStatements(sql: string): string[] {
  return sql.split(/;\s*(?:\n|$)/).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
}

/**
 * runMigrations for an AsyncSql. Each migration and its schema_migrations row go in one batch. Accounts migrations
 * use IF NOT EXISTS and the row is INSERT OR IGNORE, so two isolates migrating at once can't break each other.
 */
export async function runMigrationsAsync(db: AsyncSql, set: MigrationSet): Promise<void> {
  await db.run('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const done = new Set((await db.all<{ name: string }>('SELECT name FROM schema_migrations')).map((r) => r.name));
  for (const m of MIGRATIONS[set]) {
    if (done.has(m.name)) continue;
    try {
      await db.batch([
        ...splitStatements(m.sql).map((s): [string] => [s]),
        ['INSERT OR IGNORE INTO schema_migrations (name, applied_at) VALUES (?, ?)', m.name, new Date().toISOString()],
      ]);
    } catch (e) {
      // Another isolate applied it first (an ALTER TABLE can't say IF NOT EXISTS): fine if its row is there now.
      if (!(await db.get('SELECT 1 AS ok FROM schema_migrations WHERE name = ?', m.name))) throw e;
    }
  }
}
