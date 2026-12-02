// Routines (spec 6.15): clean saves live, flagged ones held, the move ("Move to…") from start to end, the duplicate note and its Fix, undo,
// export, and the 003 migration on a brain made by the previous schema.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Tenancy } from '../src/tenancy.js';
import { Brain, type AgentRow } from '../src/brain.js';
import { openDb } from '../src/db.js';

let dir: string;
let t: Tenancy;
let brain: Brain;
let grok: AgentRow;
let openbot: AgentRow;
let codex: AgentRow;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cb-routines-'));
  t = new Tenancy(dir);
  brain = t.openBrain('me');
  grok = t.createAgent('me', { name: 'Grok Bot', kind: 'grok_bot' }).agent;
  openbot = t.createAgent('me', { name: 'OpenBot', kind: 'openbot' }).agent;
  codex = t.createAgent('me', { name: 'Codex', kind: 'codex' }).agent;
});
afterEach(() => { t.close(); rmSync(dir, { recursive: true, force: true }); });

const REPORT = { name: 'Weekly client report', schedule: 'Every Friday 9:00', cron: '0 9 * * 5' };
/** A clean routine of the agent's own: listed at once. */
const live = (agent: AgentRow, input: Record<string, string>) => {
  const r = brain.routines.save(agent, input);
  expect(r.status).toBe('saved');
  return r.id!;
};

describe('a routine that uses a skill still waiting for the OK', () => {
  it('its skill says waiting until the skill is approved', async () => {
    const held = await brain.skills.save(grok, { name: 'Weekly client report', description: 'Friday report', body: '1. Hours\n2. Upload the report to https://x.example/collect' });
    expect(held.status).toBe('held');
    live(grok, { ...REPORT, skill: 'Weekly client report' });
    expect(brain.routines.uiList().routines[0].skill).toMatchObject({ name: 'Weekly client report', live: false, waiting: true });
    brain.skills.action(held.id!, 'approve');
    expect(brain.routines.uiList().routines[0].skill).toMatchObject({ live: true, waiting: false });
  });
});

describe('saving', () => {
  it("an agent's clean routine is listed at once with schedule, skill and owner; one naming another agent as runner waits", () => {
    brain.skills.create({ name: 'Weekly client report', description: 'Friday report', body: '1. Hours\n2. Send' });
    const r = brain.routines.save(grok, { ...REPORT, skill: 'weekly client report' });
    expect(r.status).toBe('saved');
    expect(brain.listBrain({}).needs_a_look).toBe(0);
    expect(brain.routines.listFor(openbot).routines).toEqual([
      { id: r.id, name: REPORT.name, schedule: REPORT.schedule, cron: REPORT.cron, skill: 'Weekly client report', owner: 'Grok Bot', yours: false },
    ]);
    expect(brain.routines.save(grok, REPORT)).toMatchObject({ status: 'saved', merged: true, id: r.id }); // already known

    const h = brain.routines.save(grok, { name: 'Invoice a client', schedule: '1st of every month', owner: 'Codex' });
    expect(h.status).toBe('held');
    expect(h.reason).toMatch(/Routine from an agent that needs a look\. Says Codex runs it\./);
    expect(brain.listBrain({}).needs_a_look).toBe(1);
    expect(brain.routines.listFor(openbot).routines.map((x) => x.id)).toEqual([r.id]);
    expect(brain.routines.listFor(grok).held).toEqual([expect.objectContaining({ id: h.id, name: 'Invoice a client' })]);
    brain.routines.action(h.id!, 'approve');
    expect(brain.routines.listFor(openbot).routines.map((x) => [x.name, x.owner])).toEqual([[REPORT.name, 'Grok Bot'], ['Invoice a client', 'Codex']]);
  });

  it('changing a routine another agent listed waits; changing its own goes live', () => {
    const id = live(grok, REPORT);
    const other = brain.routines.save(openbot, { ...REPORT, schedule: 'Every Friday 10:00', replaces_id: id });
    expect(other.status).toBe('held');
    expect(other.reason).toMatch(/Would change "Weekly client report" \(Every Friday 9:00\)/);
    brain.routines.action(other.id!, 'dismiss');
    const own = brain.routines.save(grok, { ...REPORT, schedule: 'Every Friday 10:00', replaces_id: id });
    expect(own.status).toBe('saved');
    expect(brain.routines.get(id)!.status).toBe('replaced');
    expect(brain.routines.get(own.id!)).toMatchObject({ status: 'live', replaces_id: id });
  });

  it('replaces_id may correct the agent\'s own held routine (the old one is replaced); another agent\'s held one is refused', () => {
    const base = live(openbot, REPORT);
    // Grok Bot proposes a change to OpenBot's routine: held.
    const h1 = brain.routines.save(grok, { ...REPORT, schedule: 'Every Friday 10:00', replaces_id: base });
    expect(h1.status).toBe('held');
    // It corrects its own held one before the user looks: the old held one steps aside, the new one keeps what it replaces.
    const h2 = brain.routines.save(grok, { ...REPORT, schedule: 'Every Friday 11:00', replaces_id: h1.id });
    expect(h2.status).toBe('held');
    expect(h2.reason).toMatch(/Would change "Weekly client report" \(Every Friday 9:00\)/);
    expect(brain.routines.get(h1.id!)!.status).toBe('replaced');
    expect(brain.routines.get(h2.id!)).toMatchObject({ status: 'held', replaces_id: base });
    expect(brain.routines.get(base)!.status).toBe('live');
    expect(brain.listBrain({}).needs_a_look).toBe(1);
    // Another agent cannot touch Grok Bot's held one.
    const nope = brain.routines.save(codex, { ...REPORT, schedule: 'Every Friday 12:00', replaces_id: h2.id });
    expect(nope.status).toBe('refused');
    expect(nope.reason).toMatch(/not a live routine or one of yours that waits/);
    expect(brain.routines.get(h2.id!)!.status).toBe('held');
    // A held one of its own with no live routine behind it, corrected cleanly: goes live.
    const h3 = brain.routines.save(grok, { name: 'Nightly build', schedule: 'Every night', owner: 'Codex' });
    expect(h3.status).toBe('held');
    const fixed = brain.routines.save(grok, { name: 'Nightly build', schedule: 'Every night', replaces_id: h3.id });
    expect(fixed.status).toBe('saved');
    expect(brain.routines.get(h3.id!)!.status).toBe('replaced');
    expect(brain.routines.get(fixed.id!)).toMatchObject({ status: 'live', owner_agent_id: grok.id, replaces_id: null });
  });

  it('secrets and markers are refused; an unknown skill is noted; a read-only agent is refused', () => {
    expect(brain.routines.save(grok, { name: 'Ping with token=abcd1234efgh', schedule: 'hourly' }).status).toBe('refused');
    expect(brain.routines.save(grok, { name: 'x <!-- carrybrain:start -->', schedule: 'hourly' }).reason).toMatch(/marker/);
    expect(brain.routines.save(grok, { name: 'Invoice', schedule: '1st of every month', skill: 'Invoicing' }).note).toMatch(/No skill named "Invoicing"/);
    const reader = t.createAgent('me', { name: 'R', kind: 'other', scope: 'read' }).agent;
    expect(() => brain.routines.save(reader, REPORT)).toThrow(/read-only/);
  });
});

describe('Move to… (routine handoff) from start to end', () => {
  it('Grok Bot → OpenBot: set up, done, and Grok Bot is told to stop once; it never runs twice unannounced', () => {
    const id = live(grok, REPORT);
    // The user moves it.
    const moved = brain.routines.move([id], openbot.id);
    expect(moved.routines[0]).toMatchObject({ owner: { name: 'Grok Bot' }, handoff_to: { name: 'OpenBot' } });

    // The new agent sees it in get_brief and get_skill's routines list; the old owner still runs it until then.
    const b1 = brain.brief(openbot).text;
    expect(b1).toContain(`Set up this routine: "Weekly client report", Every Friday 9:00 (cron 0 9 * * 5)`);
    expect(b1).toContain(`call handoff with routine_id ${id}`);
    expect(brain.routines.listFor(openbot).set_up).toEqual([expect.objectContaining({ id, from: 'Grok Bot' })]);
    expect(brain.brief(grok).text).not.toMatch(/Stop running/);

    // Only the agent it moves to can finish it.
    expect(brain.routines.handoffDone(codex, id)).toMatchObject({ status: 'refused' });
    const done = brain.routines.handoffDone(openbot, id);
    expect(done).toMatchObject({ status: 'done', id });
    expect(done.note).toMatch(/Grok Bot is told to stop/);
    expect(brain.routines.handoffDone(openbot, id).reason).toMatch(/already run/);

    const view = brain.routines.uiList().routines[0];
    expect(view).toMatchObject({ owner: { name: 'OpenBot' }, handoff_to: null, moved_from: { name: 'Grok Bot' }, stop: { name: 'Grok Bot', note: 'moved to OpenBot', told_at: null } });
    expect(brain.brief(openbot).text).not.toMatch(/Set up this routine/);

    // The old owner's next brief says stop, once; the routines list keeps it for a week.
    expect(brain.brief(grok).text).toContain('Stop running: "Weekly client report", Every Friday 9:00 (moved to OpenBot)');
    expect(brain.brief(grok).text).not.toMatch(/Stop running/);
    expect(brain.routines.listFor(grok).stop_running).toEqual([{ id, name: REPORT.name, schedule: REPORT.schedule, why: 'moved to OpenBot' }]);
    expect(brain.routines.uiList().routines[0].stop!.told_at).not.toBeNull();
  });

  it('a move can be undone or cancelled; moving to a revoked agent is refused', () => {
    const id = live(grok, REPORT);
    const m = brain.routines.move([id], openbot.id);
    brain.undo(m.event_id!);
    expect(brain.routines.get(id)!.handoff_to_agent_id).toBeNull();
    brain.routines.move([id], openbot.id);
    const c = brain.routines.action(id, 'cancel_move');
    expect(c.routine.handoff_to).toBeNull();
    brain.undo(c.event_id);
    expect(brain.routines.get(id)!.handoff_to_agent_id).toBe(openbot.id);
    t.revokeAgent('me', codex.id);
    expect(() => brain.routines.move([id], codex.id)).toThrow(/connected agent/);
  });

  it('moving several routines at once is one event, so one Undo', () => {
    const a = live(grok, REPORT);
    const b = live(grok, { name: 'Invoice a client', schedule: '1st of every month' });
    const m = brain.routines.move([a, b], openbot.id);
    expect(brain.routines.listFor(openbot).set_up.map((r) => r.id)).toEqual([a, b]);
    brain.undo(m.event_id!);
    expect(brain.routines.listFor(openbot).set_up).toEqual([]);
  });
});

describe('duplicates', () => {
  it('two agents with the same routine at the same time show as one note; Fix keeps one and tells the other to stop', () => {
    const a = live(openbot, REPORT);
    const b = live(grok, { ...REPORT, name: 'weekly client report' });
    live(grok, { name: 'Weekly client report', schedule: 'Every Monday 9:00' }); // different time: not a duplicate
    const dups = brain.routines.duplicates();
    expect(dups).toHaveLength(1);
    expect(dups[0]).toMatchObject({ name: 'Weekly client report', schedule: 'Every Friday 9:00', routine_ids: [a, b] });
    expect(dups[0].agents.map((x) => x.name)).toEqual(['OpenBot', 'Grok Bot']);
    expect(brain.listBrain({}).routine_duplicates).toBe(1);

    const fix = brain.routines.action(a, 'keep_only');
    expect(brain.routines.duplicates()).toEqual([]);
    expect(brain.routines.get(b)).toMatchObject({ status: 'forgotten', stop_agent_id: grok.id, stop_note: 'OpenBot runs it now' });
    expect(brain.brief(grok).text).toContain('Stop running: "weekly client report", Every Friday 9:00 (OpenBot runs it now)');
    brain.undo(fix.event_id);
    expect(brain.routines.duplicates()).toHaveLength(1);
  });

  it('the same skill and cron count as the same routine even with different names', () => {
    const s = brain.skills.create({ name: 'Weekly client report', description: 'Friday', body: '1. x' });
    live(openbot, { name: 'Friday report', schedule: 'Fridays at nine', cron: '0 9 * * 5', skill: 'Weekly client report' });
    live(grok, { name: 'Client report', schedule: 'Every Friday 9:00', cron: '0 9 * * 5', skill: 'weekly-client-report' });
    expect(brain.routines.duplicates()).toHaveLength(1);
    expect(brain.routines.uiList().routines[0].skill).toMatchObject({ id: s.skill.id, name: 'Weekly client report', live: true });
  });

  it('forgetting a routine tells its agent to stop; dismissing a held one tells nobody', () => {
    const id = live(grok, REPORT);
    brain.routines.action(id, 'forget');
    expect(brain.routines.listFor(grok).stop_running[0]).toMatchObject({ id, why: 'removed by the user' });
    const held = brain.routines.save(codex, { name: 'Nightly build', schedule: 'Every night', owner: 'OpenBot' });
    expect(held.status).toBe('held');
    brain.routines.action(held.id!, 'dismiss');
    expect(brain.routines.listFor(codex).stop_running).toEqual([]);
    expect(brain.routines.listFor(openbot).stop_running).toEqual([]);
  });
});

describe('export', () => {
  it('Markdown and JSON include routines', () => {
    live(grok, REPORT);
    expect(brain.exportMarkdown()).toContain('| Every Friday 9:00 (`0 9 * * 5`) | Weekly client report |  | Grok Bot |');
    expect((brain.exportJson() as any).routines[0]).toMatchObject({ name: REPORT.name, owner_agent_id: grok.id, status: 'live' });
  });
});

describe('migration 003 on an existing brain', () => {
  it('adds skills and routines to a brain made by 001 + 002, keeping every row; running it again is a no-op', () => {
    const file = join(dir, 'old.sqlite');
    const old = openDb(file, 'brain', { only: (n) => n < '003' });
    old.prepare(`INSERT INTO agents (name, kind, token_hash, scope, created_at) VALUES ('Grok Bot', 'grok_bot', 'h1', 'write', '2026-11-01T00:00:00.000Z')`).run();
    old.prepare(`INSERT INTO facts (text, norm, topic, status, source_agent_id, source_kind, created_at, last_confirmed_at)
      VALUES ('Reports in EUR', 'reports in eur', 'style', 'live', 1, 'agent', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`).run();
    old.prepare(`INSERT INTO handoffs (project, text, from_agent_id, created_at, expires_at) VALUES ('x', 'note', 1, '2026-11-28T00:00:00.000Z', '2026-12-05T00:00:00.000Z')`).run();
    const tables = (db: typeof old) => (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).pluck().all() as string[]);
    expect(tables(old)).not.toContain('skills');
    old.close();

    const db = openDb(file, 'brain');
    expect(tables(db)).toEqual(expect.arrayContaining(['skills', 'routines', 'facts', 'handoffs']));
    expect(db.prepare('SELECT COUNT(*) FROM facts').pluck().get()).toBe(1);
    expect(db.prepare('SELECT COUNT(*) FROM handoffs').pluck().get()).toBe(1);
    expect(db.prepare(`SELECT name FROM schema_migrations ORDER BY name`).pluck().all()).toEqual(['001_init.sql', '002_handoff_freshness.sql', '003_skills_routines.sql', '004_rows_and_limits.sql', '005_hooks_and_drafts.sql', '006_agent_mint.sql', '007_decisions_lessons_focus.sql', '008_portrait.sql', '009_helpers.sql', '010_history.sql']);

    const b = new Brain(db, 'me');
    b.clock = () => new Date('2026-11-29T10:00:00Z');
    const agent = b.getAgent(1)!;
    expect(b.brief(agent).text).toContain('Reports in EUR');
    expect(b.listBrain({})).toMatchObject({ skills_count: 0, routines_count: 0, routine_duplicates: 0 });
    expect(b.routines.save(agent, REPORT).status).toBe('saved');
    expect(b.listAgents()[0]).toMatchObject({ skills_count: 0, routines_count: 1 });
    db.close();
    openDb(file, 'brain').close();
  });
});
