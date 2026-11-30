// "Restore a day" (spec 10 and 11, docs/backups.md): the interface both runtimes implement, and the parts they share.
//   Node:    src/backup.ts. Nightly SQLite snapshot files (db.backup()) in DATA_DIR/backups/<userId>/, restored
//            by copying one over the brain file. The log of restores is in index.sqlite.
//   Workers: worker/restore.ts. Durable Object point-in-time recovery (getBookmarkForTime,
//            onNextSessionRestoreBookmark, ctx.abort()). The log of restores and the daily counts are in a
//            second Durable Object (RestoreLogDO), because a restore rewinds the brain's own storage.
// Nothing here imports a runtime module.

import { HttpError } from './errors.js';
import type { Brain, Scope } from './brain.js';
import type { SqlDb } from './sql.js';

/** How many days back a user can restore. */
export const RESTORE_DAYS = 30;
/** Workers: the daily points are this hour, UTC. Node takes its snapshot on the first request after 03:00 local. */
export const SNAPSHOT_HOUR = 3;
/** One restore (or undo) every 2 minutes per user. */
export const RESTORE_COOLDOWN_MS = 2 * 60_000;
/** A restore can be undone for this long (the promise is at least 24 hours). */
export const UNDO_WINDOW_MS = 7 * 24 * 3600_000;
const DAY_MS = 24 * 3600_000;

export interface RestoreCounts { facts: number; skills: number; routines: number }

export type RestorePointKind = 'now' | 'day' | 'before_restore';

/**
 * One place the brain can go back to. id: "now", "day:YYYY-MM-DD" or "pre:<restore id>".
 * counts: what the brain held at that point, when known ("On 28 Nov your brain had 120 facts, 6 skills, 3 routines").
 */
export interface RestorePoint { id: string; kind: RestorePointKind; at: string; label: string; counts?: RestoreCounts }

/** A restore that happened (or an undo of one). undo_until: when POST /api/restore/undo stops working for it. */
export interface RestoreInfo {
  id: number; kind: 'restore' | 'undo'; point: string; label: string; at: string; undo_until: string;
}

export interface RestoreList {
  points: RestorePoint[];
  /** The latest restore, while it can still be undone. null when there's nothing to undo. */
  undo: RestoreInfo | null;
  /** Node: "snapshots" (files). Workers: "pitr" (Cloudflare point-in-time recovery). */
  method: 'snapshots' | 'pitr';
}

/**
 * restored: done, the next request sees the old brain (Node).
 * restoring: the brain restarts to apply it (Workers); the client reloads after a moment.
 */
export interface RestoreResult { status: 'restored' | 'restoring'; reload: true; restore: RestoreInfo }

/** The one interface, implemented per runtime. userId is the signed-in owner. */
export interface RestoreService {
  listRestorePoints(userId: string): Promise<RestoreList>;
  restoreTo(userId: string, pointId: string): Promise<RestoreResult>;
  undoRestore(userId: string): Promise<RestoreResult>;
}

// ---------------------------------------------------------------- points

export type ParsedPoint = { kind: 'now' } | { kind: 'day'; day: string } | { kind: 'before_restore'; restoreId: number };

export function parsePointId(id: unknown): ParsedPoint {
  const s = typeof id === 'string' ? id.trim() : '';
  if (s === 'now') return { kind: 'now' };
  let m: RegExpExecArray | null;
  if ((m = /^day:(\d{4}-\d{2}-\d{2})$/.exec(s)) && !Number.isNaN(Date.parse(`${m[1]}T00:00:00Z`))) return { kind: 'day', day: m[1] };
  if ((m = /^pre:(\d{1,12})$/.exec(s))) return { kind: 'before_restore', restoreId: Number(m[1]) };
  throw new HttpError(400, 'point must be a restore point id from GET /api/restore-points ("day:YYYY-MM-DD" or "pre:<id>").');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');

/** "28 Nov 2026, 03:00 UTC". The UI can reformat `at` in the viewer's time zone. */
export function utcLabel(at: Date): string {
  return `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()}, ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())} UTC`;
}

export const dayLabel = (at: Date) => utcLabel(at);
export const beforeRestoreLabel = (at: Date) => `Before the restore on ${utcLabel(at)}`;

/** The daily point times on Workers: SNAPSHOT_HOUR UTC on each of the last RESTORE_DAYS days, newest first. */
export function utcDailyPoints(now: Date): Array<{ day: string; at: Date }> {
  const latest = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), SNAPSHOT_HOUR));
  if (latest.getTime() > now.getTime()) latest.setUTCDate(latest.getUTCDate() - 1);
  const out: Array<{ day: string; at: Date }> = [];
  for (let i = 0; i < RESTORE_DAYS; i++) {
    const at = new Date(latest.getTime() - i * DAY_MS);
    if (now.getTime() - at.getTime() >= RESTORE_DAYS * DAY_MS) break; // PITR reaches back exactly 30 days
    out.push({ day: at.toISOString().slice(0, 10), at });
  }
  return out;
}

/** The UTC day whose daily point the current state belongs to: today after 03:00 UTC, else yesterday. */
export function utcSnapshotDay(now: Date): string {
  return new Date(now.getTime() - SNAPSHOT_HOUR * 3600_000).toISOString().slice(0, 10);
}

/** Refuses a restore within RESTORE_COOLDOWN_MS of the last one. */
export function checkCooldown(lastAtMs: number | null, nowMs: number): void {
  if (lastAtMs === null) return;
  const wait = Math.ceil((lastAtMs + RESTORE_COOLDOWN_MS - nowMs) / 1000);
  if (wait > 0) throw new HttpError(429, `One restore every 2 minutes. Try again in ${wait} seconds.`, { 'Retry-After': String(wait) });
}

/** When a restore made at `atIso` can no longer be undone. */
export const undoUntil = (atIso: string) => new Date(Date.parse(atIso) + UNDO_WINDOW_MS).toISOString();

// ---------------------------------------------------------------- reading and fixing a brain database

const hasTable = (db: SqlDb, name: string) => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);

/** Live facts, skills and routines, the numbers the UI shows for a point. */
export function countBrain(db: SqlDb): RestoreCounts {
  const n = (sql: string) => { try { return Number(db.prepare(sql).pluck().get() ?? 0); } catch { return 0; } }; // older snapshot: no table yet
  return {
    // topic_counts (migration 004, kept by triggers) instead of counting the facts; an older snapshot has no such table.
    facts: hasTable(db, 'topic_counts') ? n('SELECT COALESCE(SUM(live), 0) FROM topic_counts') : n(`SELECT COUNT(*) FROM facts WHERE status = 'live' AND action = 'save'`),
    skills: n(`SELECT COUNT(*) FROM skills WHERE status = 'live'`),
    routines: n(`SELECT COUNT(*) FROM routines WHERE status = 'live'`),
  };
}

/** When the brain was made (its first migration), so no point is offered from before it existed. */
export function brainBornAt(db: SqlDb): string | null {
  return (db.prepare('SELECT MIN(applied_at) FROM schema_migrations').pluck().get() as string | null) ?? null;
}

/**
 * Token hashes revoked right now. Kept with each restore (the older log column) and revoked again after it. The
 * security tombstones below supersede it.
 */
export function revokedTokenHashes(db: SqlDb): string[] {
  return db.prepare('SELECT token_hash FROM agents WHERE revoked_at IS NOT NULL').pluck().all() as string[];
}

/** One agent's security state, by token hash. */
export interface AgentSecurity { token_hash: string; scope: Scope; revoked_at: string | null }

/**
 * Every agent's security state right now. Stored with each restore log entry as a record of the state just before it
 * (for display and for the tombstone backfill). It is not what a restore enforces: the security tombstones are.
 */
export function agentSecurity(db: SqlDb): AgentSecurity[] {
  return db.prepare('SELECT token_hash, scope, revoked_at FROM agents ORDER BY id').all() as AgentSecurity[];
}

// ---------------------------------------------------------------- security tombstones

/**
 * The permanent log of agent-security changes, kept where no restore can rewind it (Node: index.sqlite; Workers:
 * RestoreLogDO). One entry per revocation or scope change, written at the moment of the change, append-only:
 *   revoked        the token was revoked. Final: nothing after it brings the token back.
 *   read_only      the owner set the agent to read.
 *   write_granted  the owner set it back to write (only an explicit owner action after a read_only writes one).
 * It is the source of truth for agent access after a restore or undo (afterRestore), and authentication checks it too.
 */
export type TombstoneKind = 'revoked' | 'read_only' | 'write_granted';
export const TOMBSTONE_KINDS: readonly TombstoneKind[] = ['revoked', 'read_only', 'write_granted'];
export interface Tombstone { token_hash: string; kind: TombstoneKind; at: string }

/** What the tombstones say about one token. scope: the latest read_only/write_granted, null if neither was written. */
export interface TokenSecurity { revoked: boolean; revoked_at: string | null; scope: Scope | null }

/**
 * Resolves the log per token. `entries` must be in append order (oldest first): the latest entry decides the scope,
 * and a revocation is final whatever comes after it.
 */
export function resolveTombstones(entries: readonly Tombstone[]): Map<string, TokenSecurity> {
  const out = new Map<string, TokenSecurity>();
  for (const e of entries) {
    const t = out.get(e.token_hash) ?? { revoked: false, revoked_at: null, scope: null };
    if (e.kind === 'revoked') { if (!t.revoked) { t.revoked = true; t.revoked_at = e.at; } }
    else if (e.kind === 'read_only') t.scope = 'read';
    else if (e.kind === 'write_granted') t.scope = 'write';
    out.set(e.token_hash, t);
  }
  return out;
}

/** The tombstone a scope change writes. */
export const scopeTombstone = (scope: Scope): TombstoneKind => (scope === 'read' ? 'read_only' : 'write_granted');

/**
 * The tombstones that cover existing state, written once when the log is first created: every revoked agent and every
 * read-scope agent in `current`, plus every token a restore log entry ever recorded as revoked (`history`; revoked is
 * final, so an older record of it is still true). History never adds read_only: a later write grant left no record.
 */
export function backfillTombstones(current: readonly AgentSecurity[], history: readonly string[], at: string): Tombstone[] {
  const out: Tombstone[] = [];
  const revoked = new Set<string>();
  for (const a of current) {
    if (a.revoked_at) { revoked.add(a.token_hash); out.push({ token_hash: a.token_hash, kind: 'revoked', at: a.revoked_at }); }
    else if (a.scope === 'read') out.push({ token_hash: a.token_hash, kind: 'read_only', at });
  }
  for (const h of history) if (!revoked.has(h)) { revoked.add(h); out.push({ token_hash: h, kind: 'revoked', at }); }
  return out;
}

/** Token hashes a restore log entry recorded as revoked (its `revoked` list and its agents snapshot), for the backfill. */
export function revokedInLogEntry(revoked: string[] | null | undefined, agents: AgentSecurity[] | null | undefined): string[] {
  return [...(revoked ?? []), ...(agents ?? []).filter((a) => a.revoked_at).map((a) => a.token_hash)];
}

/**
 * Applies every tombstone to the brain's agents: revoked -> revoked; a read_only that is the token's latest scope entry
 * -> read. Never widens: a write_granted leaves a restored read row read. Returns the number of rows changed.
 */
export function applyTombstones(db: SqlDb, tombstones: readonly Tombstone[], now: string): number {
  const state = resolveTombstones(tombstones);
  if (!state.size) return 0;
  const revoke = db.prepare('UPDATE agents SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL');
  const narrow = db.prepare(`UPDATE agents SET scope = 'read' WHERE token_hash = ? AND scope != 'read'`);
  let n = 0;
  for (const [hash, t] of state) {
    if (t.revoked) n += revoke.run(t.revoked_at ?? now, hash).changes;
    if (t.scope === 'read') n += narrow.run(hash).changes;
  }
  return n;
}

export interface AfterRestoreEntry {
  kind: 'restore' | 'undo'; label: string; point: string;
  /** Token hashes revoked before the restore (the older log column, still applied; the tombstones cover them too). */
  revoked: string[];
  /**
   * The agents' state just before the restore, when the log entry has it. Applied as well, and only ever narrowing
   * (revoked stays revoked, read beats write), so log entries written before the tombstone log existed are covered.
   */
  agents?: AgentSecurity[] | null;
}

/**
 * Runs in the restored brain, after the restore or undo: applies ALL security tombstones (applyTombstones), so going
 * back in time never gives an agent back a token or a scope the owner took away, whenever that was. Then writes the
 * "restore" event (so it lands in the brain the user now sees, not in the one that was replaced).
 * Agents made after the restored day aren't in the restored brain, so their tokens match no row and fail to sign in.
 * Idempotent apart from the event.
 */
export function afterRestore(brain: Brain, entry: AfterRestoreEntry, tombstones: readonly Tombstone[]): void {
  brain.db.transaction(() => {
    const now = brain.now();
    let n = applyTombstones(brain.db, tombstones, now);
    const revoke = brain.db.prepare('UPDATE agents SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL');
    for (const h of entry.revoked) n += revoke.run(now, h).changes;
    const toRead = brain.db.prepare(`UPDATE agents SET scope = 'read' WHERE token_hash = ? AND scope != 'read'`);
    for (const a of entry.agents ?? []) {
      if (a.revoked_at) n += revoke.run(now, a.token_hash).changes;
      else if (a.scope === 'read') n += toRead.run(a.token_hash).changes;
    }
    brain.logEvent(null, 'restore', null, {
      reason: entry.kind === 'undo' ? `Undid the last restore (back to ${entry.label})` : `Restored the brain to ${entry.label}`,
      ...(n ? { count: n } : {}),
    });
  })();
}
