// Node only: opens a SQLite file with better-sqlite3. better-sqlite3 satisfies the SqlDb adapter (src/sql.ts) as is.
// The Workers build never imports this file (it uses worker/do-sql.ts instead).

import Database from 'better-sqlite3';
import { chmodSync, closeSync, existsSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations, type SqlDb } from './sql.js';
import type { MigrationSet } from './migrations.js';

export type { DB } from './sql.js';

/** chmod that never stops the server: a file or volume owned by another user (Docker mounts) keeps its mode, with a warning. */
export function tryChmod(path: string, mode: number): void {
  try { chmodSync(path, mode); } catch (e) { console.warn(`carrybrain: could not chmod ${path} to ${mode.toString(8)}: ${(e as Error).message}`); }
}

/** Package root (works from src/ under vitest and from dist/ after build). */
export const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** How this install's CLI is run, for the file-sync snippet (see snippets.ts). */
export const NODE_CLI_COMMAND = `node "${join(APP_ROOT, 'dist', 'cli.js')}"`;

/**
 * Opens a SQLite file and applies the migrations (src/migrations.ts) that haven't run yet.
 * `only` limits which migrations run (tests use it to build a brain on an older schema).
 */
export function openDb(file: string, migrationSet: MigrationSet, opts: { only?: (name: string) => boolean } = {}): SqlDb & Database.Database {
  // Owner-only (600), also for files made before this check. SQLite gives -wal and -shm the main file's mode;
  // they are set again below in case they already existed with another mode.
  closeSync(openSync(file, 'a', 0o600));
  tryChmod(file, 0o600);
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  for (const extra of [`${file}-wal`, `${file}-shm`]) if (existsSync(extra)) tryChmod(extra, 0o600);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  runMigrations(db, migrationSet, opts);
  return db;
}
