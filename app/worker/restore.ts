// "Restore a day" on Workers (src/restore.ts has the interface; docs/backups.md the design).
//
// It uses Durable Object point-in-time recovery (PITR) on the user's BrainDO:
//   - list:    ctx.storage.getBookmarkForTime() for 03:00 UTC on each of the last 30 days (a day that has no
//              bookmark is left out), plus "now" and the "before restore" points.
//   - restore: ctx.storage.onNextSessionRestoreBookmark(bookmark), which answers with a bookmark for the moment just
//              before (the undo), then ctx.abort(). The object restarts with its storage rewound. The abort cuts the
//              request off, so the Worker front (index.ts) turns that into 200 {status: "restoring", reload: true}.
//   - undo:    the same, to the bookmark saved with the last restore.
//
// That bookmark can't live in the brain's own storage: the restore rewinds it. It lives in RestoreLogDO, a second,
// small Durable Object per user (idFromName(userId)), with the log of restores (also the 2-minute rate limit) and a
// daily_stats row per day. There is no read-only view of a past bookmark, so the counts for a day ("120 facts, 6
// skills, 3 routines") come from that row, recorded before the first request after 03:00 UTC: the brain only changes
// on requests, so that is the state at 03:00.
//
// The "restore" event is written after the restart, by the first request into the restored brain (applyPending),
// together with applying every security tombstone (revocations, read-only scopes) and putting back the session epoch.
// Until that has worked, BrainDO answers every request with 503 (fail closed). The tombstones (src/restore.ts) live in
// RestoreLogDO too: BrainDO writes one there for every revocation and scope change before it answers, and keeps the
// resolved set in memory for authentication.
//
// PITR doesn't run in local dev (wrangler dev, vitest-pool-workers): "a durable log of data changes is not stored
// locally". Every call here then answers 501 with a clear message. The tests swap in a mock Pitr.

import { DurableObject } from 'cloudflare:workers';
import { HttpError } from '../src/errors.js';
import type { Brain } from '../src/brain.js';
import { runMigrations } from '../src/sql.js';
import {
  TOMBSTONE_KINDS, UNDO_WINDOW_MS, afterRestore, agentSecurity, backfillTombstones, beforeRestoreLabel, brainBornAt,
  checkCooldown, countBrain, dayLabel, parsePointId, revokedInLogEntry, revokedTokenHashes, undoUntil, utcDailyPoints,
  type AgentSecurity, type Tombstone, type TombstoneKind, type RestoreCounts, type RestoreInfo, type RestoreList, type RestorePoint, type RestoreResult, type RestoreService,
} from '../src/restore.js';
import { DoSqlDb } from './do-sql.js';

/** The PITR calls on ctx.storage (DurableObjectStorage). Swappable so tests can mock them. */
export interface Pitr {
  getCurrentBookmark(): Promise<string>;
  getBookmarkForTime(timestamp: number | Date): Promise<string>;
  onNextSessionRestoreBookmark(bookmark: string): Promise<string>;
}

export const LOCAL_DEV_MESSAGE = 'Restore uses Cloudflare point-in-time recovery, which does not run in local dev (wrangler dev): ' +
  'there is no local log of changes. Try it on a deployed Worker.';

/** A restore or undo the Worker front may turn an aborted request into "restoring" for. */
export const RESTARTING_WINDOW_MS = 60_000;

export interface LogEntry {
  id: number; kind: 'restore' | 'undo'; point: string; label: string; at: string; undo_bookmark: string;
  revoked: string[]; counts_before: RestoreCounts | null; undoes: number | null; session_epoch: number;
  /** Every agent's security state just before the restore, for the record (agentSecurity). null: older entry. */
  agents: AgentSecurity[] | null;
  state: 'pending' | 'applied' | 'failed'; undone_at: string | null;
}
export interface StatsRow extends RestoreCounts { day: string }

type Row = Omit<LogEntry, 'revoked' | 'counts_before' | 'agents'> & { revoked: string; counts_before: string | null; agents: string | null };
const entry = (r: Row): LogEntry => ({
  ...r, revoked: JSON.parse(r.revoked), counts_before: r.counts_before ? JSON.parse(r.counts_before) : null,
  agents: r.agents ? JSON.parse(r.agents) : null,
});

/**
 * One per user, next to that user's BrainDO. Never reached from outside: only BrainDO and the Worker front call it,
 * over RPC. Its storage is not rewound by the brain's restore.
 */
export class RestoreLogDO extends DurableObject {
  private readonly db: DoSqlDb;
  /** destroy() ran in this instance: the tables are gone until the next use makes them again (an empty log). */
  private destroyed = false;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.db = new DoSqlDb(ctx.storage);
    ctx.blockConcurrencyWhile(async () => { runMigrations(this.db, 'restore_log'); });
  }

  /**
   * Called by BrainDO before it handles a request, when it starts and once a UTC day: records the day's counts (the
   * first ones win) and returns the restores that haven't been applied to the brain yet, and every security tombstone.
   * agents: the brain's agents as they are now, for the one-time tombstone backfill (ignored once it has run).
   * counts null: the brain already sent today's (it keeps the day it checked in, so a restart doesn't count again).
   * since: the brain has a cached copy of this log's tombstones up to id `last`, for log `epoch`: only newer ones come
   * back (from: last). A different epoch (this log was deleted and made again) or none: all of them (from: 0). The
   * tombstones are append-only, so a cached copy, even one a restore rewound, is always a prefix of the log.
   */
  checkIn(day: string, counts: RestoreCounts | null, at: string, agents: AgentSecurity[] = [], since?: { epoch: string; last: number } | null):
    { pending: LogEntry[]; tombstones: Tombstone[]; epoch?: string; last?: number; from?: number } {
    this.revive();
    if (counts) {
      this.db.prepare('INSERT OR IGNORE INTO daily_stats (day, facts, skills, routines, recorded_at) VALUES (?, ?, ?, ?, ?)')
        .run(day, counts.facts, counts.skills, counts.routines, at);
      this.db.prepare('DELETE FROM daily_stats WHERE day < ?').run(new Date(Date.parse(at) - 40 * 86_400_000).toISOString().slice(0, 10));
    }
    this.backfill(agents, at);
    const pending = (this.db.prepare(`SELECT * FROM restore_log WHERE state = 'pending' ORDER BY id`).all() as Row[]).map(entry);
    if (since === undefined) return { pending, tombstones: this.tombstones() };
    const epoch = this.logEpoch(at);
    const from = since && since.epoch === epoch && Number.isInteger(since.last) && since.last >= 0 ? since.last : 0;
    const rows = this.db.prepare('SELECT id, token_hash, kind, at FROM security_tombstones WHERE id > ? ORDER BY id').all(from) as Array<Tombstone & { id: number }>;
    const last = rows.length ? rows[rows.length - 1].id : from;
    return { pending, tombstones: rows.map(({ id: _id, ...t }) => t), epoch, last, from };
  }

  /** A random id for this log, made on first use: a log deleted and made again has a new one (its ids restart). */
  private logEpoch(at: string): string {
    const e = this.db.prepare(`SELECT value FROM restore_log_meta WHERE key = 'epoch'`).pluck().get() as string | undefined;
    if (e) return e;
    const fresh = `${at}-${crypto.randomUUID()}`;
    this.db.prepare(`INSERT INTO restore_log_meta (key, value) VALUES ('epoch', ?)`).run(fresh);
    return fresh;
  }

  /**
   * Once: tombstones for every agent revoked or read-only in the brain now, and for every token a restore log entry
   * recorded as revoked (a pending restore's entry has the state from just before it, so a rewound revocation is
   * still covered). Runs in the first check-in after this log gained the tombstone table.
   */
  private backfill(agents: AgentSecurity[], at: string): void {
    if (this.db.prepare(`SELECT value FROM restore_log_meta WHERE key = 'backfilled_at'`).pluck().get() !== undefined) return;
    const history: string[] = [];
    for (const r of this.db.prepare('SELECT revoked, agents FROM restore_log').all() as Array<{ revoked: string; agents: string | null }>) {
      history.push(...revokedInLogEntry(JSON.parse(r.revoked), r.agents ? JSON.parse(r.agents) : null));
    }
    this.db.transaction(() => {
      for (const t of backfillTombstones(agents, history, at)) this.insertTombstone(t.token_hash, t.kind, t.at);
      this.db.prepare(`INSERT INTO restore_log_meta (key, value) VALUES ('backfilled_at', ?)`).run(at);
    })();
  }

  private insertTombstone(tokenHash: string, kind: TombstoneKind, at: string): void {
    if (!TOMBSTONE_KINDS.includes(kind) || !/^[0-9a-f]{64}$/.test(tokenHash)) throw new Error('Bad tombstone.');
    this.db.prepare('INSERT INTO security_tombstones (token_hash, kind, at) VALUES (?, ?, ?)').run(tokenHash, kind, at);
  }

  /** Hosted account delete: the whole log goes with the brain. Safe to call again (a retried delete). */
  async destroy(): Promise<boolean> {
    await this.ctx.storage.deleteAll();
    this.destroyed = true;
    return true;
  }

  /**
   * After destroy() in this instance, a brain provisioned again under the same name (the founder's "me" after an
   * account delete and a new sign-up) starts an empty log: the schema is made again on first use.
   */
  private revive(): void {
    if (!this.destroyed) return;
    runMigrations(this.db, 'restore_log');
    this.destroyed = false;
  }

  /** Appends one security tombstone. BrainDO awaits it before a revocation or scope change answers. */
  addTombstone(tokenHash: string, kind: TombstoneKind, at: string): void {
    this.revive();
    this.insertTombstone(tokenHash, kind, at);
  }

  /** Every security tombstone, oldest first (append order). */
  tombstones(): Tombstone[] {
    return this.db.prepare('SELECT token_hash, kind, at FROM security_tombstones ORDER BY id').all() as Tombstone[];
  }

  stats(): StatsRow[] {
    return this.db.prepare('SELECT day, facts, skills, routines FROM daily_stats ORDER BY day').all() as StatsRow[];
  }

  record(e: Omit<LogEntry, 'id' | 'state' | 'undone_at'>): LogEntry {
    const id = Number(this.db.prepare(
      'INSERT INTO restore_log (kind, point, label, at, undo_bookmark, revoked, counts_before, undoes, session_epoch, agents) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(e.kind, e.point, e.label, e.at, e.undo_bookmark, JSON.stringify(e.revoked), e.counts_before ? JSON.stringify(e.counts_before) : null, e.undoes, e.session_epoch,
      e.agents ? JSON.stringify(e.agents) : null).lastInsertRowid);
    return this.get(id)!;
  }

  setUndoBookmark(id: number, bookmark: string): void {
    this.db.prepare('UPDATE restore_log SET undo_bookmark = ? WHERE id = ?').run(bookmark, id);
  }

  markFailed(id: number): void {
    this.db.prepare(`UPDATE restore_log SET state = 'failed' WHERE id = ? AND state = 'pending'`).run(id);
  }

  /** The brain has restarted into this restore. An undo marks the restore it took back. */
  markApplied(id: number, at: string): void {
    this.db.transaction(() => {
      const e = this.get(id);
      if (!e || e.state !== 'pending') return;
      this.db.prepare(`UPDATE restore_log SET state = 'applied' WHERE id = ?`).run(id);
      if (e.undoes) this.db.prepare('UPDATE restore_log SET undone_at = ? WHERE id = ? AND undone_at IS NULL').run(at, e.undoes);
    })();
  }

  get(id: number): LogEntry | null {
    const r = this.db.prepare('SELECT * FROM restore_log WHERE id = ?').get(id) as Row | undefined;
    return r ? entry(r) : null;
  }

  /** Newest first. */
  list(limit = 50): LogEntry[] {
    return (this.db.prepare('SELECT * FROM restore_log ORDER BY id DESC LIMIT ?').all(limit) as Row[]).map(entry);
  }

  /** The newest entry that didn't fail (the rate limit counts it, and the Worker front looks at it after an abort). */
  latest(): LogEntry | null {
    this.revive();
    const r = this.db.prepare(`SELECT * FROM restore_log WHERE state != 'failed' ORDER BY id DESC LIMIT 1`).get() as Row | undefined;
    return r ? entry(r) : null;
  }
}

/** What PitrRestore needs from BrainDO. */
export interface PitrDeps {
  pitr: () => Pitr;
  log: () => DurableObjectStub<RestoreLogDO>;
  brain: () => Brain;
  now: () => Date;
  /** Run fn with no other request let into the object (ctx.blockConcurrencyWhile). */
  exclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Ask BrainDO to call ctx.abort() once this request's handler has returned. */
  abortAfterResponse: () => void;
}

const info = (e: LogEntry): RestoreInfo => ({ id: e.id, kind: e.kind, point: e.point, label: e.label, at: e.at, undo_until: undoUntil(e.at) });

export class PitrRestore implements RestoreService {
  constructor(private readonly d: PitrDeps) {}

  /**
   * Local dev check. Seen in workerd (wrangler dev, vitest-pool-workers): getBookmarkForTime() throws "This Durable
   * Object's storage back-end does not implement point-in-time recovery." (getCurrentBookmark() answers there, with
   * an all-zero bookmark on a new object, so it is no test.) A bookmark for a minute ago is cheap on Cloudflare.
   */
  private async available(): Promise<void> {
    try { await this.d.pitr().getBookmarkForTime(this.d.now().getTime() - 60_000); } catch (err) {
      if (isNoPitr(err)) throw new HttpError(501, LOCAL_DEV_MESSAGE);
      // Any other refusal means PITR runs but has nothing for that time: a brand-new brain answers "This database
      // has no history." and then, for a while, "Requested time is before this database existed." It has no days
      // yet; the list below leaves out each day it can't answer for, so it shows just "now".
    }
  }

  /**
   * Runs fn with no other request let in. An error thrown inside blockConcurrencyWhile resets the object, so fn's
   * errors (a 404, the 429) are carried out of it and thrown after.
   */
  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const out = await this.d.exclusive(async () => {
      try { return { ok: true as const, value: await fn() }; } catch (error) { return { ok: false as const, error }; }
    });
    if (!out.ok) throw out.error;
    return out.value;
  }

  /** The daily points the brain existed for. */
  private days(): Array<{ day: string; at: Date }> {
    const born = brainBornAt(this.d.brain().db);
    const bornMs = born ? Date.parse(born) : 0;
    return utcDailyPoints(this.d.now()).filter((p) => p.at.getTime() >= bornMs);
  }

  private undoable(e: LogEntry, now: Date): boolean {
    return e.state === 'applied' && now.getTime() - Date.parse(e.at) < UNDO_WINDOW_MS;
  }

  async listRestorePoints(_userId: string): Promise<RestoreList> {
    await this.available();
    const now = this.d.now();
    const log = this.d.log();
    const [stats, entries] = await Promise.all([log.stats(), log.list()]);
    const days = this.days();
    // getBookmarkForTime for each day: a day it can't answer for (outside the window, before the object) is left out.
    const marks = await Promise.allSettled(days.map((p) => this.d.pitr().getBookmarkForTime(p.at)));
    if (marks.some((m) => m.status === 'rejected' && isNoPitr(m.reason))) {
      throw new HttpError(501, LOCAL_DEV_MESSAGE);
    }
    const points: RestorePoint[] = [{ id: 'now', kind: 'now', at: now.toISOString(), label: 'Now', counts: countBrain(this.d.brain().db) }];
    days.forEach((p, i) => {
      if (marks[i].status !== 'fulfilled') return;
      points.push({ id: `day:${p.day}`, kind: 'day', at: p.at.toISOString(), label: dayLabel(p.at), counts: countsFor(stats, p.day) });
    });
    for (const e of entries) {
      if (!this.undoable(e, now)) continue;
      points.push({ id: `pre:${e.id}`, kind: 'before_restore', at: e.at, label: beforeRestoreLabel(new Date(e.at)), ...(e.counts_before ? { counts: e.counts_before } : {}) });
    }
    points.sort((a, b) => (a.kind === 'now' ? -1 : b.kind === 'now' ? 1 : a.at < b.at ? 1 : -1));
    const last = entries.find((e) => e.state !== 'failed');
    return { points, undo: last && !last.undone_at && this.undoable(last, now) ? info(last) : null, method: 'pitr' };
  }

  async restoreTo(_userId: string, pointId: string): Promise<RestoreResult> {
    const p = parsePointId(pointId);
    if (p.kind === 'now') throw new HttpError(400, 'The brain is already at "now".');
    await this.available();
    return this.exclusive(async () => {
      const log = this.d.log();
      await this.cooldown(log);
      if (p.kind === 'day') {
        const day = this.days().find((d) => d.day === p.day);
        if (!day) throw new HttpError(404, `No restore point for ${p.day}: the last 30 days only.`);
        let bookmark: string;
        try { bookmark = await this.d.pitr().getBookmarkForTime(day.at); } catch (err) {
          if (isNoPitr(err)) throw new HttpError(501, LOCAL_DEV_MESSAGE);
          throw new HttpError(404, `No restore point for ${p.day}.`);
        }
        return this.schedule(log, bookmark, { kind: 'restore', point: `day:${p.day}`, label: dayLabel(day.at), undoes: null });
      }
      const e = await log.get(p.restoreId);
      if (!e || !this.undoable(e, this.d.now())) throw new HttpError(404, 'That before-restore point is gone (it is kept for 7 days).');
      return this.schedule(log, e.undo_bookmark, { kind: 'restore', point: `pre:${e.id}`, label: beforeRestoreLabel(new Date(e.at)), undoes: null });
    });
  }

  async undoRestore(_userId: string): Promise<RestoreResult> {
    await this.available();
    return this.exclusive(async () => {
      const log = this.d.log();
      const last = await log.latest();
      if (!last || last.undone_at || !this.undoable(last, this.d.now())) throw new HttpError(409, 'There is no restore to undo.');
      await this.cooldown(log);
      return this.schedule(log, last.undo_bookmark, { kind: 'undo', point: `pre:${last.id}`, label: beforeRestoreLabel(new Date(last.at)), undoes: last.id });
    });
  }

  private async cooldown(log: DurableObjectStub<RestoreLogDO>): Promise<void> {
    const last = await log.latest();
    checkCooldown(last ? Date.parse(last.at) : null, this.d.now().getTime());
  }

  /**
   * Logs the restore first (so nothing is scheduled that the log doesn't know about), then schedules it, then saves
   * the bookmark PITR gives for "just before" as the undo, then asks for the abort that applies it. The entry records
   * every agent's security state now; what applyPending enforces after the restart is the security tombstones.
   */
  private async schedule(log: DurableObjectStub<RestoreLogDO>, bookmark: string, what: Pick<LogEntry, 'kind' | 'point' | 'label' | 'undoes'>): Promise<RestoreResult> {
    const pitr = this.d.pitr();
    const db = this.d.brain().db;
    const provisional = await pitr.getCurrentBookmark(); // replaced below by onNextSessionRestoreBookmark's answer
    const e = await log.record({
      ...what, at: this.d.now().toISOString(), undo_bookmark: provisional,
      revoked: revokedTokenHashes(db), counts_before: countBrain(db), session_epoch: sessionEpoch(db),
      agents: agentSecurity(db),
    });
    let undo: string;
    try {
      undo = await pitr.onNextSessionRestoreBookmark(bookmark);
    } catch (err) {
      await log.markFailed(e.id);
      throw err;
    }
    try { await log.setUndoBookmark(e.id, undo); } catch (err) { console.error('carrybrain: could not save the undo bookmark; the provisional one stays', err); }
    this.d.abortAfterResponse();
    return { status: 'restoring', reload: true, restore: info(e) };
  }
}

/** The error workerd gives locally, where there is no PITR. */
export const isNoPitr = (err: unknown) => /does not implement point-in-time recovery/i.test(String(err));

/**
 * Counts for a day: the first row recorded on or after it. A day with no row had no request after its 03:00, so
 * nothing changed until the next recorded row. Only once rows were being recorded by that day (older days: unknown).
 */
export function countsFor(stats: StatsRow[], day: string): RestoreCounts | undefined {
  if (!stats.length || stats[0].day > day) return undefined;
  const r = stats.find((s) => s.day >= day);
  return r ? { facts: r.facts, skills: r.skills, routines: r.routines } : undefined;
}

/**
 * In the restored brain, after the restart: for each pending restore, apply ALL security tombstones (re-revoke, narrow
 * scopes), keep ended sessions ended, write its event. Throws if any step fails; BrainDO then answers 503 until it works.
 */
export async function applyPending(brain: Brain, log: DurableObjectStub<RestoreLogDO>, pending: LogEntry[], tombstones: Tombstone[], now: Date): Promise<void> {
  for (const e of pending) {
    afterRestore(brain, e, tombstones);
    keepSessionsEnded(brain.db, e.session_epoch ?? 0);
    await log.markApplied(e.id, now.toISOString());
  }
}

/** The brain's session epoch (do_meta). Sign-out bumps it; see SessionStore in worker/index.ts. */
export function sessionEpoch(db: Brain['db']): number {
  return Number(db.prepare(`SELECT value FROM do_meta WHERE key = 'session_epoch'`).pluck().get() ?? 0);
}

/**
 * A restore rewinds the brain object's storage, including the session epoch, which would bring back sessions that
 * a sign-out had ended. Set the epoch to at least what it was just before the restore: the session that asked for the
 * restore keeps working, and every session ended before it stays ended.
 */
export function keepSessionsEnded(db: Brain['db'], before: number): void {
  if (sessionEpoch(db) >= before) return;
  db.prepare(`INSERT INTO do_meta (key, value) VALUES ('session_epoch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(before));
}
