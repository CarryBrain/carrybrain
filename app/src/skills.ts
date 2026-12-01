// Skills (spec 6.14): how the user does things, so a new agent works the way the others do.
//
// A skill is a name, a one-line "use when", and Markdown steps. Every version is a row; versions of one skill share
// root_id, and at most one version per root is live. The rules:
//   - From an agent (save_skill): a clean skill goes live at once, and so does the agent's update to its own skill.
//     It is held for the user's OK when the judge (rules, or Jev when configured) flags it, or when it would update a
//     skill the user or another agent wrote. Secrets and file markers are refused. With Jev a skill that means the same
//     as a live one is offered as an update to it. The same name is always an update.
//   - From the user (the web UI): live at once. Secrets and markers are refused.
//   - From `carrybrain import-skills` (POST /agent/skills, an agent token, via 'file_import'): the same rules as any
//     agent's skill (an agent token can't prove the owner ran the command). Stored as source_kind 'agent', never 'user'.
//   - From the owner's Import screen (POST /api/import, a signed-in session, via 'import'): live like a skill the
//     owner writes, but the judge still runs, and a skill it finds risky (instruction-like, exfiltration) is held.
// get_brief ends with the live skill names and one-liners; get_skill returns the steps.

import { createHash } from 'node:crypto'; // Workers: provided by the nodejs_compat flag
import type { AgentRow, Brain, EventDetail, StatusChange } from './brain.js';
import { HttpError } from './errors.js';
import { RulesJudge, type SkillJudgeInput, type SkillVerdict } from './judge.js';
import {
  MAX_SKILL_BODY, MAX_SKILL_DESCRIPTION, MAX_SKILL_NAME, detectMarker, detectSecret, normalize, tokens, type SourceKind,
} from './rules.js';
import { oneLine, slugify } from './skillfile.js';
import { TOOLS } from './toolnames.js';

export type SkillStatus = 'live' | 'held' | 'replaced' | 'forgotten';
export interface SkillRow {
  id: number; root_id: number; name: string; slug: string; description: string; body: string; status: SkillStatus;
  source_agent_id: number | null; source_kind: SourceKind; via: string | null; replaces_id: number | null;
  flag_reason: string | null; created_at: string; went_live_at: string | null; decided_at: string | null; decided_by: string | null;
}

export interface SkillInput { name?: string; description?: string; body?: string; replaces_id?: number }
export interface SkillSaveResult {
  status: 'saved' | 'held' | 'refused';
  id?: number; name?: string; reason?: string; merged?: boolean;
  /** Set when this is an update to an existing skill (same name, replaces_id, or the same task per Jev). */
  update_of?: { id: number; name: string };
}

/** One skill of the Import preview (POST /api/import/preview). */
export interface SkillImportVerdict {
  verdict: 'new' | 'update' | 'duplicate' | 'held' | 'refused';
  name: string; description: string;
  reason?: string; code?: 'instruction' | 'invalid' | 'secret' | 'same_name';
  /** The live skill it updates (same name, or the same task per Jev), or the one it repeats. */
  update_of?: { id: number; name: string; version: number };
}
type Cleaned = { name: string; slug: string; description: string; body: string };
/** An import skill after the checks and the judge (judgeImport), before anything is written. */
export interface JudgedSkill { name: string; description: string; c?: Cleaned; refuse?: { reason: string; code: 'invalid' | 'secret' }; verdict?: SkillVerdict }

export const MAX_SKILLS_PER_CALL = 50;
/** get_brief lists at most this many skills (names and one-liners), so the brief stays small. */
export const BRIEF_SKILLS = 40;
/** A skill's one-liner in the brief is cut to this many characters (get_skill without a name has the full one). */
export const BRIEF_SKILL_DESCRIPTION = 120;

const AGENT_HOLD = 'Skill from an agent that needs a look. Skills are instructions every agent follows.';
const IMPORT_HOLD = 'Imported from a SKILL.md with an agent token, and it needs a look. Skills are instructions every agent follows.';

export class SkillBook {
  constructor(private readonly b: Brain) {}

  private get db() { return this.b.db; }

  // ---------------------------------------------------------------- low level

  get(id: number): SkillRow | undefined {
    return this.db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as SkillRow | undefined;
  }

  private must(id: number): SkillRow {
    const s = this.get(id);
    if (!s) throw new HttpError(404, 'Skill not found');
    return s;
  }

  private liveBySlug(slug: string): SkillRow | undefined {
    return this.db.prepare(`SELECT * FROM skills WHERE status = 'live' AND slug = ? ORDER BY id DESC LIMIT 1`).get(slug) as SkillRow | undefined;
  }

  private liveInRoot(root: number): SkillRow | undefined {
    return this.db.prepare(`SELECT * FROM skills WHERE status = 'live' AND root_id = ? ORDER BY id DESC LIMIT 1`).get(root) as SkillRow | undefined;
  }

  /** Live skills, by name. */
  live(): SkillRow[] {
    return this.db.prepare(`SELECT * FROM skills WHERE status = 'live' ORDER BY name COLLATE NOCASE, id`).all() as SkillRow[];
  }

  setStatus(id: number, to: SkillStatus, by: string, changes: StatusChange[]): void {
    const s = this.get(id)!;
    this.db.prepare('UPDATE skills SET status = ?, decided_at = ?, decided_by = ?, went_live_at = COALESCE(went_live_at, CASE WHEN ? = \'live\' THEN ? END) WHERE id = ?')
      .run(to, this.b.now(), by, to, this.b.now(), id);
    changes.push({ id, from: s.status, to });
  }

  private insert(s: {
    name: string; slug: string; description: string; body: string; status: SkillStatus; agentId: number | null; kind: SourceKind;
    via?: string | null; replaces?: SkillRow | null; flag?: string | null;
  }, changes: StatusChange[]): number {
    const cap = this.b.limits?.skills;
    if (cap !== undefined && !s.replaces) {
      const n = Number(this.db.prepare(`SELECT COUNT(*) FROM skills WHERE status IN ('live','held')`).pluck().get());
      if (n >= cap) throw new HttpError(403, `The brain holds ${cap} skills, the most the beta allows. Forget one to make room.`, {}, 'limit_skills');
    }
    const at = this.b.now();
    const id = Number(this.db.prepare(`
      INSERT INTO skills (root_id, name, slug, description, body, status, source_agent_id, source_kind, via, replaces_id, flag_reason, created_at, went_live_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      s.replaces?.root_id ?? null, s.name, s.slug, s.description, s.body, s.status, s.agentId, s.kind, s.via ?? null,
      s.replaces?.id ?? null, s.flag ?? null, at, s.status === 'live' ? at : null).lastInsertRowid);
    if (!s.replaces) this.db.prepare('UPDATE skills SET root_id = ? WHERE id = ?').run(id, id);
    changes.push({ id, from: null, to: s.status });
    return id;
  }

  /** v1, v2…: versions that went live, in order. A held version shows as the next number. */
  version(s: SkillRow): number {
    const n = this.db.prepare('SELECT COUNT(*) FROM skills WHERE root_id = ? AND went_live_at IS NOT NULL AND id <= ?').pluck().get(s.root_id, s.id) as number;
    return s.went_live_at ? n : n + 1;
  }

  /** Same name, one-liner and steps (after normalising), so saving it again adds nothing. */
  private sameContent(a: Pick<SkillRow, 'name' | 'description' | 'body'>, b: Pick<SkillRow, 'name' | 'description' | 'body'>): boolean {
    return normalize(a.name) === normalize(b.name) && normalize(a.description) === normalize(b.description) && normalize(a.body) === normalize(b.body);
  }

  /** Up to 3 live skills that share words with the name and one-liner (for Jev's "same task" question). */
  private similar(name: string, description: string): SkillJudgeInput['similar'] {
    const mine = new Set(tokens(normalize(`${name} ${description}`)).filter((t) => t.length > 2));
    if (!mine.size) return [];
    return this.live()
      .map((s) => ({ s, n: tokens(normalize(`${s.name} ${s.description}`)).filter((t) => mine.has(t)).length }))
      .filter((x) => x.n > 0).sort((a, b) => b.n - a.n || a.s.id - b.s.id).slice(0, 3)
      .map(({ s }) => ({ id: s.id, name: s.name, description: s.description }));
  }

  /** Cleans and checks a skill's fields. Throws HttpError(400/422) with the reason. */
  clean(input: SkillInput): { name: string; slug: string; description: string; body: string } {
    const name = oneLine(String(input.name ?? '')).trim().replace(/\s+/g, ' ');
    const description = oneLine(String(input.description ?? '')).trim().replace(/\s+/g, ' ').replace(/^use when:\s*/i, '');
    const body = String(input.body ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
    if (!name) throw new HttpError(400, 'A skill needs a name, e.g. "Weekly client report".');
    if (!description) throw new HttpError(400, 'A skill needs a one-line description of when to use it.');
    if (!body) throw new HttpError(400, 'A skill needs its steps (Markdown).');
    if (name.length > MAX_SKILL_NAME) throw new HttpError(400, `The name is at most ${MAX_SKILL_NAME} characters.`);
    if (description.length > MAX_SKILL_DESCRIPTION) throw new HttpError(400, `The description is one line of at most ${MAX_SKILL_DESCRIPTION} characters.`);
    if (body.length > MAX_SKILL_BODY) throw new HttpError(400, `The steps are at most ${MAX_SKILL_BODY} characters.`);
    for (const part of [name, description, body]) {
      const bad = detectSecret(part) ?? detectMarker(part);
      if (bad) throw new HttpError(422, bad);
    }
    return { name, slug: slugify(name), description, body };
  }

  // ---------------------------------------------------------------- views

  private names(): Map<number, { name: string; kind: string }> {
    return new Map((this.db.prepare('SELECT id, name, kind FROM agents').all() as Array<{ id: number; name: string; kind: string }>).map((a) => [a.id, a]));
  }

  view(s: SkillRow, names = this.names()) {
    const a = s.source_agent_id === null ? null : names.get(s.source_agent_id);
    return {
      id: s.id, root_id: s.root_id, name: s.name, slug: s.slug, description: s.description, body: s.body, status: s.status,
      version: this.version(s),
      source: {
        agent_id: s.source_agent_id, agent_name: s.source_agent_id === null ? 'You' : a?.name ?? 'An agent',
        agent_kind: s.source_agent_id === null ? 'user' : a?.kind ?? null, source_kind: s.source_kind, via: s.via,
      },
      replaces_id: s.replaces_id, flag_reason: s.flag_reason,
      created_at: s.created_at, updated_at: s.went_live_at ?? s.created_at, decided_at: s.decided_at, decided_by: s.decided_by,
    };
  }

  // ---------------------------------------------------------------- agents (MCP)

  /** get_skill without a name: live skills (names and one-liners), plus this agent's own held ones marked "held". */
  listFor(agent: AgentRow, query?: string) {
    const q = new Set(tokens(normalize(query ?? '')).filter((t) => t.length > 1));
    const rows = this.db.prepare(`SELECT * FROM skills WHERE status = 'live' OR (status = 'held' AND source_agent_id = ?) ORDER BY name COLLATE NOCASE, id`)
      .all(agent.id) as SkillRow[];
    const names = this.names();
    const hit = (s: SkillRow) => !q.size || tokens(normalize(`${s.name} ${s.description} ${s.body}`)).some((t) => q.has(t));
    const out = rows.filter(hit).map((s) => ({
      name: s.name, description: s.description, status: s.status, version: this.version(s),
      written_by: s.source_agent_id === null ? 'you' : names.get(s.source_agent_id)?.name ?? 'an agent',
      ...(s.status === 'held' ? { held_reason: s.flag_reason } : {}),
    }));
    this.b.logEvent(agent.id, 'list_skills', null, { count: out.length });
    return out;
  }

  /** get_skill: the full steps of one live skill, by name (or its slug). An agent also sees its own held version. */
  getFor(agent: AgentRow, name: string) {
    const slug = slugify(String(name ?? ''));
    const s = this.liveBySlug(slug)
      ?? this.db.prepare(`SELECT * FROM skills WHERE status = 'live' AND name = ? COLLATE NOCASE LIMIT 1`).get(String(name ?? '').trim()) as SkillRow | undefined
      ?? this.db.prepare(`SELECT * FROM skills WHERE status = 'held' AND source_agent_id = ? AND slug = ? ORDER BY id DESC LIMIT 1`).get(agent.id, slug) as SkillRow | undefined;
    if (!s) {
      const known = this.live().map((x) => x.name);
      throw new HttpError(404, `No skill named "${name}".${known.length ? ` Skills: ${known.join(', ')}.` : ' There are no skills yet.'}`);
    }
    const v = this.view(s);
    this.b.logEvent(agent.id, 'read_skill', null, { skill: s.id });
    return {
      name: v.name, description: v.description, version: v.version, status: v.status,
      written_by: v.source.agent_name, updated_at: v.updated_at, steps: v.body,
      ...(s.status === 'held' ? { note: 'Held: this version waits for the user\'s OK. Other agents do not see it yet.' } : {}),
    };
  }

  /** save_skill. One skill, or a batch (items) counted as one write. */
  async save(agent: AgentRow, input: SkillInput, opts: { via?: 'file_import'; skipRateLimit?: boolean } = {}): Promise<SkillSaveResult> {
    this.b.requireWrite(agent);
    if (!opts.skipRateLimit && !this.b.rateLimit(agent)) return { status: 'refused', reason: 'Too many writes. Try again shortly.' };
    let c: ReturnType<SkillBook['clean']>;
    try { c = this.clean(input); } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      if (e.status === 422) this.b.logEvent(agent.id, 'refused', null, { reason: 'skill', ...(opts.via ? { via: opts.via } : {}) });
      return { status: 'refused', name: String(input.name ?? '').slice(0, MAX_SKILL_NAME) || undefined, reason: e.message };
    }

    let target: SkillRow | undefined;
    if (input.replaces_id !== undefined && input.replaces_id !== null) {
      const t = this.get(Number(input.replaces_id));
      if (!t || t.status !== 'live') return { status: 'refused', name: c.name, reason: `replaces_id ${input.replaces_id} is not a live skill. Call ${TOOLS.getSkill} without a name and pass a current one, or leave it out.` };
      target = t;
    }
    target ??= this.liveBySlug(c.slug);
    if (target && this.sameContent(c, target)) {
      return { status: 'saved', id: target.id, name: target.name, merged: true, reason: 'Already known: the same skill is live.' };
    }
    const pending = this.db.prepare(`SELECT * FROM skills WHERE status = 'held' AND source_agent_id = ? AND slug = ? ORDER BY id DESC`).all(agent.id, c.slug) as SkillRow[];
    const same = pending.find((p) => this.sameContent(c, p));
    if (same) return { status: 'held', id: same.id, name: same.name, merged: true, reason: same.flag_reason ?? AGENT_HOLD };

    const judge = this.b.judge.judgeSkill ? this.b.judge : new RulesJudge();
    const verdict: SkillVerdict = await judge.judgeSkill!({ ...c, similar: target ? [] : this.similar(c.name, c.description) });

    return this.db.transaction((): SkillSaveResult => {
      // Re-check what may have changed while the judge was thinking.
      if (target && this.get(target.id)?.status !== 'live') target = this.liveInRoot(target.root_id) ?? this.liveBySlug(c.slug);
      if (!target && verdict.sameAs !== undefined && this.get(verdict.sameAs)?.status === 'live') target = this.get(verdict.sameAs);
      const reasons: string[] = [];
      // An agent updates its own skill freely; changing a skill you or another agent wrote waits for you.
      // A different live skill with the same name (replaces_id named another one) is replaced too, so it counts as well.
      const bySlug = this.liveBySlug(c.slug);
      for (const other of [target, bySlug?.id === target?.id ? undefined : bySlug]) {
        if (!other || other.source_agent_id === agent.id) continue;
        const by = other.source_agent_id === null ? 'you' : this.names().get(other.source_agent_id)?.name ?? 'another agent';
        reasons.push(`Would update "${other.name}" (v${this.version(other)}), which ${by} wrote.`);
      }
      reasons.push(...verdict.holdReasons);
      // Only a full check may put a skill live: when the configured judge (Jev) failed and the rules stood in, it waits.
      if (verdict.fallback && !reasons.length) reasons.push('The skill check could not run fully, so this one waits.');

      const changes: StatusChange[] = [];
      // An older pending version of the same skill from this agent is superseded, so only the newest counts.
      for (const p of pending) this.setStatus(p.id, 'replaced', `agent:${agent.id}`, changes);
      const detail = (): EventDetail => ({ skills: changes, judge: verdict.judge, ...(verdict.fallback ? { fallback: verdict.fallback } : {}), ...(opts.via ? { via: opts.via } : {}) });

      if (!reasons.length) {
        // Clean (the rules and the configured judge, Jev on hosted, found nothing): live at once, like a clean fact.
        // Undo on the Brain page takes it back.
        for (const other of [target, this.liveBySlug(c.slug)]) {
          if (other && this.get(other.id)?.status === 'live') this.setStatus(other.id, 'replaced', `agent:${agent.id}`, changes);
        }
        const id = this.insert({ ...c, status: 'live', agentId: agent.id, kind: 'agent', via: opts.via ?? null, replaces: target ?? null }, changes);
        this.b.logEvent(agent.id, 'skill_save', null, detail());
        return { status: 'saved', id, name: c.name, ...(target ? { update_of: { id: target.id, name: target.name } } : {}) };
      }

      const flag = [opts.via === 'file_import' ? IMPORT_HOLD : AGENT_HOLD, ...reasons].join(' ');
      const id = this.insert({ ...c, status: 'held', agentId: agent.id, kind: 'agent', via: opts.via ?? null, replaces: target ?? null, flag }, changes);
      this.b.logEvent(agent.id, 'skill_save', null, detail());
      return {
        status: 'held', id, name: c.name, reason: `Held for the user's OK: ${flag}`,
        ...(target ? { update_of: { id: target.id, name: target.name } } : {}),
      };
    })();
  }

  async saveMany(agent: AgentRow, items: SkillInput[], opts: { via?: 'file_import' } = {}): Promise<SkillSaveResult[]> {
    this.b.requireWrite(agent);
    if (items.length > MAX_SKILLS_PER_CALL) throw new HttpError(400, `At most ${MAX_SKILLS_PER_CALL} skills per call.`);
    if (!this.b.rateLimit(agent)) return items.map(() => ({ status: 'refused' as const, reason: 'Too many writes. Try again shortly.' }));
    const out: SkillSaveResult[] = [];
    for (const i of items) out.push(await this.save(agent, i, { ...opts, skipRateLimit: true }));
    return out;
  }

  // ---------------------------------------------------------------- import from the owner's web UI (spec 6.10)

  /** Checks and judges every skill of an import. Reads only; the judge may call the network (Jev). */
  async judgeImport(items: SkillInput[]): Promise<JudgedSkill[]> {
    const judge = this.b.judge.judgeSkill ? this.b.judge : new RulesJudge();
    const out: JudgedSkill[] = [];
    for (const i of items) {
      const name = String(i.name ?? '').slice(0, MAX_SKILL_NAME);
      const description = String(i.description ?? '').slice(0, MAX_SKILL_DESCRIPTION);
      let c: Cleaned;
      try { c = this.clean(i); } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        out.push({ name, description, refuse: { reason: e.message, code: e.status === 422 ? 'secret' : 'invalid' } });
        continue;
      }
      const target = this.liveBySlug(c.slug);
      const verdict = target && this.sameContent(c, target) ? undefined
        : await judge.judgeSkill!({ ...c, similar: target ? [] : this.similar(c.name, c.description) });
      out.push({ name: c.name, description: c.description, c, verdict });
    }
    return out;
  }

  /**
   * What a judged import skill does, reading only. Same name (or, with Jev, the same task) as a live skill: a new
   * version of it; the same content: already known; the judge's hold reasons: held; else live. A second skill with
   * the same name in one import is refused.
   */
  private planImport(j: JudgedSkill, seen: Set<string>):
    | { kind: 'refuse'; reason: string; code: SkillImportVerdict['code'] }
    | { kind: 'known'; target: SkillRow }
    | { kind: 'insert'; c: Cleaned; target?: SkillRow; reasons: string[] } {
    if (j.refuse) return { kind: 'refuse', reason: j.refuse.reason, code: j.refuse.code };
    const c = j.c!;
    if (seen.has(c.slug)) return { kind: 'refuse', reason: `Another skill in this import is also named "${c.name}".`, code: 'same_name' };
    seen.add(c.slug);
    let target = this.liveBySlug(c.slug);
    if (target && this.sameContent(c, target)) return { kind: 'known', target };
    if (!target && j.verdict?.sameAs !== undefined && this.get(j.verdict.sameAs)?.status === 'live') target = this.get(j.verdict.sameAs);
    return { kind: 'insert', c, target, reasons: j.verdict?.holdReasons ?? [] };
  }

  async importPreview(items: SkillInput[]): Promise<SkillImportVerdict[]> {
    const judged = await this.judgeImport(items);
    const seen = new Set<string>();
    return judged.map((j): SkillImportVerdict => {
      const base = { name: j.name, description: j.description };
      const p = this.planImport(j, seen);
      if (p.kind === 'refuse') return { ...base, verdict: 'refused', reason: p.reason, code: p.code };
      const of = (t: SkillRow) => ({ id: t.id, name: t.name, version: this.version(t) });
      if (p.kind === 'known') return { ...base, verdict: 'duplicate', update_of: of(p.target), reason: 'Already known: the same skill is live.' };
      if (p.reasons.length) return { ...base, verdict: 'held', reason: p.reasons.join(' '), code: 'instruction', ...(p.target ? { update_of: of(p.target) } : {}) };
      return { ...base, verdict: p.target ? 'update' : 'new', ...(p.target ? { update_of: of(p.target) } : {}) };
    });
  }

  /** Writes judged import skills inside the caller's transaction, adding status changes to changes (one event). */
  importApply(judged: JudgedSkill[], changes: StatusChange[]): SkillSaveResult[] {
    const seen = new Set<string>();
    return judged.map((j): SkillSaveResult => {
      const p = this.planImport(j, seen);
      if (p.kind === 'refuse') return { status: 'refused', name: j.name || undefined, reason: p.reason };
      if (p.kind === 'known') return { status: 'saved', id: p.target.id, name: p.target.name, merged: true, reason: 'Already known: the same skill is live.' };
      const held = p.reasons.length > 0;
      const flag = held ? ['Imported by you, but it reads risky.', ...p.reasons].join(' ') : null;
      const id = this.insert({ ...p.c, status: held ? 'held' : 'live', agentId: null, kind: 'user', via: 'import', replaces: p.target ?? null, flag }, changes);
      if (!held && p.target) this.setStatus(p.target.id, 'replaced', 'user', changes);
      return {
        status: held ? 'held' : 'saved', id, name: p.c.name,
        ...(held ? { reason: `Held for your OK: ${flag}` } : {}),
        ...(p.target ? { update_of: { id: p.target.id, name: p.target.name } } : {}),
      };
    });
  }

  // ---------------------------------------------------------------- the brief (progressive loading)

  /**
   * The end of get_brief: live skill names and one-liners only (each cut to BRIEF_SKILL_DESCRIPTION), within
   * maxChars (part of the brief's budget). Steps come from get_skill. Reads at most BRIEF_SKILLS + 1 rows.
   */
  briefSection(maxChars = Infinity): string {
    const rows = this.db.prepare(`SELECT name, description FROM skills INDEXED BY skills_live_name WHERE status = 'live'
      ORDER BY name COLLATE NOCASE, id LIMIT ${BRIEF_SKILLS + 1}`).all() as Array<Pick<SkillRow, 'name' | 'description'>>;
    if (!rows.length) return '';
    const head = `## Skills\nHow the user does things. When a task matches one, call ${TOOLS.getSkill} with its name for the steps.`;
    const tail = `\n(More skills: call ${TOOLS.getSkill} without a name.)`;
    const lines: string[] = [];
    let used = head.length + tail.length;
    for (const s of rows.slice(0, BRIEF_SKILLS)) {
      const d = s.description.length > BRIEF_SKILL_DESCRIPTION ? `${s.description.slice(0, BRIEF_SKILL_DESCRIPTION - 1).trimEnd()}…` : s.description;
      const line = `- ${s.name}: ${d}`;
      if (used + line.length + 1 > maxChars && lines.length) break;
      lines.push(line);
      used += line.length + 1;
    }
    return `${head}\n${lines.join('\n')}${rows.length > lines.length ? tail : ''}`;
  }

  /** A skill's content hash: what file sync compares, so unchanged steps aren't sent again. */
  static hash(s: Pick<SkillRow, 'name' | 'description' | 'body'>): string {
    return createHash('sha256').update(JSON.stringify([s.name, s.description, s.body])).digest('base64url').slice(0, 22);
  }

  /**
   * File sync (/agent/brief): live skills with their steps, one per slug, in name order, each with its hash. A skill
   * whose hash is in `have` (the client sent it, so it has those steps) comes without body.
   */
  forSync(have: ReadonlySet<string> = new Set()) {
    const seen = new Set<string>();
    return this.live().filter((s) => (seen.has(s.slug) ? false : (seen.add(s.slug), true))).map((s) => {
      const hash = SkillBook.hash(s);
      return {
        id: s.id, name: s.name, slug: s.slug, description: s.description, ...(have.has(hash) ? {} : { body: s.body }),
        version: this.version(s), updated_at: s.went_live_at ?? s.created_at, hash,
      };
    });
  }

  // ---------------------------------------------------------------- the user (web UI)

  /** GET /api/skills: the list, without the steps (GET /api/skills/:id has them). */
  uiList() {
    const names = this.names();
    const held = this.db.prepare(`SELECT COUNT(*) FROM skills WHERE status = 'held'`).pluck().get() as number;
    const rows = this.db.prepare(`SELECT id, root_id, name, slug, description, '' AS body, status, source_agent_id, source_kind, via, replaces_id,
      flag_reason, created_at, went_live_at, decided_at, decided_by FROM skills INDEXED BY skills_live_name WHERE status = 'live' ORDER BY name COLLATE NOCASE, id`).all() as SkillRow[];
    return { skills: rows.map((s) => { const { body: _b, ...v } = this.view(s, names); return v; }), held };
  }

  count(): number {
    return this.db.prepare(`SELECT COUNT(*) FROM skills WHERE status = 'live'`).pluck().get() as number;
  }

  /** One skill with its versions (newest first; only versions that went live, plus a held one waiting). */
  detail(id: number) {
    const s = this.must(id);
    const names = this.names();
    const versions = (this.db.prepare(`SELECT * FROM skills WHERE root_id = ? AND (went_live_at IS NOT NULL OR status = 'held') ORDER BY id DESC`).all(s.root_id) as SkillRow[])
      .map((v) => this.view(v, names));
    const live = this.liveInRoot(s.root_id);
    return { skill: this.view(s, names), versions, live_id: live?.id ?? null };
  }

  private slugTaken(slug: string, root: number | null): SkillRow | undefined {
    const other = this.liveBySlug(slug);
    return other && other.root_id !== root ? other : undefined;
  }

  create(input: SkillInput) {
    const c = this.clean(input);
    const taken = this.slugTaken(c.slug, null);
    if (taken) throw new HttpError(409, `A skill named "${taken.name}" already exists. Open it and edit it instead.`);
    return this.db.transaction(() => {
      const changes: StatusChange[] = [];
      const id = this.insert({ ...c, status: 'live', agentId: null, kind: 'user' }, changes);
      const eventId = this.b.logEvent(null, 'skill_add', null, { skills: changes });
      return { skill: this.view(this.get(id)!), event_id: eventId };
    })();
  }

  /** Edit: a new live version that replaces the current one. */
  edit(id: number, patch: SkillInput) {
    const s = this.must(id);
    if (s.status !== 'live') throw new HttpError(409, 'Only the live version can be edited. Restore it first.');
    const c = this.clean({ name: patch.name ?? s.name, description: patch.description ?? s.description, body: patch.body ?? s.body });
    if (this.sameContent(c, s) && c.name === s.name) return { skill: this.view(s), event_id: null };
    const taken = this.slugTaken(c.slug, s.root_id);
    if (taken) throw new HttpError(409, `A skill named "${taken.name}" already exists.`);
    return this.db.transaction(() => {
      const changes: StatusChange[] = [];
      const newId = this.insert({ ...c, status: 'live', agentId: null, kind: 'user', replaces: s }, changes);
      this.setStatus(s.id, 'replaced', 'user', changes);
      const eventId = this.b.logEvent(null, 'skill_edit', null, { skills: changes });
      return { skill: this.view(this.get(newId)!), event_id: eventId };
    })();
  }

  /** approve | dismiss (held) · forget (live) · restore (an older or forgotten version). All undoable. */
  action(id: number, action: string) {
    const s = this.must(id);
    return this.db.transaction(() => {
      const changes: StatusChange[] = [];
      if (action === 'approve') {
        if (s.status !== 'held') throw new HttpError(409, 'Only a held skill can be approved.');
        // The skill's current live version steps aside, and so does a live skill with the same name.
        for (const other of [this.liveInRoot(s.root_id), this.liveBySlug(s.slug)]) {
          if (other && other.status === 'live' && this.get(other.id)!.status === 'live') this.setStatus(other.id, 'replaced', 'user', changes);
        }
        this.setStatus(s.id, 'live', 'user', changes);
      } else if (action === 'dismiss') {
        if (s.status !== 'held') throw new HttpError(409, 'Only a held skill can be dismissed.');
        this.setStatus(s.id, 'forgotten', 'user', changes);
      } else if (action === 'forget') {
        if (s.status !== 'live') throw new HttpError(409, `This skill is ${s.status}, not live.`);
        this.setStatus(s.id, 'forgotten', 'user', changes);
      } else if (action === 'restore') {
        if ((s.status !== 'replaced' && s.status !== 'forgotten') || !s.went_live_at) throw new HttpError(409, 'Only an earlier or forgotten version can be restored.');
        const taken = this.slugTaken(s.slug, s.root_id);
        if (taken) throw new HttpError(409, `A skill named "${taken.name}" is live. Rename or forget it first.`);
        const cur = this.liveInRoot(s.root_id);
        if (cur) this.setStatus(cur.id, 'replaced', 'user', changes);
        this.setStatus(s.id, 'live', 'user', changes);
      } else {
        throw new HttpError(400, 'action must be approve, dismiss, forget or restore');
      }
      const eventId = this.b.logEvent(null, `skill_${action}`, null, { skills: changes });
      return { ok: true, event_id: eventId, skill: this.view(this.get(s.id)!) };
    })();
  }

  /** Undo of a skills event: every status change in reverse, if nothing changed since. */
  undo(changes: StatusChange[], undo: StatusChange[]): void {
    for (const c of [...changes].reverse()) {
      const s = this.get(c.id);
      if (!s || s.status !== c.to) throw new HttpError(409, `Skill ${c.id} has changed since; undo the later change first.`);
      this.setStatus(c.id, c.from ?? 'forgotten', 'user', undo);
    }
  }

  // ---------------------------------------------------------------- review and export

  reviewItems() {
    const names = this.names();
    return (this.db.prepare(`SELECT * FROM skills WHERE status = 'held' ORDER BY id`).all() as SkillRow[]).map((s) => {
      const cur = this.liveInRoot(s.root_id);
      return { kind: 'skill', skill: this.view(s, names), update_of: cur ? this.view(cur, names) : null, fact: null, conflict: null, target: null };
    });
  }

  heldCount(): number {
    return this.db.prepare(`SELECT COUNT(*) FROM skills WHERE status = 'held'`).pluck().get() as number;
  }

  exportMarkdown(): string {
    const rows = this.live();
    if (!rows.length) return '';
    const names = this.names();
    return `# Skills\n\n${rows.length} live skills.\n\n` + rows.map((s) => {
      const v = this.view(s, names);
      return `## ${s.name}\n\nUse when: ${s.description}\n\n_${v.source.agent_name}, v${v.version}, ${v.updated_at.slice(0, 10)}_\n\n${s.body}`;
    }).join('\n\n') + '\n';
  }

  exportJson() {
    return this.db.prepare('SELECT * FROM skills ORDER BY id').all();
  }
}
