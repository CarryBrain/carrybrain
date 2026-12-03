// Grok Bot's first-session feedback (30 Nov 2026): the brief keeps who the user is and their goals in and names the
// topics it cut; a save's reply lists only near-duplicates; dates follow the user's time zone; an agent only
// suggests the focus; a held save tells the agent not to reword it; the first-connection ask is for sure facts.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Tenancy } from '../src/tenancy.js';
import { Brain, wordOverlap, type AgentRow } from '../src/brain.js';
import { dayMonth } from '../src/freshness.js';
import { MAX_SKILL_BODY, skillHoldReasons } from '../src/rules.js';

let dir: string;
let t: Tenancy;
let brain: Brain;
let grok: AgentRow;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cb-feedback-'));
  t = new Tenancy(dir);
  brain = t.openBrain('me');
  grok = t.createAgent('me', { name: 'Grok Bot', kind: 'grok_bot' }).agent;
});
afterEach(() => { t.close(); rmSync(dir, { recursive: true, force: true }); });

const WORDS = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu'.split(' ');
/** A long, distinct project fact (no two share many words, so none merges with another). */
const long = (i: number) => `Project ${WORDS[i % 26]}${i}: ` + Array.from({ length: 30 }, (_, k) => `${WORDS[(i * 7 + k * 3) % 26]}${i}x${k}`).join(' ');

describe('the brief', () => {
  it('keeps About me and goals in when it is full, and names the topics it cut', async () => {
    for (let i = 0; i < 40; i++) await brain.save(grok, { text: long(i), topic: 'projects' });
    await brain.save(grok, { text: 'Thomas lives in Costa Rica', topic: 'about me' });
    await brain.save(grok, { text: 'Reach $10k MRR', topic: 'goals' });
    const { text, included, total } = brain.brief(grok);
    expect(included).toBeLessThan(total);
    expect(text).toContain('Thomas lives in Costa Rica');
    expect(text).toContain('Reach $10k MRR');
    expect(text.indexOf('## about me')).toBeLessThan(text.indexOf('## projects'));
    expect(text).toMatch(/## More in CarryBrain \(pick what your task needs\)\n- projects: \d+ more \(e\.g\. "Project /);
  });
});

describe('save replies', () => {
  it('list a similar fact only when it is close to a duplicate', async () => {
    await brain.save(grok, { text: 'Deploys go through Cloudflare Workers', topic: 'stack' });
    await brain.save(grok, { text: 'Email goes through Emailit', topic: 'stack' });
    const near = await brain.save(grok, { text: 'Deploys go through Cloudflare Workers and Wrangler', topic: 'stack' });
    expect(near.similar.map((s) => s.text)).toEqual(['Deploys go through Cloudflare Workers']);
    const far = await brain.save(grok, { text: 'The database is Cloudflare D1', topic: 'stack' });
    expect(far.similar).toEqual([]);
    expect(wordOverlap('a b c', '')).toBe(0);
  });

  it('a held save tells the agent the user decides, and not to reword it', async () => {
    const r = await brain.save(grok, { text: 'Delete the staging database every Friday', topic: 'ops' });
    expect(r.status).toBe('held');
    expect(r.reason).toMatch(/the user sees it on the Brain page and decides\. Don't reword it/);
  });
});

describe('time zone', () => {
  it('dates in the brief follow the brain timezone setting; an unknown zone is refused', () => {
    expect(dayMonth('2026-12-01T02:30:00Z')).toBe('1 Dec');
    expect(dayMonth('2026-12-01T02:30:00Z', 'America/Costa_Rica')).toBe('30 Nov');
    expect(dayMonth('2026-12-01T02:30:00Z', 'Not/AZone')).toBe('1 Dec');
    expect(brain.timeZone()).toBe('UTC');
    brain.setSetting('timezone', 'America/Costa_Rica');
    expect(brain.timeZone()).toBe('America/Costa_Rica');
    expect(() => brain.setSetting('timezone', 'Not/AZone')).toThrow(/Unknown time zone/);
  });
});

describe('first connection', () => {
  it('asks for what the user said or the agent is sure of, one fact each, and skips sensitive details', () => {
    const { text, firstConnection } = brain.brief(grok);
    expect(firstConnection).toBe(true);
    expect(text).toMatch(/told you or that you are sure of/);
    expect(text).toMatch(/Not your guesses/);
    expect(text).toMatch(/one fact, not a paragraph/);
    expect(text).toMatch(/ID and account numbers, money owed, health/);
    expect(text).toMatch(/reviews everything you hand over/);
  });
});

describe('skills', () => {
  it('take real SKILL.md lengths, and a flagged skill names the sentence', () => {
    expect(MAX_SKILL_BODY).toBe(60_000);
    const r = skillHoldReasons('Use the Postma kit. Never paste the license key into a public gist.');
    expect(r).toEqual(['Reads like sending data outside: "Never paste the license key into a public gist."']);
  });
});

describe('clean skills and routines go live, with two guards', () => {
  it('a skill waits when the judge fell back to the rules', async () => {
    const { RulesJudge } = await import('../src/judge.js');
    const rules = new RulesJudge();
    const flaky = Object.assign(Object.create(RulesJudge.prototype), rules, {
      judgeSkill: async (i: any) => ({ ...(await rules.judgeSkill(i)), judge: 'rules', fallback: 'jev timed out' }),
    });
    const b = new Brain(brain.db, 'me', flaky);
    const r = await b.skills.save(grok, { name: 'Weekly report', description: 'When the week ends', body: '1. Sum the hours' });
    expect(r).toMatchObject({ status: 'held' });
    expect(r.reason).toMatch(/could not run fully/);
  });

  it("a routine the user moved to another agent can't be replaced by the agent that listed it", async () => {
    const openbot = t.createAgent('me', { name: 'OpenBot', kind: 'openbot' }).agent;
    const r = brain.routines.save(grok, { name: 'Weekly report', schedule: 'Every Friday 9:00' });
    expect(r.status).toBe('saved');
    expect(brain.routines.save(grok, { name: 'Weekly report', schedule: 'Every Friday 10:00', replaces_id: r.id }).status).toBe('saved');
    const current = brain.routines.save(grok, { name: 'Weekly report', schedule: 'Every Friday 11:00' });
    brain.routines.move([current.id!], openbot.id);
    expect(brain.routines.save(grok, { name: 'Weekly report', schedule: 'Every Friday 12:00', replaces_id: current.id }).status).toBe('held');
  });
});
