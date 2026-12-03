// Freshness (spec 6.17): confirm, date expiry, "old" marks, the weekly "Still true?", and the migration.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Tenancy } from '../src/tenancy.js';
import { Brain, type AgentRow } from '../src/brain.js';
import { openDb } from '../src/db.js';
import { detectExpiry, findDates, isLogEntry, logEntryExpiry } from '../src/freshness.js';
import { JevJudge, decideFromJev, type JevResponse, type JudgeInput } from '../src/judge.js';
import { normalize } from '../src/rules.js';

let dir: string;
let t: Tenancy;
let brain: Brain;
let codex: AgentRow;
let claude: AgentRow;
let clock: Date;
const DAY = 86_400_000;
const later = (days: number) => { clock = new Date(clock.getTime() + days * DAY); };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cb-fresh-'));
  t = new Tenancy(dir);
  brain = t.openBrain('me');
  clock = new Date('2026-11-29T10:00:00Z');
  brain.clock = () => clock;
  codex = t.createAgent('me', { name: 'Codex', kind: 'codex' }).agent;
  claude = t.createAgent('me', { name: 'Claude Code', kind: 'claude_code' }).agent;
});
afterEach(() => { t.close(); rmSync(dir, { recursive: true, force: true }); });

describe('confirm', () => {
  it('sets last_confirmed_at on live facts and reports the rest', async () => {
    const a = await brain.save(codex, { text: 'Reports in EUR', topic: 'style', source_kind: 'user' });
    later(10);
    const r = brain.confirm(claude, [a.id!, 9999]);
    expect(r).toMatchObject({ confirmed: [a.id], not_found: [9999] });
    expect(brain.getFact(a.id!)!.last_confirmed_at).toBe(clock.toISOString());
  });

  it('an exact re-save confirms the fact', async () => {
    const a = await brain.save(codex, { text: 'Reports in EUR', topic: 'style', source_kind: 'user' });
    expect(brain.getFact(a.id!)!.last_confirmed_at).toBe(brain.getFact(a.id!)!.created_at);
    later(30);
    const b = await brain.save(claude, { text: 'reports in eur.', topic: 'style', source_kind: 'agent' });
    expect(b.merged).toBe(true);
    expect(brain.getFact(a.id!)!.last_confirmed_at).toBe(clock.toISOString());
  });
});

describe('date expiry', () => {
  it('"Billing v2 ships before 15 Dec" expires after 16 Dec and leaves the brief, staying in history', async () => {
    const a = await brain.save(claude, { text: 'Billing v2 ships before 15 Dec', topic: 'projects', source_kind: 'user' });
    expect(brain.getFact(a.id!)!.expires_at).toBe('2026-12-16T00:00:00.000Z');
    clock = new Date('2026-12-15T23:00:00Z');
    expect(brain.brief(codex).text).toContain('Billing v2');
    clock = new Date('2026-12-16T00:00:01Z');
    expect(brain.brief(codex).text).not.toContain('Billing v2');
    const f = brain.getFact(a.id!)!;
    expect(f).toMatchObject({ status: 'replaced', flag_reason: 'expired' });
    expect(brain.factView(a.id!)!.expired).toBe(true);
    expect(brain.listBrain({ status: 'all' }).facts.some((x) => x.id === a.id)).toBe(true);
    // Restoring an expired fact drops its date so it doesn't expire again at once.
    brain.restore(a.id!);
    expect(brain.getFact(a.id!)).toMatchObject({ status: 'live', expires_at: null });
    expect(brain.brief(codex).text).toContain('Billing v2');
  });

  it('date rules: cue word + absolute future date; no cue, past or recurring dates do not expire', () => {
    const now = new Date('2026-11-29T10:00:00Z');
    expect(detectExpiry('Freeze until 2026-12-31', now)).toBe('2027-01-01T00:00:00.000Z');
    expect(detectExpiry('Team offsite on 3 January', now)).toBe('2027-01-04T00:00:00.000Z');
    expect(detectExpiry('Invoices due by Dec 20th, 2026', now)).toBe('2026-12-21T00:00:00.000Z');
    expect(detectExpiry('Reports are in EUR', now)).toBeNull();
    expect(detectExpiry('Billing v2 ships 15 Dec', now)).toBeNull(); // no cue: the rules leave it
    expect(detectExpiry('Founded on 3 March 2019', now)).toBeNull();
    expect(detectExpiry('Her birthday is on 3 January', now)).toBeNull();
    expect(findDates('31 Feb and 2026-13-01', now)).toEqual([]);
  });

  it('with Jev: a confident "dated" uses any parsed date; a low one vetoes; no date in the text means no expiry', () => {
    const now = new Date('2026-11-29T10:00:00Z');
    expect(detectExpiry('Billing v2 ships 15 Dec', now, 0.9)).toBe('2026-12-16T00:00:00.000Z');
    expect(detectExpiry('Team offsite on 3 January', now, 0.05)).toBeNull();
    expect(detectExpiry('Billing v2 ships soon', now, 0.99)).toBeNull(); // the model never invents a date
  });

  it('the Jev "dated" answer reaches the save', async () => {
    const input = (text: string): JudgeInput => ({ text, norm: normalize(text), topic: 'projects', source_kind: 'user', similar: [], sameTopic: [], existingTopics: [], explicitReplace: false });
    const res = (dated: number): JevResponse => ({ model: 'm', usage: { input_tokens: 1, output_tokens: 1 }, answers: {
      instruction: { type: 'noul', noul: 0.01 }, lasting: { type: 'noul', noul: 0.9 }, dated: { type: 'noul', noul: dated } } });
    expect(decideFromJev(input('x'), res(0.8)).dated).toBe(0.8);
    const jt = new Tenancy(mkdtempSync(join(tmpdir(), 'cb-jev-')), new JevJudge({ client: async () => res(0.95) }));
    const jb = jt.openBrain('me');
    jb.clock = () => clock;
    const a = jt.createAgent('me', { name: 'A', kind: 'codex' }).agent;
    const r = await jb.save(a, { text: 'Billing v2 ships 15 Dec', topic: 'projects', source_kind: 'user' });
    expect(jb.getFact(r.id!)!.expires_at).toBe('2026-12-16T00:00:00.000Z');
    jt.close();
  });
});

describe('old facts', () => {
  it('marks facts not confirmed in 90 days in get_brief, and in the Brain view', async () => {
    const a = await brain.save(codex, { text: 'Deploys go to Fly.io', topic: 'stack', source_kind: 'user' });
    later(90);
    expect(brain.brief(codex).text).not.toContain('(old');
    later(1);
    expect(brain.brief(codex).text).toContain(`- [#${a.id}] Deploys go to Fly.io (old, last confirmed Nov 2026)`);
    expect(brain.factView(a.id!)!.old).toBe(true);
    brain.confirm(codex, [a.id!]);
    expect(brain.brief(codex).text).not.toContain('(old');
  });

  it('"Still true?" shows the oldest unconfirmed fact, at most one a week; Keep confirms it', async () => {
    const a = await brain.save(codex, { text: 'Deploys go to Fly.io', topic: 'stack', source_kind: 'user' });
    later(1);
    const b = await brain.save(codex, { text: 'Uses pnpm', topic: 'stack', source_kind: 'user' });
    expect(brain.reviewList().items.filter((i) => i.kind === 'stale')).toHaveLength(0);

    later(91);
    let stale = brain.reviewList().items.filter((i) => i.kind === 'stale');
    expect(stale).toHaveLength(1);
    expect((stale[0].fact as { id: number }).id).toBe(a.id);
    expect(brain.listBrain({}).needs_a_look).toBe(1);
    // It stays the same item until handled.
    expect((brain.reviewList().items.find((i) => i.kind === 'stale')!.fact as { id: number }).id).toBe(a.id);

    const kept = brain.review(a.id!, 'keep');
    expect(brain.getFact(a.id!)!.last_confirmed_at).toBe(clock.toISOString());
    // b is also old, but the next one waits a week.
    expect(brain.reviewList().items.filter((i) => i.kind === 'stale')).toHaveLength(0);
    later(6);
    expect(brain.listBrain({}).needs_a_look).toBe(0);
    later(1);
    stale = brain.reviewList().items.filter((i) => i.kind === 'stale');
    expect((stale[0].fact as { id: number }).id).toBe(b.id);

    // Undo of Keep restores the old confirmation date.
    brain.undo(kept.event_id!);
    expect(brain.getFact(a.id!)!.last_confirmed_at).toBe(brain.getFact(a.id!)!.created_at);
  });

  it('"Still true?" Update and Forget', async () => {
    const a = await brain.save(codex, { text: 'Rate is 90 EUR', topic: 'clients', source_kind: 'user' });
    later(100);
    expect(brain.reviewList().items.some((i) => i.kind === 'stale')).toBe(true);
    const r = brain.review(a.id!, 'edit', { text: 'Rate is 110 EUR' });
    expect(r.fact!.text).toBe('Rate is 110 EUR');
    expect(brain.getFact(a.id!)!.status).toBe('replaced');
    later(100);
    const s = brain.reviewList().items.find((i) => i.kind === 'stale')!;
    brain.review((s.fact as { id: number }).id, 'forget');
    expect(brain.listBrain({}).total).toBe(0);
  });
});

describe('migration', () => {
  it('upgrades a brain made by the previous schema in place', () => {
    const file = join(dir, 'old.sqlite');
    const old = openDb(file, 'brain', { only: (n) => n === '001_init.sql' });
    old.prepare(`INSERT INTO agents (name, kind, token_hash, scope, created_at) VALUES ('Codex', 'codex', 'h1', 'write', '2026-06-01T00:00:00.000Z')`).run();
    old.prepare(`INSERT INTO facts (text, norm, topic, status, source_agent_id, source_kind, created_at)
      VALUES ('Reports in EUR', 'reports in eur', 'style', 'live', 1, 'user', '2026-06-01T00:00:00.000Z')`).run();
    expect((old.prepare('PRAGMA table_info(facts)').all() as Array<{ name: string }>).map((c) => c.name)).not.toContain('last_confirmed_at');
    old.close();

    const db = openDb(file, 'brain');
    const cols = (tbl: string) => (db.prepare(`PRAGMA table_info(${tbl})`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols('facts')).toEqual(expect.arrayContaining(['last_confirmed_at', 'expires_at', 'project', 'private']));
    expect(cols('agents')).toEqual(expect.arrayContaining(['project', 'sees_private']));
    expect(cols('handoffs')).toContain('picked_up_by_agent_id');
    expect(db.prepare('SELECT last_confirmed_at, expires_at, private FROM facts').get()).toEqual({ last_confirmed_at: '2026-06-01T00:00:00.000Z', expires_at: null, private: 0 });
    expect(db.prepare('SELECT COUNT(*) FROM facts').pluck().get()).toBe(1);

    const b = new Brain(db, 'me');
    b.clock = () => new Date('2026-11-29T10:00:00Z');
    const agent = b.getAgent(1)!;
    expect(b.brief(agent).text).toContain('Reports in EUR (old, last confirmed Jun 2026)');
    db.close();
    // Running the migrations again is a no-op.
    openDb(file, 'brain').close();
  });
});

describe('log entries (round 18)', () => {
  const now = new Date('2026-12-02T15:00:00Z');
  it('reads a diary line as one', () => {
    for (const t of [
      'Wed 2 Dec 2026 (Jungle Day 28, Ship or Die day 17): Thomas posted 2 originals',
      'On 1-2 Dec 2026 Thomas paid Fly.io $6.83',
      '2026-11-30: shipped the History tab',
      'Today Thomas posted one X draft',
      'Yesterday the deploy failed twice',
      'Dec 1: three DMs sent',
    ]) expect(isLogEntry(t, now), t).toBe(true);
  });
  it('leaves lasting facts and old or future dates alone', () => {
    for (const t of [
      'Canva Pro renews yearly on 5 Dec',
      'Thomas lives in Costa Rica',
      '12 Nov 2026: chose D1 over Postgres',
      'Launch is on 15 Dec',
      'Every Monday the Globex standup is at 9:15',
      'The beta opened 29 Nov 2026',
    ]) expect(isLogEntry(t, now), t).toBe(false);
  });
  it('a log entry expires a month after it is saved', () => {
    expect(logEntryExpiry(now)).toBe('2027-01-01T15:00:00.000Z');
  });
});
