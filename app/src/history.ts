// History (spec 7.10, round-17 pick A with C's detail panel): what was added, changed, removed or approved, and when,
// newest first, 50 at a time. Every change is kept (events are pruned only of reads, after 30 days); reads are not rows
// here but one count per day and agent ("Claude Code read your brain 14 times"). Each row says who (an agent, with its
// helper, or you), what (a verb), on what (a fact, skill, routine, handoff, focus or portrait), and whether Undo works.

import type { DB } from './sql.js';
import type { AgentKind, EventDetail } from './brain.js';

/** One page of History. */
export const HISTORY_PAGE = 50;
/** The actions History shows. Reads, exports, expiry and the brain's own upkeep are left out. */
export const HISTORY_ACTIONS = [
  'save', 'forget', 'edit', 'pin', 'approve', 'dismiss', 'confirm', 'restore', 'undo', 'import',
  'review_approve', 'review_dismiss', 'review_keep', 'review_remove',
  'skill_save', 'skill_approve', 'skill_dismiss', 'skill_forget', 'skill_restore',
  'routine_save', 'routine_move', 'routine_approve', 'routine_dismiss', 'routine_forget', 'routine_cancel_move', 'routine_keep_only', 'routine_handoff_done',
  'handoff', 'handoff_done', 'handoff_dismiss', 'handoff_reopen', 'handoff_approve',
  'focus_set', 'focus_clear', 'focus_approve', 'focus_dismiss',
  'portrait_set', 'portrait_clear', 'portrait_approve', 'portrait_dismiss',
  'agent_add', 'agent_revoke', 'topic_move',
] as const;
const READS = ['read_brief', 'sync', 'search'];
const UNDOABLE_HANDOFF = ['handoff_done', 'handoff_reopen', 'handoff_approve', 'handoff_dismiss'];
const TEXT_MAX = 400;

export type HistoryObject = 'fact' | 'decision' | 'lesson' | 'skill' | 'routine' | 'handoff' | 'focus' | 'portrait' | 'agent' | 'many';

export interface HistoryRow {
  id: number;
  at: string;
  /** null: you. */
  who: { id: number; name: string; kind: AgentKind; helper: string | null } | null;
  verb: string;
  object: HistoryObject;
  text: string | null;
  topic: string | null;
  fact_id: number | null;
  /** Held: waiting for your OK. */
  waiting: boolean;
  undoable: boolean;
  undone: boolean;
}

export interface HistoryReads { day: string; agent: { id: number; name: string; kind: AgentKind }; helper: string | null; count: number }

export interface HistoryPage {
  rows: HistoryRow[];
  /** Reads per local day and agent, for the days this page covers. */
  reads: HistoryReads[];
  /** Pass as before for the next page; null at the end. */
  next: number | null;
  /** The agents with any change, for the filter chips (you are always a chip). */
  agents: Array<{ id: number; name: string; kind: AgentKind }>;
}

export interface HistoryOpts { before?: number; agent?: string; q?: string; limit?: number; tzOffset?: number }

interface EventRow {
  id: number; action: string; at: string; detail: string | null; fact_id: number | null; helper: string | null; undone_at: string | null;
  agent_id: number | null; name: string | null; kind: AgentKind | null;
  f_text: string | null; f_topic: string | null; f_kind: string | null; f_status: string | null; f_action: string | null;
}

const clip = (s: string | null | undefined) => (s == null ? null : s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX - 1)}…` : s);

export function history(db: DB, opts: HistoryOpts = {}): HistoryPage {
  const limit = Math.min(Math.max(Math.floor(Number(opts.limit) || HISTORY_PAGE), 1), 100);
  const where: string[] = [`e.action IN (${HISTORY_ACTIONS.map(() => '?').join(', ')})`];
  const args: unknown[] = [...HISTORY_ACTIONS];
  if (opts.before && Number.isInteger(opts.before)) { where.push('e.id < ?'); args.push(opts.before); }
  if (opts.agent === 'you') where.push('e.agent_id IS NULL');
  else if (opts.agent && /^\d+$/.test(opts.agent)) { where.push('e.agent_id = ?'); args.push(Number(opts.agent)); }
  // An agent's confirm is a read in disguise ("still true"); only your Keep is a change.
  where.push(`NOT (e.action = 'confirm' AND e.agent_id IS NOT NULL)`);
  const q = String(opts.q ?? '').trim().slice(0, 100);
  if (q) { where.push(`f.text LIKE ? ESCAPE '\\'`); args.push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`); }
  // NOT INDEXED: walk the events newest first and stop at the page (an index on action would sort them all).
  const events = db.prepare(`
    SELECT e.id, e.action, e.at, e.detail, e.fact_id, e.helper, e.undone_at, e.agent_id, a.name, a.kind,
      f.text AS f_text, f.topic AS f_topic, f.kind AS f_kind, f.status AS f_status, f.action AS f_action
    FROM events e NOT INDEXED LEFT JOIN agents a ON a.id = e.agent_id LEFT JOIN facts f ON f.id = e.fact_id
    WHERE ${where.join(' AND ')} ORDER BY e.id DESC LIMIT ?`).all(...args, limit + 1) as EventRow[];
  const more = events.length > limit;
  const page = events.slice(0, limit);
  const rows = page.map((e) => describe(db, e));

  // Reads: one count per local day and agent, between this page's oldest row and its newest (or now, on page one).
  let reads: HistoryReads[] = [];
  if (!q && opts.agent !== 'you') {
    const off = Number.isFinite(opts.tzOffset) ? Math.max(-840, Math.min(840, Math.trunc(opts.tzOffset!))) : 0;
    const from = more ? page[page.length - 1].at : '0000';
    // Page two and on: up to the event the previous page ended at (so no read falls between two pages).
    const to = opts.before ? (db.prepare('SELECT at FROM events WHERE id = ?').pluck().get(opts.before) as string | undefined) ?? '9999' : '9999';
    const rArgs: unknown[] = [from, to];
    let agentSql = '';
    if (opts.agent && /^\d+$/.test(opts.agent)) { agentSql = 'AND e.agent_id = ?'; rArgs.push(Number(opts.agent)); }
    reads = (db.prepare(`
      SELECT date(e.at, '${-off} minutes') AS day, e.agent_id, a.name, a.kind, e.helper, COUNT(*) AS count
      FROM events e JOIN agents a ON a.id = e.agent_id
      WHERE e.action IN (${READS.map((r) => `'${r}'`).join(', ')}) AND e.at >= ? AND e.at < ? ${agentSql}
      GROUP BY day, e.agent_id, e.helper ORDER BY day DESC, count DESC`).all(...rArgs) as Array<{ day: string; agent_id: number; name: string; kind: AgentKind; helper: string | null; count: number }>)
      .map((r) => ({ day: r.day, agent: { id: r.agent_id, name: r.name, kind: r.kind }, helper: r.helper, count: Number(r.count) }));
  }
  const agents = db.prepare(`SELECT id, name, kind FROM agents WHERE first_brief_at IS NOT NULL OR learned_count > 0 OR last_seen_at IS NOT NULL ORDER BY revoked_at IS NOT NULL, created_at`).all() as HistoryPage['agents'];
  return { rows, reads, next: more ? page[page.length - 1].id : null, agents };
}

/** One event as a History row. */
function describe(db: DB, e: EventRow): HistoryRow {
  let d: EventDetail = {};
  try { d = e.detail ? JSON.parse(e.detail) : {}; } catch { /* an old row */ }
  const who = e.agent_id === null ? null : { id: e.agent_id, name: e.name ?? 'An agent', kind: (e.kind ?? 'other') as AgentKind, helper: e.helper };
  const factObj = (): HistoryObject => (e.f_kind === 'decision' ? 'decision' : e.f_kind === 'lesson' ? 'lesson' : 'fact');
  const base = { id: e.id, at: e.at, who, text: clip(e.f_text), topic: e.f_topic, fact_id: e.fact_id, waiting: false, undone: !!e.undone_at };
  const row = (verb: string, object: HistoryObject, extra: Partial<HistoryRow> = {}): HistoryRow =>
    // A row still waiting for your OK has Approve and Dismiss in Needs a look, not Undo.
    ({ ...base, verb, object, ...extra, undoable: extra.undoable ?? (!e.undone_at && !extra.waiting && undoable(e.action, d)) });
  const n = d.count ?? d.events?.length ?? 0;
  const one = <T>(sql: string, id: number | undefined) => (id === undefined ? undefined : db.prepare(sql).get(id) as T | undefined);

  switch (e.action) {
    case 'save': {
      if (d.source_id !== undefined) return row('also said', factObj());
      const mine = d.changes?.find((c) => c.id === e.fact_id);
      const replaced = d.changes?.some((c) => c.id !== e.fact_id && c.to === 'replaced');
      if (mine?.to === 'held') return row(e.f_action === 'forget' ? 'asked to remove' : 'suggested', factObj(), { waiting: e.f_status === 'held' });
      return row(replaced ? 'changed' : 'added', factObj());
    }
    // An agent's forget is a request: you answer it in Needs a look.
    case 'forget': return who ? row('asked to remove', factObj(), { waiting: d.changes?.some((c) => c.to === 'held'), undoable: false }) : row('removed', factObj());
    case 'edit': return row('edited', factObj());
    case 'pin': return row(d.pin?.from ? 'unpinned' : 'pinned', factObj());
    case 'approve': return row('approved', factObj());
    case 'dismiss': return row('dismissed', factObj());
    case 'confirm': return row('kept', factObj());
    case 'restore': return e.fact_id ? row('restored', factObj()) : row('restored a day', 'many', { text: d.reason ?? null });
    case 'undo': return row('undid a change', e.fact_id ? factObj() : 'many', { undoable: false });
    case 'import': return row(`imported ${n || d.changes?.length || ''}`.trim(), 'many', { text: null });
    case 'agent_add': return row('connected', 'agent', { text: d.reason ?? null });
    case 'agent_revoke': return row('revoked', 'agent', { text: d.reason ?? null });
    case 'topic_move': return row(`moved ${n === 1 ? '1 fact' : `${n} facts`}`, 'many', { text: d.topic_move ? `${d.topic_move.from} → ${d.topic_move.to}` : null });
  }
  if (e.action.startsWith('review_')) {
    const verb = { review_approve: 'approved', review_dismiss: 'dismissed', review_keep: 'kept', review_remove: 'removed' }[e.action] ?? 'reviewed';
    return row(`${verb} ${n}`, 'many', { text: null });
  }
  if (e.action.startsWith('skill_')) {
    const c = d.skills?.[d.skills.length - 1];
    const s = one<{ name: string; description: string }>('SELECT name, description FROM skills WHERE id = ?', c?.id);
    const verb = e.action === 'skill_save'
      ? (c?.to === 'held' ? 'suggested' : d.skills?.some((x) => x.to === 'replaced') ? 'changed' : 'added')
      : ({ skill_approve: 'approved', skill_dismiss: 'dismissed', skill_forget: 'removed', skill_restore: 'restored' } as Record<string, string>)[e.action] ?? 'changed';
    const many = (d.skills?.filter((x) => x.from === null || x.to === 'live' || x.to === 'held').length ?? 0) > 1 && e.action === 'skill_save';
    return row(verb, many ? 'many' : 'skill', { text: s ? `${s.name}: ${s.description}` : null, topic: null, waiting: c?.to === 'held' });
  }
  if (e.action.startsWith('routine_')) {
    const c = d.routines?.[d.routines.length - 1];
    const r = one<{ name: string; schedule: string; status: string }>('SELECT name, schedule, status FROM routines WHERE id = ?', c?.id);
    const verb = e.action === 'routine_save' ? (r?.status === 'held' ? 'suggested' : 'added')
      : ({ routine_move: 'moved', routine_handoff_done: 'set up', routine_approve: 'approved', routine_dismiss: 'dismissed',
        routine_forget: 'removed', routine_cancel_move: 'kept', routine_keep_only: 'kept only' } as Record<string, string>)[e.action] ?? 'changed';
    return row(verb, 'routine', { text: r ? `${r.name} (${r.schedule})` : null, topic: null });
  }
  if (e.action.startsWith('handoff')) {
    const h = one<{ project: string; text: string }>('SELECT project, text FROM handoffs WHERE id = ?', d.handoff?.id);
    const verb = { handoff: d.handoff?.to === 'held' ? 'suggested a handoff' : 'left a handoff', handoff_done: 'closed a handoff',
      handoff_dismiss: 'dismissed a handoff', handoff_reopen: 'reopened a handoff', handoff_approve: 'approved a handoff' }[e.action] ?? 'handoff';
    return row(verb, 'handoff', { text: clip(h?.text ?? null), topic: h?.project ?? null });
  }
  if (e.action.startsWith('focus_') || e.action.startsWith('portrait_')) {
    const table = e.action.startsWith('focus_') ? 'focus' : 'portrait';
    const list = (table === 'focus' ? d.focus : d.portrait) ?? [];
    const c = list.find((x) => x.from === null) ?? list[list.length - 1];
    const t = one<{ text: string; status: string }>(`SELECT text, status FROM ${table} WHERE id = ?`, c?.id);
    const act = e.action.slice(table.length + 1);
    const verb = act === 'set' ? (c?.to === 'held' ? 'suggested' : 'set') : act === 'clear' ? 'cleared' : act === 'approve' ? 'approved' : 'dismissed';
    return row(verb, table, { text: clip(t?.text ?? null), topic: null, waiting: t?.status === 'held' });
  }
  return row(e.action.replace(/_/g, ' '), 'many');
}

/** Mirrors Brain.undo's own test: what it can put back. */
function undoable(action: string, d: EventDetail): boolean {
  if (action === 'undo' || action.startsWith('agent_')) return false;
  if (d.events) return true;
  return !!(d.changes?.length || d.pin || d.source_id || d.source_ids?.length || d.confirmed || (d.handoff && UNDOABLE_HANDOFF.includes(action))
    || d.skills?.length || d.routines?.length || d.focus?.length || d.portrait?.length || !!d.topic_move);
}
