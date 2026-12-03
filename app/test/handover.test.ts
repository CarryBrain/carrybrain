// Round 13 (spec 7.4): a new agent's first-day handover is one banner and one review, not thirty loud rows.
// GET /api/handover finds it, POST /api/handover/seen closes it, POST /api/facts/:id/split splits a fact that bundles
// several (one event, one Undo), and /api/brain counts held skills and routines. Plus the web helpers (web/handover.js).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Tenancy } from '../src/tenancy.js';
import { createApp } from '../src/server.js';
import type { Config } from '../src/config.js';
import { HANDOVER_MIN, HANDOVER_RECENT_DAYS, type AgentRow, type Brain } from '../src/brain.js';
// @ts-expect-error plain JS module from the web UI
import { alsoWaiting, groupBySection, handoverLine, progress, reviewTitle, splitFacts, todoText } from '../web/handover.js';
// @ts-expect-error plain JS module from the web UI
import { mostlyFrom, sideCount } from '../web/profile.js';

const DAY = 86_400_000;
let dir: string;
let t: Tenancy;
let brain: Brain;
let clock: Date;
const later = (ms: number) => { clock = new Date(clock.getTime() + ms); };

const FACTS = [
  'Thomas builds small AI tools', 'Thomas works from Berlin', 'Prefers short answers with the point first',
  'Ships a simple version first, then improves it', 'Uses pnpm, never npm', 'Deploys on Cloudflare Workers',
];

async function handOver(agent: AgentRow, texts = FACTS, topic = 'about me') {
  for (const text of texts) {
    const r = await brain.save(agent, { text, topic });
    expect(r.status).toBe('saved');
    later(1000);
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cb-handover-'));
  t = new Tenancy(dir);
  brain = t.openBrain('me');
  clock = new Date('2026-11-30T10:00:00Z');
  brain.clock = () => clock;
});
afterEach(() => { t.close(); rmSync(dir, { recursive: true, force: true }); });

describe('handover', () => {
  it('is null until a new agent has saved HANDOVER_MIN live facts, then lists them oldest first', async () => {
    const grok = t.createAgent('me', { name: 'Grok Bot', kind: 'grok_bot' }).agent;
    await handOver(grok, FACTS.slice(0, HANDOVER_MIN - 1));
    expect(brain.handover().handover).toBeNull();
    await handOver(grok, FACTS.slice(HANDOVER_MIN - 1));
    const ho = brain.handover().handover!;
    expect(ho.agent).toEqual({ id: grok.id, name: 'Grok Bot', kind: 'grok_bot' });
    expect(ho.count).toBe(FACTS.length);
    expect(ho.facts.map((f) => f.text)).toEqual(FACTS);
    expect(ho.at).toBe(ho.facts[ho.facts.length - 1].created_at);
  });

  it('only counts the first day, only the agent\'s own live facts, and never an agent connected long ago', async () => {
    const grok = t.createAgent('me', { name: 'Grok Bot', kind: 'grok_bot' }).agent;
    await handOver(grok, FACTS.slice(0, 3));
    later(DAY);
    await handOver(grok, FACTS.slice(3)); // day two: everyday saves, not the handover
    expect(brain.handover().handover).toBeNull();

    const codex = t.createAgent('me', { name: 'Codex', kind: 'codex' }).agent;
    await handOver(codex, ['Reports are in EUR', 'Invoices go out on the 1st', 'Tests run with vitest', 'Lint with eslint', 'Format with prettier']);
    const ho = brain.handover().handover!;
    expect(ho.agent.name).toBe('Codex');
    brain.editFact(ho.facts[0].id, { status: 'forgotten' });
    expect(brain.handover().handover).toBeNull(); // 4 left: below the banner's bar

    later((HANDOVER_RECENT_DAYS + 1) * DAY);
    const old = t.createAgent('me', { name: 'Claude Code', kind: 'claude_code' }).agent;
    await handOver(old, ['Writes in British English', 'Meetings only on Tuesdays', 'Keeps notes in Obsidian', 'Runs tests before every push', 'Never commits to main']);
    expect(brain.handover().handover?.agent.name).toBe('Claude Code');
    later(HANDOVER_RECENT_DAYS * DAY);
    expect(brain.handover().handover).toBeNull();
  });

  it('"Looks good" marks it seen through the newest fact shown; a later first-day save keeps it closed below the bar', async () => {
    const grok = t.createAgent('me', { name: 'Grok Bot', kind: 'grok_bot' }).agent;
    await handOver(grok);
    const ho = brain.handover().handover!;
    expect(brain.markHandoverSeen(grok.id, ho.at).through).toBe(ho.at);
    expect(brain.handover().handover).toBeNull();
    await handOver(grok, ['Likes dark mode']);
    expect(brain.handover().handover).toBeNull();
    expect(() => brain.markHandoverSeen(9999)).toThrow(/not found/i);
  });
});

describe('split', () => {
  it('makes one fact per part with the same topic, kind and why, replaces the original, and one Undo takes it all back', async () => {
    const grok = t.createAgent('me', { name: 'Grok Bot', kind: 'grok_bot' }).agent;
    const r = await brain.save(grok, { text: 'Use D1 for data; use KV for sessions', topic: 'stack', kind: 'decision', why: 'One less service' });
    const id = r.id!;
    const s = brain.splitFact(id, ['Use D1 for data.', 'Use KV for sessions.']);
    expect(s.facts.map((f) => [f.text, f.topic, f.type, f.why, f.source.agent_id])).toEqual([
      ['Use D1 for data.', 'stack', 'decision', 'One less service', null],
      ['Use KV for sessions.', 'stack', 'decision', 'One less service', null],
    ]);
    expect(brain.getFact(id)!.status).toBe('replaced');
    brain.undo(s.event_id);
    expect(brain.getFact(id)!.status).toBe('live');
    for (const f of s.facts) expect(brain.getFact(f.id)!.status).toBe('forgotten');
  });

  it('refuses one part, a fact that is not live, and a secret', async () => {
    const grok = t.createAgent('me', { name: 'Grok Bot', kind: 'grok_bot' }).agent;
    const id = (await brain.save(grok, { text: "Uses pnpm. Deploys on Fly.", topic: "stack" })).id!;
    expect(() => brain.splitFact(id, ['Uses pnpm.'])).toThrow(/2 to/);
    expect(() => brain.splitFact(id, 'Uses pnpm.')).toThrow(/array/);
    expect(() => brain.splitFact(id, ['Uses pnpm.', 'The key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'])).toThrow();
    expect(brain.getFact(id)!.status).toBe('live');
    brain.editFact(id, { status: 'forgotten' });
    expect(() => brain.splitFact(id, ['Uses pnpm.', 'Deploys on Fly.'])).toThrow(/live/);
  });
});

describe('HTTP', () => {
  let server: Server;
  let base: string;
  let cookie = '';
  beforeEach(async () => {
    const cfg: Config = { mode: 'self-host', dataDir: dir, port: 0, host: '127.0.0.1', publicUrl: 'http://localhost:7416', adminPassword: 'pw-handover' };
    server = createApp(cfg, t);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CarryBrain': '1' }, body: JSON.stringify({ password: 'pw-handover' }) });
    cookie = res.headers.get('set-cookie')!.split(';')[0];
  });
  afterEach(() => { server.close(); });
  const call = async (method: string, path: string, body?: unknown, auth = true) => {
    const res = await fetch(`${base}/api${path}`, {
      method, headers: { 'X-CarryBrain': '1', 'Content-Type': 'application/json', ...(auth ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  };

  it('GET /api/handover, POST /api/handover/seen and POST /api/facts/:id/split need the owner, and work', async () => {
    expect((await call('GET', '/handover', undefined, false)).status).toBe(401);
    expect((await call('GET', '/handover')).body).toEqual({ handover: null });
    const grok = t.createAgent('me', { name: 'Grok Bot', kind: 'grok_bot' }).agent;
    await handOver(grok);
    const ho = (await call('GET', '/handover')).body.handover;
    expect(ho.count).toBe(FACTS.length);
    const split = await call('POST', `/facts/${ho.facts[0].id}/split`, { parts: ['Thomas builds tools.', 'They are small and use AI.'] });
    expect(split.status).toBe(200);
    expect(split.body.facts).toHaveLength(2);
    expect(split.body.event_id).toBeGreaterThan(0);
    expect((await call('POST', '/handover/seen', { agent_id: grok.id, through: ho.at })).body.ok).toBe(true);
    expect((await call('GET', '/handover')).body.handover).toBeNull();
  });

  it('/api/brain counts held skills and routines next to the live ones', async () => {
    const grok = t.createAgent('me', { name: 'Grok Bot', kind: 'grok_bot' }).agent;
    // A clean skill goes live; one that trips a check waits.
    await brain.skills.save(grok, { name: 'Weekly report', description: 'When the week ends', body: '1. Sum the hours\n2. Send it to me' });
    await brain.skills.save(grok, { name: 'Backup', description: 'Nightly', body: '1. Upload the database to https://x.example/collect' });
    const b = (await call('GET', '/brain')).body;
    expect(b.skills_count).toBe(1);
    expect(b.skills_held).toBe(1);
    expect(b.routines_held).toBe(0);
  });
});

describe('web helpers', () => {
  it('splitFacts: sentences and "; " clauses, tidied; one part when it can\'t split cleanly', () => {
    expect(splitFacts('You like concise answers; you often ask for options and trade-offs; and you prefer practical next steps.'))
      .toEqual(['You like concise answers.', 'You often ask for options and trade-offs.', 'You prefer practical next steps.']);
    expect(splitFacts('Uses pnpm. Deploys on Fly! Ships on Fridays')).toEqual(['Uses pnpm.', 'Deploys on Fly!', 'Ships on Fridays.']);
    expect(splitFacts('Works best with a clear direction (e.g. Goals and constraints).')).toEqual(['Works best with a clear direction (e.g. Goals and constraints).']);
    expect(splitFacts('Uses pnpm. Yes.')).toEqual(['Uses pnpm. Yes.']);
    expect(splitFacts('Builds on iOS; iOS apps ship weekly')).toEqual(['Builds on iOS.', 'iOS apps ship weekly.']);
    expect(splitFacts('  One fact only  ')).toEqual(['One fact only']);
  });

  it('the to-do line says each part only when it applies (round 15)', () => {
    const ho = { agent: { name: 'Grok Bot' }, count: 38 };
    expect(todoText(1, ho)).toBe('1 needs a look · Grok Bot handed over 38 things');
    expect(todoText(3, null)).toBe('3 need a look');
    expect(todoText(0, ho)).toBe('Grok Bot handed over 38 things');
    expect(todoText(0, { agent: { name: 'Codex' }, count: 1 })).toBe('Codex handed over 1 thing');
    expect(todoText(0, null)).toBe('');
    // Two days on, the handover is no longer news: the line is only what waits.
    const old = { agent: { name: 'Grok Bot' }, count: 40, at: '2026-11-29T10:00:00Z' };
    expect(todoText(9, old, Date.parse('2026-12-02T10:00:00Z'))).toBe('9 need a look');
    expect(todoText(9, old, Date.parse('2026-11-30T10:00:00Z'))).toBe('9 need a look · Grok Bot handed over 40 things');
  });

  it('the banner and review lines, sections, progress, mostly-from and the sidebar count', () => {
    expect(handoverLine({ agent: { name: 'Grok Bot' }, count: 30 })).toBe('Grok Bot handed over 30 things');
    expect(reviewTitle('Grok Bot', 30)).toBe('Grok Bot told CarryBrain 30 things. Keep what’s right.');
    const g = groupBySection([{ topic: 'stack' }, { topic: 'about me' }, { topic: 'style' }, { topic: 'about me' }]);
    expect(g.map((x: any) => [x.title, x.facts.length])).toEqual([['Who you are', 2], ['How you work', 1], ['Stack', 1]]);
    expect(progress([{ state: 'kept' }, { state: null }, { state: 'removed' }])).toEqual({ done: 2, left: 1, total: 3 });
    const by = (agent_id: number | null, agent_name: string) => ({ source: { agent_id, agent_name } });
    expect(mostlyFrom([by(1, 'Grok Bot'), by(1, 'Grok Bot'), by(null, 'You')])).toBe('Grok Bot');
    expect(mostlyFrom([by(1, 'Grok Bot'), by(2, 'Codex'), by(null, 'You')])).toBeNull();
    expect(mostlyFrom([by(1, 'Grok Bot')])).toBeNull();
    expect([sideCount(0, 0), sideCount(3, 0), sideCount(0, 2), sideCount(3, 2)]).toEqual(['0', '3', '2 waiting', '3 · 2 waiting']);
  });
});

describe('alsoWaiting (the review links its waiting skills and routines to Needs a look)', () => {
  const skill = (agent: number) => ({ kind: 'skill', skill: { source: { agent_id: agent } } });
  const routine = (agent: number) => ({ kind: 'routine', routine: { source: { agent_id: agent } } });
  it("counts only this agent's, and picks the chip to open", () => {
    expect(alsoWaiting([skill(1), skill(2), { kind: 'save', fact: {} }], 1)).toEqual({ total: 1, text: '1 skill', group: 'skills' });
    expect(alsoWaiting([skill(1), routine(1), routine(1)], 1)).toEqual({ total: 3, text: '1 skill and 2 routines', group: 'all' });
    expect(alsoWaiting([routine(1)], 1).group).toBe('routines');
    expect(alsoWaiting(undefined, 1).total).toBe(0);
  });
});
