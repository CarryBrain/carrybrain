// The async SQL adapter (src/sql.ts AsyncSql) on D1: the hosted user directory on Workers (src/hosted/store.ts).
// batch() is D1's batch, which runs the statements in one transaction.

import type { AsyncSql } from '../src/sql.js';
import { runMigrationsAsync } from '../src/sql.js';

const bindable = (p: unknown[]) => p.map((v) => (v === undefined ? null : v));

export class D1Sql implements AsyncSql {
  constructor(private readonly d1: D1Database) {}

  private stmt(sql: string, params: unknown[]) {
    const s = this.d1.prepare(sql);
    return params.length ? s.bind(...bindable(params)) : s;
  }

  async get<T>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    return ((await this.stmt(sql, params).first()) ?? undefined) as T | undefined;
  }

  async all<T>(sql: string, ...params: unknown[]): Promise<T[]> {
    return (await this.stmt(sql, params).all()).results as T[];
  }

  async run(sql: string, ...params: unknown[]): Promise<{ changes: number }> {
    return { changes: Number((await this.stmt(sql, params).run()).meta.changes ?? 0) };
  }

  async batch(statements: Array<[string, ...unknown[]]>): Promise<void> {
    if (!statements.length) return;
    await this.d1.batch(statements.map(([sql, ...p]) => this.stmt(sql, p)));
  }
}

/** The directory's schema, applied once per isolate (and again after a failure). */
const ready = new WeakMap<D1Database, Promise<void>>();
export async function directoryDb(d1: D1Database): Promise<D1Sql> {
  const db = new D1Sql(d1);
  let p = ready.get(d1);
  if (!p) {
    p = runMigrationsAsync(db, 'accounts');
    ready.set(d1, p);
    p.catch(() => ready.delete(d1));
  }
  await p;
  return db;
}
