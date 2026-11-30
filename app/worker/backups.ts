// Nightly brain snapshots to R2 on Workers (docs/backups.md, part b), and the operator's restore from one.
//
//   - Each BrainDO backs itself up from its own daily alarm (BrainDO.alarm, nextBackupAt: 03:00-06:00 UTC, fixed per
//     user), skipping an unchanged brain (BACKUP_REWRITE_DAYS). The weekly cron only runs kickBackupAlarms (one cheap
//     RPC per brain: is the alarm set?). runNightlyBackups, the old fan-out, stays for an operator who needs it.
//   - The dump is streamed (writeDumpStream): a page of rows at a time, gzipped as it goes. The R2 restore reads it a
//     chunk at a time (openDump checks it whole first, loadDumpChunked loads it).
//   - BrainDO.backup() dumps the RAW tables (dumpBrain), not Brain.exportJson(): the token hashes must survive (or a
//     restore would break every agent) and an export would log one fake "export" event per user every night. Token
//     hashes are the only credential material in the brain; no secret that isn't already in the database is written.
//     The file is gzipped JSON at brains/<userId>/<YYYY-MM-DD>.json.gz, with a manifest (migrations applied, row
//     counts, created_at, the PITR bookmark). The bucket's lifecycle rule deletes files under brains/ after 30 days.
//   - Restoring from a file is for when point-in-time recovery can't help (the object was lost, or the history is
//     gone). It is an operator route, POST /api/admin/restore-r2, that only exists while the RESTORE_ADMIN_TOKEN secret
//     is set (npm run restore:r2 sets it for one run and deletes it after). BrainDO.restoreFromBackup() writes a fresh
//     "pre-restore" dump first, logs the restore in RestoreLogDO like a PITR restore, loads the file in one transaction,
//     and then runs the same post-restore steps as PITR (applyPending: every security tombstone, keepSessionsEnded,
//     the "restore" event), failing closed until they have worked.

import { MIGRATIONS, RECOUNT_FACTS_SQL } from '../src/migrations.js';
import { runMigrations, type SqlDb } from '../src/sql.js';
import { countBrain, type RestoreCounts } from '../src/restore.js';
import { SELF_HOST_USER, USER_ID } from '../src/tokens.js';

export const BACKUP_FORMAT = 1;
/**
 * Never dumped, dropped or loaded: SQLite's tables (sqlite_), Cloudflare's (_cf_KV and friends), the local runtime's
 * (Miniflare adds __miniflare_do_name under wrangler dev; no CarryBrain table starts with "__"), and the FTS index
 * (its triggers rebuild it from facts).
 */
const INTERNAL = /^(sqlite_|_cf_|__|facts_fts)/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A file an operator can restore: a nightly one, or a pre-restore one this code wrote. */
const FILE = /^(\d{4}-\d{2}-\d{2}|pre-restore-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.json\.gz$/;

export type CellValue = string | number | null | { $b64: string };
export type Row = Record<string, CellValue>;

export interface BackupManifest {
  user_id: string;
  /** The UTC day the file is for (the cron's day), or the day a pre-restore dump was taken. */
  day: string;
  created_at: string;
  /** ctx.storage.getCurrentBookmark() when the dump was taken: the PITR point this file matches. null if unknown. */
  bookmark: string | null;
  /** schema_migrations at the time, in order: [{name, applied_at}]. */
  migrations: Array<{ name: string; applied_at: string }>;
  /** Rows per dumped table. */
  row_counts: Record<string, number>;
  /** Live facts, skills and routines (what the UI shows for a point). */
  counts: RestoreCounts;
}

export interface BrainDump { format: typeof BACKUP_FORMAT; manifest: BackupManifest; tables: Record<string, Row[]> }

export interface BackupWritten { key: string; bytes: number; tables: number; rows: number; skipped?: boolean }

/** An unchanged brain is backed up again after this many days anyway (the bucket deletes files after 30). */
export const BACKUP_REWRITE_DAYS = 7;
/** Each brain's daily backup alarm: 03:00 UTC plus up to 3 hours, fixed per user, so 500 brains don't run at once. */
export function nextBackupAt(userId: string, nowMs: number): number {
  let h = 0;
  for (const ch of userId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const offset = 3 * 3600_000 + (h % (3 * 3600)) * 1000;
  const day = Math.floor(nowMs / 86_400_000) * 86_400_000;
  const today = day + offset;
  return today > nowMs + 60_000 ? today : today + 86_400_000;
}

// ---------------------------------------------------------------- keys

export const backupPrefix = (userId: string) => `brains/${checkUser(userId)}/`;
export const backupKey = (userId: string, day: string) => {
  if (!DAY.test(day)) throw new Error(`Bad backup day: ${day}`);
  return `${backupPrefix(userId)}${day}.json.gz`;
};
export const preRestoreKey = (userId: string, at: Date) => `${backupPrefix(userId)}pre-restore-${at.toISOString().replace(/[:.]/g, '-')}.json.gz`;

/** The key for a file name an operator passed ("2026-11-20", "2026-11-20.json.gz" or a pre-restore file), or null. */
export function backupKeyForFile(userId: string, file: string): string | null {
  const name = DAY.test(file) ? `${file}.json.gz` : file;
  return FILE.test(name) ? `${backupPrefix(userId)}${name}` : null;
}

function checkUser(userId: string): string {
  if (!USER_ID.test(userId)) throw new Error('Bad user id.');
  return userId;
}

/** The UTC day a cron run is for: the day of its scheduled time. */
export const backupDay = (scheduledTime: number) => new Date(scheduledTime).toISOString().slice(0, 10);

// ---------------------------------------------------------------- dump and load (synchronous, on the brain's database)

const userTables = (db: SqlDb) =>
  (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).pluck().all() as string[]).filter((n) => !INTERNAL.test(n));

function encodeCell(v: unknown): CellValue {
  if (v instanceof ArrayBuffer) return { $b64: Buffer.from(v).toString('base64') };
  if (ArrayBuffer.isView(v)) return { $b64: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') };
  if (typeof v === 'bigint') return Number(v);
  return v as string | number | null;
}

function decodeCell(v: CellValue): unknown {
  if (v !== null && typeof v === 'object') {
    if (typeof v.$b64 !== 'string') throw new Error('Bad cell in backup.');
    const b = Buffer.from(v.$b64, 'base64');
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  }
  return v;
}

/** Every non-internal table, raw. Synchronous, so no other request can interleave: the rows are one consistent state. */
export function dumpBrain(db: SqlDb, meta: { userId: string; day: string; createdAt: string; bookmark: string | null }): BrainDump {
  const tables: Record<string, Row[]> = {};
  const row_counts: Record<string, number> = {};
  for (const t of userTables(db)) {
    if (!IDENT.test(t)) throw new Error(`Unexpected table name: ${t}`);
    const rows = (db.prepare(`SELECT * FROM "${t}"`).all() as Array<Record<string, unknown>>)
      .map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, encodeCell(v)])));
    tables[t] = rows;
    row_counts[t] = rows.length;
  }
  const migrations = db.prepare('SELECT name, applied_at FROM schema_migrations ORDER BY rowid').all() as BackupManifest['migrations'];
  return {
    format: BACKUP_FORMAT,
    manifest: { user_id: meta.userId, day: meta.day, created_at: meta.createdAt, bookmark: meta.bookmark, migrations, row_counts, counts: countBrain(db) },
    tables,
  };
}

/** The migration names this code knows, for the brain object (its brain and durable_object sets). */
const KNOWN = new Set([...MIGRATIONS.brain, ...MIGRATIONS.durable_object].map((m) => m.name));

/** Throws unless `v` is a dump this code can load. Runs before anything is changed. */
export function checkDump(v: unknown, userId: string, opts: { counted?: boolean } = {}): BrainDump {
  const d = v as BrainDump;
  if (!d || typeof d !== 'object' || d.format !== BACKUP_FORMAT || !d.manifest || !d.tables || typeof d.tables !== 'object') {
    throw new Error('Not a CarryBrain backup (format 1).');
  }
  if (d.manifest.user_id !== userId) throw new Error(`This backup belongs to user "${d.manifest.user_id}", not "${userId}".`);
  const names = (d.manifest.migrations ?? []).map((m) => m.name);
  const unknown = names.filter((n) => !KNOWN.has(n));
  if (unknown.length) throw new Error(`The backup was made by a newer CarryBrain (unknown migrations: ${unknown.join(', ')}). Deploy that version first.`);
  if (!names.length) throw new Error('The backup has no schema_migrations.');
  for (const [t, rows] of Object.entries(d.tables)) {
    if (!IDENT.test(t) || INTERNAL.test(t)) throw new Error(`Bad table in backup: ${t}`);
    if (!opts.counted && !Array.isArray(rows)) throw new Error(`Bad rows for table ${t}.`);
    if ((d.manifest.row_counts?.[t] ?? rows.length) !== rows.length) throw new Error(`Table ${t}: ${rows.length} rows, the manifest says ${d.manifest.row_counts[t]}.`);
  }
  return d;
}

/**
 * Replaces the brain object's tables with the dump's. Must run inside one transaction (the caller's): it drops every
 * non-internal table, recreates the schema the dump was taken at (runMigrations limited to its schema_migrations),
 * inserts the rows (the facts triggers rebuild facts_fts), checks the row counts, then runs the remaining migrations
 * so the brain is on the current schema. Foreign keys are checked at commit.
 */
export function loadDump(db: SqlDb, dump: BrainDump): void {
  const names = new Set(dump.manifest.migrations.map((m) => m.name));
  db.exec('PRAGMA defer_foreign_keys = ON');
  db.exec('DROP TABLE IF EXISTS facts_fts');
  for (const t of userTables(db)) {
    if (!IDENT.test(t)) throw new Error(`Unexpected table name: ${t}`);
    db.exec(`DROP TABLE "${t}"`);
  }
  runMigrations(db, 'brain', { only: (n) => names.has(n) });
  runMigrations(db, 'durable_object', { only: (n) => names.has(n) });
  const existing = new Set(userTables(db));
  for (const [t, rows] of Object.entries(dump.tables)) {
    if (!existing.has(t)) throw new Error(`The backup has a table this schema doesn't: ${t}`);
    db.exec(`DELETE FROM "${t}"`); // rows a migration seeded (schema_migrations itself, too)
    const byShape = new Map<string, ReturnType<SqlDb['prepare']>>();
    for (const r of rows) {
      const cols = Object.keys(r);
      if (!cols.length) continue;
      for (const c of cols) if (!IDENT.test(c)) throw new Error(`Bad column in backup: ${t}.${c}`);
      const shape = cols.join(',');
      let stmt = byShape.get(shape);
      if (!stmt) {
        stmt = db.prepare(`INSERT INTO "${t}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
        byShape.set(shape, stmt);
      }
      stmt.run(...cols.map((c) => decodeCell(r[c])));
    }
    const n = Number(db.prepare(`SELECT COUNT(*) FROM "${t}"`).pluck().get());
    if (n !== rows.length) throw new Error(`Table ${t}: loaded ${n} rows, expected ${rows.length}.`);
  }
  runMigrations(db, 'brain');
  runMigrations(db, 'durable_object');
  const v = dump.tables.brain_state?.[0]?.version;
  recount(db, typeof v === 'number' ? v : undefined);
}

/**
 * The counts that migration 004's triggers keep: inserting a dump's rows counts them a second time. The version goes
 * back to the file's (the loaded content is the content it stood for; the next change moves it past every earlier one).
 */
function recount(db: SqlDb, version?: number): void {
  if (!userTables(db).includes('brain_state')) return;
  db.exec(RECOUNT_FACTS_SQL);
  if (version !== undefined && Number.isFinite(version)) db.prepare('UPDATE brain_state SET version = ? WHERE id = 1').run(version);
}

// ---------------------------------------------------------------- streaming dump (the nightly backup and the pre-restore copy)
//
// The file is still format 1 ({format, tables, manifest}; JSON.parse reads it whole, as before), written so it can be
// read a row at a time: every row on its own line, the tables in an order where each row's references come first,
// and the manifest last (its row counts are known only at the end). Rows are read a page at a time and gzipped as
// they go, so a 300k-row brain never holds more than one page plus the compressed output.

const PAGE = 1000;
const HEADER = '{"format":1,"tables":{';
/** Parents before children, so chunked loads pass the foreign-key checks; anything else after, by name. */
const LOAD_ORDER = ['schema_migrations', 'do_meta', 'settings', 'brain_state', 'topic_counts', 'agents', 'facts', 'fact_sources', 'events', 'handoffs', 'skills', 'routines'];
const ordered = (tables: string[]) => [...tables].sort((a, b) => {
  const ia = LOAD_ORDER.indexOf(a), ib = LOAD_ORDER.indexOf(b);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || (a < b ? -1 : a > b ? 1 : 0);
});

const encodeRow = (r: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, encodeCell(v)])));

/** One table's rows, a page at a time (by rowid; a WITHOUT ROWID table is small and read at once). */
function* pages(db: SqlDb, t: string): Generator<Array<Record<string, unknown>>> {
  let rowid = true;
  try { db.prepare(`SELECT rowid FROM "${t}" LIMIT 0`).all(); } catch { rowid = false; }
  if (!rowid) { yield db.prepare(`SELECT * FROM "${t}"`).all() as Array<Record<string, unknown>>; return; }
  let after: number | null = null;
  for (;;) {
    const rows = (after === null
      ? db.prepare(`SELECT rowid AS "__cb_rowid", * FROM "${t}" ORDER BY rowid LIMIT ${PAGE}`).all()
      : db.prepare(`SELECT rowid AS "__cb_rowid", * FROM "${t}" WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`).all(after)) as Array<Record<string, unknown>>;
    if (!rows.length) return;
    after = Number(rows[rows.length - 1].__cb_rowid);
    yield rows.map(({ __cb_rowid: _r, ...rest }) => rest);
    if (rows.length < PAGE) return;
  }
}

/**
 * Dumps every raw table to R2, gzipped as it goes. The caller makes sure nothing else runs meanwhile
 * (blockConcurrencyWhile), so the pages are one consistent state.
 */
export async function writeDumpStream(db: SqlDb, bucket: R2Bucket, key: string, meta: { userId: string; day: string; createdAt: string; bookmark: string | null }): Promise<BackupWritten> {
  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter();
  const out: Uint8Array[] = [];
  let bytes = 0;
  const drain = (async () => {
    const r = cs.readable.getReader();
    for (;;) { const { done, value } = await r.read(); if (done) return; out.push(value); bytes += value.byteLength; }
  })();
  const enc = new TextEncoder();
  const write = (text: string) => writer.write(enc.encode(text));
  const counts = countBrain(db);
  const row_counts: Record<string, number> = {};
  await write(`${HEADER}\n`);
  let first = true;
  for (const t of ordered(userTables(db))) {
    if (!IDENT.test(t)) throw new Error(`Unexpected table name: ${t}`);
    await write(`${first ? '' : ',\n'}${JSON.stringify(t)}:[`);
    first = false;
    let n = 0;
    for (const page of pages(db, t)) {
      if (!page.length) continue;
      await write(`${n ? ',' : ''}\n${page.map(encodeRow).join(',\n')}`);
      n += page.length;
    }
    await write('\n]');
    row_counts[t] = n;
  }
  const migrations = db.prepare('SELECT name, applied_at FROM schema_migrations ORDER BY rowid').all() as BackupManifest['migrations'];
  const manifest: BackupManifest = { user_id: meta.userId, day: meta.day, created_at: meta.createdAt, bookmark: meta.bookmark, migrations, row_counts, counts };
  await write(`\n},\n"manifest":${JSON.stringify(manifest)}}\n`);
  await writer.close();
  await drain;
  const body = new Uint8Array(bytes);
  let off = 0;
  for (const c of out) { body.set(c, off); off += c.byteLength; }
  await putDump(bucket, key, body, manifest);
  const rows = Object.values(row_counts).reduce((a, b) => a + b, 0);
  return { key, bytes, tables: Object.keys(row_counts).length, rows };
}

async function putDump(bucket: R2Bucket, key: string, body: ArrayBuffer | Uint8Array, m: BackupManifest): Promise<void> {
  await bucket.put(key, body, {
    // No contentEncoding: R2 would then decompress it for clients that ask, and the file is meant to stay a .gz.
    httpMetadata: { contentType: 'application/gzip' },
    customMetadata: {
      format: String(BACKUP_FORMAT), user_id: m.user_id, day: m.day, created_at: m.created_at, bookmark: m.bookmark ?? '',
      migrations: m.migrations.map((x) => x.name).join(','), counts: JSON.stringify(m.counts),
    },
  });
}

/** The lines of a file: gunzipped when it starts with the gzip magic bytes. */
async function* fileLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const head = await reader.read();
  const first = head.value ?? new Uint8Array();
  const raw = new ReadableStream<Uint8Array>({
    start(c) { if (first.byteLength) c.enqueue(first); if (head.done) c.close(); },
    async pull(c) { const { done, value } = await reader.read(); if (done) c.close(); else c.enqueue(value); },
    cancel(reason) { return reader.cancel(reason); },
  });
  const gz = first[0] === 0x1f && first[1] === 0x8b;
  const text = (gz ? raw.pipeThrough(new DecompressionStream('gzip')) : raw).pipeThrough(new TextDecoderStream());
  const tr = text.getReader();
  let buf = '';
  for (;;) {
    const { done, value } = await tr.read();
    if (done) break;
    buf += value;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) { yield buf.slice(0, i); buf = buf.slice(i + 1); }
  }
  if (buf) yield buf;
}

type DumpItem = { kind: 'rows'; table: string; rows: Row[] } | { kind: 'table'; table: string } | { kind: 'manifest'; manifest: BackupManifest };

/**
 * Reads a streaming-format file table by table, `chunk` rows at a time. A file in the older one-line format (or any
 * other JSON layout) is parsed whole and handed out the same way (those files predate brains big enough to matter).
 */
async function* readItems(body: ReadableStream<Uint8Array>, chunk = PAGE): AsyncGenerator<DumpItem> {
  const lines = fileLines(body);
  const firstLine = await lines.next();
  if (firstLine.done) throw new Error('Not a CarryBrain backup (empty file).');
  if (firstLine.value !== HEADER) {
    let text = firstLine.value;
    for await (const l of lines) text += `\n${l}`;
    let d: BrainDump;
    try { d = JSON.parse(text) as BrainDump; } catch { throw new Error('Not a CarryBrain backup (not JSON).'); }
    if (!d || d.format !== BACKUP_FORMAT || !d.tables || typeof d.tables !== 'object' || !d.manifest) throw new Error('Not a CarryBrain backup (format 1).');
    for (const t of ordered(Object.keys(d.tables))) {
      const rows = d.tables[t];
      if (!Array.isArray(rows)) throw new Error(`Bad rows for table ${t}.`);
      yield { kind: 'table', table: t };
      for (let i = 0; i < rows.length; i += chunk) yield { kind: 'rows', table: t, rows: rows.slice(i, i + chunk) };
    }
    yield { kind: 'manifest', manifest: d.manifest };
    return;
  }
  let table: string | null = null;
  let rows: Row[] = [];
  for await (const line of lines) {
    if (table === null) {
      const m = /^,?("(?:[^"\\]|\\.)*"):\[$/.exec(line);
      if (m) { table = JSON.parse(m[1]) as string; yield { kind: 'table', table }; continue; }
      if (line === '},' || line === '}' || line === '') continue;
      if (line.startsWith('"manifest":') && line.endsWith('}')) { yield { kind: 'manifest', manifest: JSON.parse(line.slice(11, -1)) as BackupManifest }; continue; }
      throw new Error('Not a CarryBrain backup (unexpected line).');
    }
    if (line === ']' || line === '],') {
      if (rows.length) yield { kind: 'rows', table, rows };
      rows = [];
      table = null;
      continue;
    }
    let r: unknown;
    try { r = JSON.parse(line.endsWith(',') ? line.slice(0, -1) : line); } catch { throw new Error(`Bad row in table ${table}.`); }
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error(`Bad row in table ${table}.`);
    rows.push(r as Row);
    if (rows.length >= chunk) { yield { kind: 'rows', table, rows }; rows = []; }
  }
  if (table !== null) throw new Error('The backup is cut off.');
}

/** A backup in R2 that passed checkDump's checks, ready to load (the load reads the file again, a chunk at a time). */
export interface DumpSource { key: string; manifest: BackupManifest; tables: string[] }

/**
 * Reads the file once, a chunk at a time, keeping nothing but counts: the manifest (user, known migrations), every
 * table and column name, the row counts against the manifest, and that every column exists in this schema (columns
 * are only ever added, so an older file's are too). Changes nothing. null: no file at that key.
 */
export async function openDump(bucket: R2Bucket, key: string, userId: string, db: SqlDb): Promise<DumpSource | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  const columns = new Map<string, Set<string>>();
  const known = (t: string) => {
    if (!columns.has(t)) columns.set(t, new Set(db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(t) as string[]));
    return columns.get(t)!;
  };
  const counts: Record<string, number> = {};
  let manifest: BackupManifest | null = null;
  for await (const it of readItems(obj.body)) {
    if (it.kind === 'manifest') { manifest = it.manifest; continue; }
    if (!IDENT.test(it.table) || INTERNAL.test(it.table)) throw new Error(`Bad table in backup: ${it.table}`);
    if (it.kind === 'table') { counts[it.table] = 0; continue; }
    counts[it.table] += it.rows.length;
    const cols = known(it.table);
    for (const r of it.rows) {
      for (const c of Object.keys(r)) {
        if (!IDENT.test(c)) throw new Error(`Bad column in backup: ${it.table}.${c}`);
        if (cols.size && !cols.has(c)) throw new Error(`Table ${it.table} has a column this schema doesn't: ${c}.`);
      }
    }
  }
  if (!manifest) throw new Error('Not a CarryBrain backup (no manifest).');
  // checkDump's checks, on the counts instead of the rows.
  checkDump({ format: BACKUP_FORMAT, manifest, tables: Object.fromEntries(Object.keys(counts).map((t) => [t, { length: counts[t] }])) }, userId, { counted: true });
  return { key, manifest, tables: Object.keys(counts) };
}

/**
 * Replaces the brain with a checked file, a chunk at a time: the first transaction drops every table and makes the
 * schema the file was taken at; each later one inserts a chunk of rows (parents before children, so each commit
 * passes the foreign-key checks); the last checks the row counts, migrates to the current schema and recounts. Not one
 * huge transaction, so a failure part-way leaves a half-loaded brain: the caller loads the pre-restore copy back
 * (BrainDO.runRestoreFromBackup) and serves nothing until then (fail closed).
 */
export async function loadDumpChunked(db: SqlDb, bucket: R2Bucket, src: DumpSource): Promise<void> {
  const obj = await bucket.get(src.key);
  if (!obj) throw new Error(`The backup ${src.key} is gone.`);
  const names = new Set(src.manifest.migrations.map((m) => m.name));
  db.transaction(() => {
    db.exec('PRAGMA defer_foreign_keys = ON');
    db.exec('DROP TABLE IF EXISTS facts_fts');
    for (const t of userTables(db)) {
      if (!IDENT.test(t)) throw new Error(`Unexpected table name: ${t}`);
      db.exec(`DROP TABLE "${t}"`);
    }
    runMigrations(db, 'brain', { only: (n) => names.has(n) });
    runMigrations(db, 'durable_object', { only: (n) => names.has(n) });
  })();
  const existing = new Set(userTables(db));
  let version: number | undefined;
  for await (const it of readItems(obj.body)) {
    if (it.kind === 'manifest') continue;
    if (it.kind === 'table') {
      if (!existing.has(it.table)) throw new Error(`The backup has a table this schema doesn't: ${it.table}`);
      db.exec(`DELETE FROM "${it.table}"`); // rows a migration seeded (schema_migrations itself, too)
      continue;
    }
    const t = it.table;
    if (t === 'brain_state' && typeof it.rows[0]?.version === 'number') version = it.rows[0].version as number;
    db.transaction(() => {
      db.exec('PRAGMA defer_foreign_keys = ON');
      const byShape = new Map<string, ReturnType<SqlDb['prepare']>>();
      for (const r of it.rows) {
        const cols = Object.keys(r);
        if (!cols.length) continue;
        for (const c of cols) if (!IDENT.test(c)) throw new Error(`Bad column in backup: ${t}.${c}`);
        const shape = cols.join(',');
        let stmt = byShape.get(shape);
        if (!stmt) {
          stmt = db.prepare(`INSERT INTO "${t}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
          byShape.set(shape, stmt);
        }
        stmt.run(...cols.map((c) => decodeCell(r[c])));
      }
    })();
  }
  db.transaction(() => {
    for (const t of src.tables) {
      const want = src.manifest.row_counts?.[t];
      if (want === undefined) continue;
      const got = Number(db.prepare(`SELECT COUNT(*) FROM "${t}"`).pluck().get());
      if (got !== want) throw new Error(`Table ${t}: loaded ${got} rows, expected ${want}.`);
    }
    runMigrations(db, 'brain');
    runMigrations(db, 'durable_object');
    recount(db, version);
  })();
}

// ---------------------------------------------------------------- gzip and R2

export async function gzipJson(v: unknown): Promise<ArrayBuffer> {
  // R2 put needs a known length, so the whole file is buffered (about 200 KB for a typical brain).
  return new Response(new Blob([JSON.stringify(v)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
}

/** Gunzips and parses. A file that isn't gzipped (someone saved it decompressed) is parsed as is. */
export async function gunzipJson(buf: ArrayBuffer): Promise<unknown> {
  const u = new Uint8Array(buf);
  const text = u[0] === 0x1f && u[1] === 0x8b
    ? await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text()
    : new TextDecoder().decode(u);
  return JSON.parse(text);
}

export async function writeDump(bucket: R2Bucket, key: string, dump: BrainDump): Promise<BackupWritten> {
  const gz = await gzipJson(dump);
  const m = dump.manifest;
  await bucket.put(key, gz, {
    // No contentEncoding: R2 would then decompress it for clients that ask, and the file is meant to stay a .gz.
    httpMetadata: { contentType: 'application/gzip' },
    customMetadata: {
      format: String(BACKUP_FORMAT), user_id: m.user_id, day: m.day, created_at: m.created_at, bookmark: m.bookmark ?? '',
      migrations: m.migrations.map((x) => x.name).join(','), counts: JSON.stringify(m.counts),
    },
  });
  const rows = Object.values(m.row_counts).reduce((a, b) => a + b, 0);
  return { key, bytes: gz.byteLength, tables: Object.keys(m.row_counts).length, rows };
}

export async function readDump(bucket: R2Bucket, key: string, userId: string): Promise<BrainDump | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  return checkDump(await gunzipJson(await obj.arrayBuffer()), userId);
}

// ---------------------------------------------------------------- who to back up

/**
 * Every user id that has a brain. There is no API to list a Durable Object namespace, so this is the app's own list.
 * Self-host: only "me" (index.ts refuses any other id, so no other object can exist). Hosted: userDirectory() in
 * index.ts lists every provisioned brain from the D1 user directory.
 */
export interface UserDirectory { userIds(): Promise<string[]> }

export const selfHostDirectory: UserDirectory = { userIds: async () => [SELF_HOST_USER] };

/** What the cron needs from the Worker's env. */
export interface BackupEnv {
  BRAIN: { idFromName(name: string): DurableObjectId; get(id: DurableObjectId): { backup(userId: string, day: string): Promise<BackupWritten> } };
}

export interface NightlyResult { day: string; written: BackupWritten[]; failed: Array<{ user: string; error: string }> }

const BATCH = 25; // stays well under the subrequest limits (Free: 50 per invocation)

/** What the weekly kick needs from the Worker's env. */
export interface KickEnv {
  BRAIN: { idFromName(name: string): DurableObjectId; get(id: DurableObjectId): { ensureAlarm(): Promise<boolean> } };
}

/** The weekly cron: makes sure every brain has its daily backup alarm (one cheap RPC each, 25 at a time). */
export async function kickBackupAlarms(env: KickEnv, directory: UserDirectory = selfHostDirectory): Promise<{ checked: number; failed: string[] }> {
  const users = await directory.userIds();
  const failed: string[] = [];
  for (let i = 0; i < users.length; i += BATCH) {
    const batch = users.slice(i, i + BATCH);
    const res = await Promise.allSettled(batch.map((u) => env.BRAIN.get(env.BRAIN.idFromName(u)).ensureAlarm()));
    res.forEach((r, j) => { if (r.status === 'rejected') failed.push(batch[j]); });
  }
  return { checked: users.length, failed };
}

/**
 * The cron: one backup() RPC per user, 25 at a time. Throws if any user failed, so the cron run shows as failed in
 * the dashboard (after every other user has been backed up). Past a few thousand users this should move to a Queue.
 */
export async function runNightlyBackups(env: BackupEnv, scheduledTime: number, directory: UserDirectory = selfHostDirectory): Promise<NightlyResult> {
  const day = backupDay(scheduledTime);
  const users = await directory.userIds();
  const out: NightlyResult = { day, written: [], failed: [] };
  for (let i = 0; i < users.length; i += BATCH) {
    const batch = users.slice(i, i + BATCH);
    const res = await Promise.allSettled(batch.map((u) => env.BRAIN.get(env.BRAIN.idFromName(u)).backup(u, day)));
    res.forEach((r, j) => {
      if (r.status === 'fulfilled') out.written.push(r.value);
      else out.failed.push({ user: batch[j], error: String(r.reason instanceof Error ? r.reason.message : r.reason) });
    });
  }
  if (out.failed.length) {
    throw new Error(`carrybrain: nightly backup failed for ${out.failed.length} of ${users.length} users: ` +
      out.failed.slice(0, 20).map((f) => `${f.user} (${f.error})`).join(', '));
  }
  return out;
}
