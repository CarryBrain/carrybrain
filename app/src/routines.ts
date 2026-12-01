// Routines (spec 6.15): what happens when, and which agent does it. CarryBrain keeps the list; it never runs anything.
//
// - An agent's routine (save_skill with routine) is listed at once when clean. It is held for the user's OK when the checks
//   flag it, when it changes a routine someone else listed, or when it names another agent as the runner. Secrets and
//   file markers are refused.
// - "Move to…" (the user): sets handoff_to_agent_id. The new agent sees "Set up this routine…" in get_brief and
//   get_skill's routines list, sets it up in its own scheduler and calls handoff with routine_id. Only then does it become the owner,
//   and the old owner's next brief says "Stop running: … (moved to X)". The old owner keeps running it until the new
//   one is set up, so the routine never stops; the old one is told to stop as soon as the new one runs it.
// - Duplicates: two live routines with the same skill (or name) and the same schedule on different agents show as a
//   note; "Fix" keeps one and tells the other agents to stop.
// Every user action is one event with a snapshot of the fields it changed, so it can be undone.

import type { AgentRow, Brain, EventDetail, RoutineChange } from './brain.js';
import { HttpError } from './errors.js';
import { MAX_ROUTINE_NAME, MAX_ROUTINE_SCHEDULE, detectMarker, detectSecret, handoffHoldReasons, normalize } from './rules.js';
import { oneLine, slugify } from './skillfile.js';
import { TOOLS } from './toolnames.js';

export type RoutineStatus = 'live' | 'held' | 'replaced' | 'forgotten';
export interface RoutineRow {
  id: number; name: string; norm: string; schedule: string; cron: string | null; skill_id: number | null;
  owner_agent_id: number | null; status: RoutineStatus; source_agent_id: number | null; replaces_id: number | null;
  flag_reason: string | null; handoff_to_agent_id: number | null; handoff_at: string | null;
  moved_from_agent_id: number | null; moved_at: string | null;
  stop_agent_id: number | null; stop_note: string | null; stop_told_at: string | null;
  created_at: string; decided_at: string | null; decided_by: string | null;
}

export interface RoutineInput { name?: string; schedule?: string; cron?: string; skill?: string; owner?: string; replaces_id?: number }
export interface RoutineSaveResult {
  status: 'saved' | 'held' | 'refused'; id?: number; reason?: string; merged?: boolean; note?: string;
}

/** The fields a user action may change; an event stores them before and after, for undo. */
const FIELDS = ['status', 'owner_agent_id', 'handoff_to_agent_id', 'handoff_at', 'moved_from_agent_id', 'moved_at',
  'stop_agent_id', 'stop_note', 'stop_told_at', 'decided_at', 'decided_by'] as const;
type Snapshot = Partial<Pick<RoutineRow, (typeof FIELDS)[number]>>;
/** What undo compares: if any of these moved on since, the undo is refused. */
const GUARD = ['status', 'owner_agent_id', 'handoff_to_agent_id'] as const;

/** How long "Stop running" stays in the routines list (get_skill) after the agent was first told. */
const STOP_LIST_DAYS = 7;
const AGENT_HOLD = 'Routine from an agent that needs a look.';

export class RoutineBook {
  constructor(private readonly b: Brain) {}

  private get db() { return this.b.db; }

  get(id: number): RoutineRow | undefined {
    return this.db.prepare('SELECT * FROM routines WHERE id = ?').get(id) as RoutineRow | undefined;
  }

  private must(id: number): RoutineRow {
    const r = this.get(id);
    if (!r) throw new HttpError(404, 'Routine not found');
    return r;
  }

  live(): RoutineRow[] {
    return this.db.prepare(`SELECT * FROM routines WHERE status = 'live' ORDER BY created_at, id`).all() as RoutineRow[];
  }

  private snap(r: RoutineRow): Snapshot {
    return Object.fromEntries(FIELDS.map((f) => [f, r[f]])) as Snapshot;
  }

  /** Applies a patch and records before/after for the event. */
  private patch(r: RoutineRow, p: Snapshot, changes: RoutineChange[], by = 'user'): void {
    const before = this.snap(r);
    const next = { ...p, ...(p.status && p.status !== r.status ? { decided_at: this.b.now(), decided_by: by } : {}) };
    const keys = Object.keys(next) as Array<keyof Snapshot>;
    this.db.prepare(`UPDATE routines SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => next[k] ?? null), r.id);
    changes.push({ id: r.id, before, after: this.snap(this.get(r.id)!) });
  }

  private agents(): Map<number, { id: number; name: string; kind: string; revoked_at: string | null }> {
    return new Map((this.db.prepare('SELECT id, name, kind, revoked_at FROM agents').all() as Array<{ id: number; name: string; kind: string; revoked_at: string | null }>).map((a) => [a.id, a]));
  }

  private agentRef(id: number | null, names = this.agents()) {
    if (id === null) return { agent_id: null, name: 'You', kind: 'user' };
    const a = names.get(id);
    return { agent_id: id, name: a?.name ?? 'An agent', kind: a?.kind ?? 'other' };
  }

  private skillRef(root: number | null) {
    if (root === null) return null;
    type S = { id: number; name: string; slug: string; status: string };
    const s = this.db.prepare(`SELECT id, name, slug, status FROM skills WHERE root_id = ? AND status = 'live' ORDER BY id DESC LIMIT 1`).get(root) as S | undefined
      ?? this.db.prepare(`SELECT id, name, slug, status FROM skills WHERE root_id = ? ORDER BY id DESC LIMIT 1`).get(root) as S | undefined;
    // waiting: no live version yet, and the newest one waits for the owner's OK (the routine says so).
    return s ? { id: s.id, root_id: root, name: s.name, live: s.status === 'live', waiting: s.status === 'held' } : null;
  }

  view(r: RoutineRow, names = this.agents()) {
    return {
      id: r.id, name: r.name, schedule: r.schedule, cron: r.cron, status: r.status,
      skill: this.skillRef(r.skill_id),
      owner: this.agentRef(r.owner_agent_id, names),
      handoff_to: r.handoff_to_agent_id ? { ...this.agentRef(r.handoff_to_agent_id, names), at: r.handoff_at } : null,
      moved_from: r.moved_from_agent_id ? { ...this.agentRef(r.moved_from_agent_id, names), at: r.moved_at } : null,
      stop: r.stop_agent_id ? { ...this.agentRef(r.stop_agent_id, names), note: r.stop_note, told_at: r.stop_told_at } : null,
      source: this.agentRef(r.source_agent_id, names),
      replaces_id: r.replaces_id, flag_reason: r.flag_reason, created_at: r.created_at, decided_at: r.decided_at,
    };
  }

  /** Duplicates are matched on this: the skill (or the name) plus the cron (or the schedule's words). */
  private dupKey(r: Pick<RoutineRow, 'skill_id' | 'norm' | 'cron' | 'schedule'>): string {
    return `${r.skill_id !== null ? `skill:${r.skill_id}` : `name:${r.norm}`}|${r.cron ? `cron:${r.cron.trim().replace(/\s+/g, ' ')}` : `when:${normalize(r.schedule)}`}`;
  }

  /** Groups of live routines that do the same thing at the same time on different agents. */
  duplicates() {
    const groups = new Map<string, RoutineRow[]>();
    for (const r of this.live()) {
      const k = this.dupKey(r);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(r);
    }
    const names = this.agents();
    return [...groups.values()]
      .filter((g) => new Set(g.map((r) => r.owner_agent_id)).size > 1)
      .map((g) => ({
        name: g[0].name, schedule: g[0].schedule, routine_ids: g.map((r) => r.id),
        agents: g.map((r) => ({ routine_id: r.id, ...this.agentRef(r.owner_agent_id, names) })),
      }));
  }

  // ---------------------------------------------------------------- agents (MCP)

  private resolveSkill(name: string | undefined): { root: number | null; note?: string } {
    const n = (name ?? '').trim();
    if (!n) return { root: null };
    const s = this.db.prepare(`SELECT root_id FROM skills WHERE status IN ('live','held') AND (slug = ? OR name = ? COLLATE NOCASE) ORDER BY status = 'live' DESC, id DESC LIMIT 1`)
      .get(slugify(n), n) as { root_id: number } | undefined;
    return s ? { root: s.root_id } : { root: null, note: `No skill named "${n}" yet, so the routine is saved without one. Save the skill with ${TOOLS.saveSkill}, then save the routine again.` };
  }

  private resolveOwner(agent: AgentRow, owner: string | undefined): number {
    const n = (owner ?? '').trim().toLowerCase();
    if (!n || n === 'me' || n === 'you' || n === agent.name.toLowerCase()) return agent.id;
    for (const a of this.agents().values()) {
      if (!a.revoked_at && (a.name.toLowerCase() === n || a.kind === n.replace(/\s+/g, '_'))) return a.id;
    }
    return agent.id;
  }

  /**
   * save_skill with routine. A clean one (the agent's own, nothing flagged) is listed at once, like a clean fact; one
   * that changes a routine someone else listed, names another agent as runner, or trips a check waits for the user.
   * replaces_id may name a live routine or the agent's own held one (to correct it before the user looks). The same
   * routine again (same owner, name and schedule) is "already known".
   */
  save(agent: AgentRow, input: RoutineInput, opts: { skipRateLimit?: boolean } = {}): RoutineSaveResult {
    this.b.requireWrite(agent);
    if (!opts.skipRateLimit && !this.b.rateLimit(agent)) return { status: 'refused', reason: 'Too many writes. Try again shortly.' };
    const name = oneLine(String(input.name ?? '')).trim().replace(/\s+/g, ' ');
    const schedule = oneLine(String(input.schedule ?? '')).trim().replace(/\s+/g, ' ');
    const cron = input.cron ? oneLine(String(input.cron)).trim().replace(/\s+/g, ' ').slice(0, 60) : null;
    if (!name) return { status: 'refused', reason: 'A routine needs a name, e.g. "Weekly client report".' };
    if (!schedule) return { status: 'refused', reason: 'A routine needs a schedule in plain words, e.g. "Every Friday 9:00".' };
    if (name.length > MAX_ROUTINE_NAME || schedule.length > MAX_ROUTINE_SCHEDULE) {
      return { status: 'refused', reason: `Keep it short: a name of at most ${MAX_ROUTINE_NAME} and a schedule of at most ${MAX_ROUTINE_SCHEDULE} characters.` };
    }
    const all = `${name}\n${schedule}\n${cron ?? ''}\n${input.skill ?? ''}`;
    const bad = detectSecret(all) ?? detectMarker(all);
    if (bad) {
      this.b.logEvent(agent.id, 'refused', null, { reason: 'routine' });
      return { status: 'refused', reason: bad };
    }
    let target: RoutineRow | undefined;
    if (input.replaces_id !== undefined && input.replaces_id !== null) {
      target = this.get(Number(input.replaces_id));
      const ownHeld = target?.status === 'held' && target.source_agent_id === agent.id;
      if (!target || (target.status !== 'live' && !ownHeld)) {
        return { status: 'refused', reason: `replaces_id ${input.replaces_id} is not a live routine or one of yours that waits. Call ${TOOLS.getSkill} without a name for current ids.` };
      }
    }
    const owner = this.resolveOwner(agent, input.owner);
    const skill = this.resolveSkill(input.skill);
    const norm = normalize(name);
    const dup = this.db.prepare(`SELECT * FROM routines WHERE status IN ('live','held') AND owner_agent_id IS ? AND norm = ? ORDER BY status = 'live' DESC, id`)
      .all(owner, norm) as RoutineRow[];
    const same = dup.find((d) => normalize(d.schedule) === normalize(schedule) && (d.cron ?? null) === cron && (skill.root === null || d.skill_id === skill.root));
    if (same) {
      return { status: same.status === 'live' ? 'saved' : 'held', id: same.id, merged: true, reason: same.status === 'live' ? 'Already known: the same routine is listed.' : same.flag_reason ?? AGENT_HOLD };
    }
    const reasons = [...handoffHoldReasons(all)];
    // Correcting a held one: what it would change is the live routine that one replaces.
    const prior = target?.status === 'held' ? (target.replaces_id ? this.get(target.replaces_id) : undefined) : target;
    // Yours to change only if you listed it, you still run it and it isn't being moved (the user may have moved it).
    const yours = prior && prior.source_agent_id === agent.id && prior.owner_agent_id === agent.id && prior.handoff_to_agent_id === null;
    if (prior?.status === 'live' && !yours) reasons.push(`Would change "${prior.name}" (${prior.schedule}).`);
    if (owner !== agent.id) reasons.push(`Says ${this.agentRef(owner).name} runs it.`);
    return this.db.transaction((): RoutineSaveResult => {
      const at = this.b.now();
      const changes: NonNullable<EventDetail['routines']> = [];
      // The agent's own held version it corrects steps aside; the corrected one takes its place.
      const replaces = prior?.id ?? null;
      if (target?.status === 'held') this.patch(target, { status: 'replaced' }, changes, `agent:${agent.id}`);
      const live = !reasons.length;
      if (live && replaces) {
        const t = this.get(replaces);
        if (t?.status === 'live') this.patch(t, { status: 'replaced', handoff_to_agent_id: null, handoff_at: null }, changes, `agent:${agent.id}`);
      }
      const flag = live ? null : [AGENT_HOLD, ...reasons].join(' ');
      const id = Number(this.db.prepare(`
        INSERT INTO routines (name, norm, schedule, cron, skill_id, owner_agent_id, status, source_agent_id, replaces_id, flag_reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(name, norm, schedule, cron, skill.root, owner, live ? 'live' : 'held', agent.id, replaces, flag, at).lastInsertRowid);
      changes.push({ id, before: { status: 'forgotten' }, after: { status: live ? 'live' : 'held' } });
      this.b.logEvent(agent.id, 'routine_save', null, { routines: changes });
      const note = skill.note ? { note: skill.note } : {};
      return live ? { status: 'saved', id, ...note } : { status: 'held', id, reason: `Held for the user's OK: ${flag}`, ...note };
    })();
  }

  /**
   * The routines list (get_skill without a name): every live routine with schedule, skill and owner; the ones waiting for this agent to set up
   * (set_up); the ones it must stop running (stop_running); and its own held ones.
   */
  listFor(agent: AgentRow) {
    const names = this.agents();
    const line = (r: RoutineRow) => {
      const v = this.view(r, names);
      return {
        id: r.id, name: r.name, schedule: r.schedule, ...(r.cron ? { cron: r.cron } : {}),
        skill: v.skill?.name ?? null, owner: v.owner.name, yours: r.owner_agent_id === agent.id,
        ...(r.handoff_to_agent_id ? { moving_to: v.handoff_to!.name } : {}),
      };
    };
    const live = this.live();
    const setUp = live.filter((r) => r.handoff_to_agent_id === agent.id).map((r) => ({
      ...line(r), from: this.agentRef(r.owner_agent_id, names).name,
      todo: `Set this up in your own scheduler, then call ${TOOLS.handoff} with routine_id ${r.id}. ${this.agentRef(r.owner_agent_id, names).name} keeps running it until then.`,
    }));
    const since = new Date(this.b.ms() - STOP_LIST_DAYS * 86_400_000).toISOString();
    const stops = this.db.prepare(`SELECT * FROM routines WHERE stop_agent_id = ? AND (stop_told_at IS NULL OR stop_told_at >= ?) ORDER BY id`).all(agent.id, since) as RoutineRow[];
    this.markTold(stops);
    const held = this.db.prepare(`SELECT * FROM routines WHERE status = 'held' AND source_agent_id = ? ORDER BY id`).all(agent.id) as RoutineRow[];
    this.b.logEvent(agent.id, 'list_routines', null, { count: live.length });
    return {
      routines: live.map(line),
      set_up: setUp,
      stop_running: stops.map((r) => ({ id: r.id, name: r.name, schedule: r.schedule, why: r.stop_note ?? 'removed by the user' })),
      held: held.map((r) => ({ id: r.id, name: r.name, schedule: r.schedule, held_reason: r.flag_reason })),
      note: 'CarryBrain only keeps this list. It never runs anything: you run your own routines in your own scheduler.',
    };
  }

  private markTold(rows: RoutineRow[]): void {
    const at = this.b.now();
    for (const r of rows) if (!r.stop_told_at) this.db.prepare('UPDATE routines SET stop_told_at = ? WHERE id = ?').run(at, r.id);
  }

  /** handoff with routine_id: this agent has set the routine up in its own scheduler. It becomes the owner. */
  handoffDone(agent: AgentRow, routineId: number) {
    this.b.requireWrite(agent);
    const r = this.get(Number(routineId));
    if (!r || r.status !== 'live') return { status: 'refused' as const, reason: `Routine ${routineId} is not a live routine.` };
    if (r.handoff_to_agent_id !== agent.id) {
      return { status: 'refused' as const, reason: r.owner_agent_id === agent.id ? 'You already run this routine.' : `This routine is not being moved to you. Call ${TOOLS.getSkill} without a name to see what waits for you.` };
    }
    return this.db.transaction(() => {
      const changes: RoutineChange[] = [];
      const old = r.owner_agent_id;
      const tell = old !== null && old !== agent.id;
      this.patch(r, {
        owner_agent_id: agent.id, handoff_to_agent_id: null, handoff_at: null, moved_from_agent_id: old, moved_at: this.b.now(),
        stop_agent_id: tell ? old : null, stop_note: tell ? `moved to ${agent.name}` : null, stop_told_at: null,
      }, changes, `agent:${agent.id}`);
      this.b.logEvent(agent.id, 'routine_handoff_done', null, { routines: changes });
      return {
        status: 'done' as const, id: r.id, name: r.name, schedule: r.schedule,
        ...(tell ? { note: `${this.agentRef(old).name} is told to stop running it in its next brief.` } : {}),
      };
    })();
  }

  /** The routine lines for the top of an agent's get_brief. "Stop running" lines are shown once, then marked told. */
  briefLines(agent: AgentRow): string[] {
    const names = this.agents();
    const out: string[] = [];
    for (const r of this.db.prepare(`SELECT * FROM routines WHERE status = 'live' AND handoff_to_agent_id = ? ORDER BY id`).all(agent.id) as RoutineRow[]) {
      const skill = this.skillRef(r.skill_id);
      out.push(`Set up this routine: "${r.name}", ${r.schedule}${r.cron ? ` (cron ${r.cron})` : ''}${skill ? `, using the skill "${skill.name}" (${TOOLS.getSkill})` : ''}. ` +
        `It moves to you from ${this.agentRef(r.owner_agent_id, names).name}, which keeps running it until you are set up. ` +
        `Add it to your own scheduler, then call ${TOOLS.handoff} with routine_id ${r.id}.`);
    }
    const stops = this.db.prepare(`SELECT * FROM routines WHERE stop_agent_id = ? AND stop_told_at IS NULL ORDER BY id`).all(agent.id) as RoutineRow[];
    for (const r of stops) out.push(`Stop running: "${r.name}", ${r.schedule} (${r.stop_note ?? 'removed by the user'}). Remove it from your own scheduler.`);
    this.markTold(stops);
    return out;
  }

  // ---------------------------------------------------------------- the user (web UI)

  uiList() {
    const names = this.agents();
    const held = this.db.prepare(`SELECT COUNT(*) FROM routines WHERE status = 'held'`).pluck().get() as number;
    return { routines: this.live().map((r) => this.view(r, names)), duplicates: this.duplicates(), held };
  }

  count(): number {
    return this.db.prepare(`SELECT COUNT(*) FROM routines WHERE status = 'live'`).pluck().get() as number;
  }

  /** "Move to…": one or more live routines to one agent. One event, so one Undo. */
  move(ids: number[], agentId: number) {
    const to = this.agents().get(Number(agentId));
    if (!to || to.revoked_at) throw new HttpError(400, 'Pick a connected agent to move the routine to.');
    const uniq = [...new Set(ids.map(Number))];
    if (!uniq.length) throw new HttpError(400, 'Pick at least one routine.');
    return this.db.transaction(() => {
      const changes: RoutineChange[] = [];
      for (const id of uniq) {
        const r = this.must(id);
        if (r.status !== 'live') throw new HttpError(409, `"${r.name}" is ${r.status}, not live.`);
        if (r.owner_agent_id === to.id) {
          if (r.handoff_to_agent_id !== null) this.patch(r, { handoff_to_agent_id: null, handoff_at: null }, changes);
          continue;
        }
        this.patch(r, { handoff_to_agent_id: to.id, handoff_at: this.b.now() }, changes);
      }
      const eventId = changes.length ? this.b.logEvent(null, 'routine_move', null, { routines: changes, reason: `to agent ${to.id}` }) : null;
      return { ok: true, event_id: eventId, routines: uniq.map((id) => this.view(this.get(id)!)) };
    })();
  }

  /** approve | dismiss (held) · forget (live) · cancel_move · keep_only (the duplicate "Fix": keep this one). */
  action(id: number, action: string) {
    const r = this.must(id);
    return this.db.transaction(() => {
      const changes: RoutineChange[] = [];
      if (action === 'approve') {
        if (r.status !== 'held') throw new HttpError(409, 'Only a held routine can be approved.');
        if (r.replaces_id) {
          const t = this.get(r.replaces_id);
          if (t?.status === 'live') this.patch(t, { status: 'replaced', handoff_to_agent_id: null, handoff_at: null }, changes);
        }
        this.patch(r, { status: 'live' }, changes);
      } else if (action === 'dismiss') {
        if (r.status !== 'held') throw new HttpError(409, 'Only a held routine can be dismissed.');
        this.patch(r, { status: 'forgotten' }, changes);
      } else if (action === 'forget') {
        if (r.status !== 'live') throw new HttpError(409, `This routine is ${r.status}, not live.`);
        this.forget(r, 'removed by the user', changes);
      } else if (action === 'cancel_move') {
        if (r.status !== 'live' || r.handoff_to_agent_id === null) throw new HttpError(409, 'This routine is not being moved.');
        this.patch(r, { handoff_to_agent_id: null, handoff_at: null }, changes);
      } else if (action === 'keep_only') {
        if (r.status !== 'live') throw new HttpError(409, 'Only a live routine can be kept.');
        const group = this.duplicates().find((g) => g.routine_ids.includes(r.id));
        if (!group) throw new HttpError(409, 'This routine has no duplicates any more.');
        const keeper = this.agentRef(r.owner_agent_id).name;
        for (const other of group.routine_ids.filter((x) => x !== r.id)) this.forget(this.get(other)!, `${keeper} runs it now`, changes);
      } else {
        throw new HttpError(400, 'action must be approve, dismiss, forget, cancel_move or keep_only');
      }
      const eventId = this.b.logEvent(null, `routine_${action}`, null, { routines: changes });
      return { ok: true, event_id: eventId, routine: this.view(this.get(r.id)!) };
    })();
  }

  /** Forgotten by the user: the agent that runs it is told to stop in its next brief. */
  private forget(r: RoutineRow, why: string, changes: RoutineChange[]): void {
    const tell = r.owner_agent_id !== null;
    this.patch(r, {
      status: 'forgotten', handoff_to_agent_id: null, handoff_at: null,
      ...(tell ? { stop_agent_id: r.owner_agent_id, stop_note: why, stop_told_at: null } : {}),
    }, changes);
  }

  undo(changes: RoutineChange[], undo: RoutineChange[]): void {
    for (const c of [...changes].reverse()) {
      const r = this.get(c.id);
      if (!r || GUARD.some((k) => k in c.after && (r[k] ?? null) !== (c.after[k] ?? null))) {
        throw new HttpError(409, `Routine ${c.id} has changed since; undo the later change first.`);
      }
      const before = this.snap(r);
      const keys = Object.keys(c.before) as Array<keyof Snapshot>;
      this.db.prepare(`UPDATE routines SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => c.before[k] ?? null), r.id);
      undo.push({ id: r.id, before, after: this.snap(this.get(r.id)!) });
    }
  }

  // ---------------------------------------------------------------- review and export

  reviewItems() {
    const names = this.agents();
    return (this.db.prepare(`SELECT * FROM routines WHERE status = 'held' ORDER BY id`).all() as RoutineRow[]).map((r) => ({
      kind: 'routine', routine: this.view(r, names), update_of: r.replaces_id ? this.view(this.get(r.replaces_id)!, names) : null,
      fact: null, conflict: null, target: null,
    }));
  }

  heldCount(): number {
    return this.db.prepare(`SELECT COUNT(*) FROM routines WHERE status = 'held'`).pluck().get() as number;
  }

  exportMarkdown(): string {
    const rows = this.live();
    if (!rows.length) return '';
    const names = this.agents();
    const cell = (s: string) => s.replace(/\|/g, '\\|');
    return `# Routines\n\nCarryBrain keeps this list; each agent runs its own.\n\n| When | Routine | Skill | Agent |\n|---|---|---|---|\n` +
      rows.map((r) => {
        const v = this.view(r, names);
        return `| ${cell(r.schedule)}${r.cron ? ` (\`${cell(r.cron)}\`)` : ''} | ${cell(r.name)} | ${cell(v.skill?.name ?? '')} | ${cell(v.owner.name)}${v.handoff_to ? ` (moving to ${cell(v.handoff_to.name)})` : ''} |`;
      }).join('\n') + '\n';
  }

  exportJson() {
    return this.db.prepare('SELECT * FROM routines ORDER BY id').all();
  }
}
