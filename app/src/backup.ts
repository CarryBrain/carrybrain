// Node only: nightly snapshots and "Restore a day" (spec 10 and 11, docs/backups.md). The Workers build has its own
// implementation on point-in-time recovery (worker/restore.ts); both answer the RestoreService in src/restore.ts.
//
//   Snapshots: DATA_DIR/backups/<userId>/<YYYY-MM-DD>.sqlite (mode 600), made with SQLite's online backup API
//              (better-sqlite3 db.backup()), on the first request after 03:00 local time, by a timer, or by
//              `carrybrain backup`. The newest 30 are kept. The date is the local day of the 03:00 it stands for.
//   Restore:   close the brain, keep a copy of it in backups/<userId>/pre-restore/ (that copy is the undo), copy the
//              snapshot over the brain file, open it again (migrations bring an older snapshot up to date), apply
//              every security tombstone (afterRestore: revocations, read-only scopes, from index.sqlite's
//              security_tombstones, which no restore rewinds), and write a "restore" event.
//   Log:       index.sqlite restore_log, outside the brain file that a restore replaces. It also rate-limits restores.
//              A restore is logged 'pending' (with the agents' security state) before the file is replaced and
//              'applied' after afterRestore. finishPending() finishes a pending one; the server runs it before every
//              request and answers 503 while it fails, so a restored brain never serves with its old tokens.

import Database from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { HttpError } from './errors.js';
import { tryChmod } from './db.js';
import { pruneDrafts } from './importdrafts.js';
import type { Tenancy } from './tenancy.js';
import {
  RESTORE_DAYS, SNAPSHOT_HOUR, UNDO_WINDOW_MS, afterRestore, agentSecurity, beforeRestoreLabel, checkCooldown, countBrain,
  parsePointId, resolveTombstones, revokedTokenHashes, undoUntil,
  type AgentSecurity, type RestoreCounts, type RestoreInfo, type RestoreList, type RestorePoint, type RestoreResult, type RestoreService,
} from './restore.js';

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.sqlite$/;

interface LogRow {
  id: number; user_id: string; kind: 'restore' | 'undo'; point: string; label: string; at: string; pre_file: string; undone_at: string | null;
  agents: string | null; state: 'pending' | 'applied' | 'failed';
}

export interface SnapshotInfo { day: string; file: string; at: string; bytes: number }

const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "28 Nov 2026" for a YYYY-MM-DD day (Node snapshots are named by the server's local day). */
const dayName = (day: string) => { const [y, m, d] = day.split('-').map(Number); return `${d} ${MONTHS[m - 1]} ${y}`; };

export class NodeBackups implements RestoreService {
  /** Replaced by tests to move time. */
  clock: () => Date = () => new Date();
  /** Newest snapshots kept per user. */
  keep = RESTORE_DAYS;
  private done = new Map<string, string>();               // userId -> snapshot day already on disk
  private running = new Map<string, Promise<unknown>>();  // one snapshot at a time per user
  private countsCache = new Map<string, RestoreCounts>(); // file|mtime -> counts (snapshots never change)
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly tenancy: Tenancy) {}

  dir(userId: string): string {
    this.tenancy.brainFile(userId); // checks the id
    return join(this.tenancy.dataDir, 'backups', userId);
  }
  private preDir(userId: string): string { return join(this.dir(userId), 'pre-restore'); }
  private ensureDirs(userId: string): void {
    for (const d of [join(this.tenancy.dataDir, 'backups'), this.dir(userId), this.preDir(userId)]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
      tryChmod(d, 0o700);
    }
  }

  /** The local day the current state belongs to: today after 03:00, else yesterday. */
  snapshotDay(now = this.clock()): string {
    return localDate(new Date(now.getTime() - SNAPSHOT_HOUR * 3600_000));
  }

  // ---------------------------------------------------------------- snapshots

  /**
   * Writes the snapshot for `day` (default: the current snapshot day), replacing one with the same name, then prunes.
   * db.backup() copies a consistent image while the brain stays open.
   */
  async snapshot(userId: string, day = this.snapshotDay()): Promise<SnapshotInfo> {
    const prev = this.running.get(userId);
    if (prev) await prev.catch(() => {});
    const job = this.writeSnapshot(userId, day);
    this.running.set(userId, job);
    try { return await job; } finally { if (this.running.get(userId) === job) this.running.delete(userId); }
  }

  private async writeSnapshot(userId: string, day: string): Promise<SnapshotInfo> {
    this.ensureDirs(userId);
    const brain = this.tenancy.openBrain(userId);
    const file = join(this.dir(userId), `${day}.sqlite`);
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await (brain.db as unknown as Database.Database).backup(tmp);
      standalone(tmp);
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
    this.done.set(userId, day);
    this.prune(userId);
    // The daily hook for the brain's own upkeep: old read-only events go (Brain.pruneEvents), after the snapshot has them.
    try { brain.pruneEvents(); } catch (e) { console.error(`carrybrain: pruning events for ${userId} failed: ${(e as Error).message}`); }
    try { pruneDrafts(brain); } catch (e) { console.error(`carrybrain: pruning scan drafts for ${userId} failed: ${(e as Error).message}`); }
    const st = statSync(file);
    return { day, file, at: st.mtime.toISOString(), bytes: st.size };
  }

  /**
   * Takes today's snapshot for every user that doesn't have one yet. Called before each request (cheap once done for
   * the day) and by the timer, so the file holds the brain as it was at 03:00: nothing changes it between 03:00 and the
   * first request after.
   */
  async maybeSnapshot(): Promise<void> {
    const day = this.snapshotDay();
    for (const userId of this.tenancy.userIds()) {
      if (this.done.get(userId) === day) continue;
      if (existsSync(join(this.dir(userId), `${day}.sqlite`))) { this.done.set(userId, day); continue; }
      try { await this.snapshot(userId, day); } catch (e) { console.error(`carrybrain: snapshot for ${userId} failed: ${(e as Error).message}`); }
    }
  }

  /** Checks every 10 minutes (for a server nobody calls at night). */
  start(everyMs = 10 * 60_000): void {
    this.stop();
    this.timer = setInterval(() => { void this.maybeSnapshot(); }, everyMs);
    this.timer.unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  /** Keeps the newest `keep` daily files, and pre-restore copies only while they can still be undone to. */
  prune(userId: string): void {
    for (const s of this.snapshots(userId).slice(this.keep)) rmSync(s.file, { force: true });
    const pre = this.preDir(userId);
    if (!existsSync(pre)) return;
    const cutoff = this.clock().getTime() - UNDO_WINDOW_MS;
    for (const name of readdirSync(pre)) {
      const f = join(pre, name);
      if (statSync(f).mtime.getTime() < cutoff) rmSync(f, { force: true });
    }
  }

  /** The daily snapshot files on disk, newest first. */
  snapshots(userId: string): SnapshotInfo[] {
    const dir = this.dir(userId);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).map((n) => DAY_FILE.exec(n)).filter((m): m is RegExpExecArray => !!m)
      .map((m) => { const file = join(dir, m[0]); const st = statSync(file); return { day: m[1], file, at: st.mtime.toISOString(), bytes: st.size }; })
      .sort((a, b) => (a.day < b.day ? 1 : -1));
  }

  /** Counts read from a snapshot file opened read-only (the preview: nothing is restored). */
  counts(file: string): RestoreCounts | undefined {
    try {
      const key = `${file}|${statSync(file).mtimeMs}`;
      let c = this.countsCache.get(key);
      if (!c) {
        const db = new Database(file, { readonly: true, fileMustExist: true });
        try { c = countBrain(db); } finally { db.close(); }
        this.countsCache.set(key, c);
      }
      return c;
    } catch { return undefined; }
  }

  // ---------------------------------------------------------------- the RestoreService

  async listRestorePoints(userId: string): Promise<RestoreList> {
    const brain = this.tenancy.openBrain(userId);
    const now = this.clock();
    const points: RestorePoint[] = [{ id: 'now', kind: 'now', at: now.toISOString(), label: 'Now', counts: countBrain(brain.db) }];
    for (const s of this.snapshots(userId).slice(0, this.keep)) {
      points.push({ id: `day:${s.day}`, kind: 'day', at: s.at, label: dayName(s.day), counts: this.counts(s.file) });
    }
    for (const r of this.log(userId)) {
      if (!this.undoable(r, now)) continue;
      points.push({ id: `pre:${r.id}`, kind: 'before_restore', at: r.at, label: beforeRestoreLabel(new Date(r.at)), counts: this.counts(r.pre_file) });
    }
    points.sort((a, b) => (a.kind === 'now' ? -1 : b.kind === 'now' ? 1 : a.at < b.at ? 1 : -1));
    const last = this.log(userId)[0];
    return { points, undo: last && !last.undone_at && this.undoable(last, now) ? info(last) : null, method: 'snapshots' };
  }

  async restoreTo(userId: string, pointId: string): Promise<RestoreResult> {
    const p = parsePointId(pointId);
    if (p.kind === 'now') throw new HttpError(400, 'The brain is already at "now".');
    this.cooldown(userId);
    if (p.kind === 'day') {
      const file = join(this.dir(userId), `${p.day}.sqlite`);
      if (!existsSync(file)) throw new HttpError(404, `No snapshot for ${p.day}.`);
      return this.restoreFile(userId, file, { kind: 'restore', point: `day:${p.day}`, label: dayName(p.day) });
    }
    const r = this.logRow(userId, p.restoreId);
    if (!r || !this.undoable(r, this.clock())) throw new HttpError(404, 'That before-restore point is gone (it is kept for 7 days).');
    return this.restoreFile(userId, r.pre_file, { kind: 'restore', point: `pre:${r.id}`, label: beforeRestoreLabel(new Date(r.at)) });
  }

  async undoRestore(userId: string): Promise<RestoreResult> {
    const last = this.log(userId)[0];
    if (!last || last.undone_at || !this.undoable(last, this.clock())) throw new HttpError(409, 'There is no restore to undo.');
    this.cooldown(userId);
    return this.restoreFile(userId, last.pre_file, { kind: 'undo', point: `pre:${last.id}`, label: beforeRestoreLabel(new Date(last.at)), undoes: last.id });
  }

  /**
   * The restore itself, synchronous from the first read to the reopen, so no other request can write in between:
   * log it as pending (with every agent's security state now, for the record), close, keep the pre-restore copy, copy
   * the source over the brain file, reopen, apply every security tombstone, mark it applied. If a step fails, the brain is put back
   * as it was and the entry marked failed; if even that fails, the entry stays pending and finishPending() (run before
   * every request) finishes it, with the server answering 503 until it does.
   * Also used by `carrybrain restore <file>` (no cooldown there).
   */
  restoreFile(userId: string, source: string, what: { kind: 'restore' | 'undo'; point: string; label: string; undoes?: number }): RestoreResult {
    if (!existsSync(source)) throw new HttpError(404, `No such snapshot: ${basename(source)}`);
    if (this.running.has(userId)) throw new HttpError(409, 'A snapshot is being written. Try again in a moment.');
    this.finishPending(); // an earlier restore that didn't finish comes first
    this.ensureDirs(userId);
    const target = this.tenancy.brainFile(userId);
    const db = this.tenancy.openBrain(userId).db;
    const revoked = revokedTokenHashes(db);
    const agents: AgentSecurity[] = agentSecurity(db); // a record of the state just before; the tombstones are what is enforced
    const at = this.clock().toISOString();
    const pre = join(this.preDir(userId), `${at.replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.sqlite`);
    const idx = this.tenancy.index;
    const id = Number(idx.prepare(`INSERT INTO restore_log (user_id, kind, point, label, at, pre_file, agents, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`)
      .run(userId, what.kind, what.point, what.label, at, pre, JSON.stringify(agents)).lastInsertRowid);
    let replaced = false;
    try {
      this.tenancy.closeBrain(userId);
      copyFileSync(target, pre);
      standalone(pre);
      for (const extra of [`${target}-wal`, `${target}-shm`]) rmSync(extra, { force: true });
      replaced = true;
      copyFileSync(source, target);
      tryChmod(target, 0o600);
      this.finish(this.logRow(userId, id, true)!, revoked); // migrations run as it opens: an older snapshot comes up to date
    } catch (e) {
      try {
        // Put the brain back as it was.
        if (replaced) {
          this.tenancy.closeBrain(userId);
          for (const extra of [`${target}-wal`, `${target}-shm`]) rmSync(extra, { force: true });
          copyFileSync(pre, target);
          tryChmod(target, 0o600);
        }
        this.tenancy.openBrain(userId);
        idx.prepare(`UPDATE restore_log SET state = 'failed' WHERE id = ? AND state = 'pending'`).run(id);
      } catch (e2) {
        console.error('carrybrain: could not put the brain back after a failed restore; requests answer 503 until it is finished', e2);
      }
      throw e;
    }
    return { status: 'restored', reload: true, restore: info(this.logRow(userId, id)!) };
  }

  /**
   * Finishes every restore still logged 'pending': one whose clean-up failed, or a server that stopped mid-restore. The
   * server calls this before each request (except /healthz) and answers 503 while it throws, so a brain file that was
   * replaced is never served before its agents' security state is put back. One small query when nothing is pending.
   */
  finishPending(): void {
    const rows = this.tenancy.index.prepare(`SELECT * FROM restore_log WHERE state = 'pending' ORDER BY id`).all() as LogRow[];
    for (const r of rows) this.finish(r, []);
  }

  /**
   * In the restored brain: afterRestore with ALL of this user's security tombstones, then the index. Revocations go to
   * the index's tokens too (tombstoned ones included, whether or not the restored brain has their row). A token whose agent is gone from the brain (made after the restored day) already fails there:
   * authenticate() needs a brain row with that id and that hash. Then the entry is applied (an undo marks its restore).
   */
  private finish(r: LogRow, revoked: string[]): void {
    const brain = this.tenancy.openBrain(r.user_id);
    const tombstones = this.tenancy.tombstones(r.user_id);
    afterRestore(brain, { kind: r.kind, label: r.label, point: r.point, revoked, agents: r.agents ? JSON.parse(r.agents) : null }, tombstones);
    const gone = brain.db.prepare('SELECT token_hash, revoked_at FROM agents WHERE revoked_at IS NOT NULL').all() as Array<{ token_hash: string; revoked_at: string }>;
    for (const [token_hash, t] of resolveTombstones(tombstones)) if (t.revoked) gone.push({ token_hash, revoked_at: t.revoked_at ?? r.at });
    const idx = this.tenancy.index;
    idx.transaction(() => {
      const revoke = idx.prepare('UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND token_hash = ? AND revoked_at IS NULL');
      for (const g of gone) revoke.run(g.revoked_at, r.user_id, g.token_hash);
      const undoes = r.kind === 'undo' ? /^pre:(\d+)$/.exec(r.point)?.[1] : undefined;
      if (undoes) idx.prepare('UPDATE restore_log SET undone_at = ? WHERE id = ? AND user_id = ? AND undone_at IS NULL').run(r.at, Number(undoes), r.user_id);
      idx.prepare(`UPDATE restore_log SET state = 'applied' WHERE id = ?`).run(r.id);
    })();
  }

  /** This user's applied restores, newest first. */
  log(userId: string): LogRow[] {
    return this.tenancy.index.prepare(`SELECT * FROM restore_log WHERE user_id = ? AND state = 'applied' ORDER BY id DESC LIMIT 100`).all(userId) as LogRow[];
  }
  private logRow(userId: string, id: number, anyState = false): LogRow | undefined {
    return this.tenancy.index.prepare(`SELECT * FROM restore_log WHERE user_id = ? AND id = ?${anyState ? '' : ` AND state = 'applied'`}`).get(userId, id) as LogRow | undefined;
  }
  private undoable(r: LogRow, now: Date): boolean {
    return now.getTime() - Date.parse(r.at) < UNDO_WINDOW_MS && existsSync(r.pre_file);
  }
  private cooldown(userId: string): void {
    const last = this.log(userId)[0];
    checkCooldown(last ? Date.parse(last.at) : null, this.clock().getTime());
  }
}

function info(r: LogRow): RestoreInfo {
  return { id: r.id, kind: r.kind, point: r.point, label: r.label, at: r.at, undo_until: undoUntil(r.at) };
}

/** Makes a copied brain file self-contained (rollback journal, not WAL) and owner-only, so it opens read-only later. */
function standalone(file: string): void {
  tryChmod(file, 0o600);
  const db = new Database(file);
  try { db.pragma('journal_mode = DELETE'); } finally { db.close(); }
  for (const extra of [`${file}-wal`, `${file}-shm`]) rmSync(extra, { force: true });
  tryChmod(file, 0o600);
}
