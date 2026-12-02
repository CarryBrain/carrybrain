// History (spec 7.10): every change, newest first, a page at a time; reads as one count per day and agent.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Tenancy } from '../src/tenancy.js';
import { Brain, type AgentRow } from '../src/brain.js';

let dir: string;
let t: Tenancy;
let brain: Brain;
let grok: AgentRow;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cb-history-'));
  t = new Tenancy(dir);
  brain = t.openBrain('me');
  grok = t.createAgent('me', { name: 'Grok Bot', kind: 'grok_bot' }).agent;
});
afterEach(() => { t.close(); rmSync(dir, { recursive: true, force: true }); });

describe('history', () => {
  it('lists saves with who (and the helper), what and the fact; reads are a count, not rows', async () => {
    await brain.save({ ...grok, helper: 'Researcher' }, { text: 'The user ships on Fridays', topic: 'work' });
    brain.brief(grok);
    const page = brain.history();
    expect(page.rows.map((x) => x.verb)).toEqual(['added', 'connected']);
    const [r] = page.rows;
    expect(r.who).toMatchObject({ name: 'Grok Bot', helper: 'Researcher' });
    expect(r.verb).toBe('added');
    expect(r.text).toBe('The user ships on Fridays');
    expect(r.topic).toBe('work');
    expect(r.undoable).toBe(true);
    expect(page.reads[0]).toMatchObject({ agent: { name: 'Grok Bot' }, count: 1 });
    expect(page.agents.map((a) => a.name)).toEqual(['Grok Bot']);
  });

  it('shows your own changes as you, marks undone rows, and filters by agent', async () => {
    const s = await brain.save(grok, { text: 'The user likes tea', topic: 'about me' }) as { id: number };
    const ev = brain.history().rows[0];
    brain.undo(ev.id);
    const rows = brain.history().rows;
    expect(rows[0]).toMatchObject({ who: null, verb: 'undid a change', undoable: false });
    expect(rows.find((x) => x.id === ev.id)).toMatchObject({ undone: true, undoable: false });
    expect(brain.history({ agent: 'you' }).rows.every((x) => x.who === null)).toBe(true);
    expect(brain.history({ agent: String(grok.id) }).rows.every((x) => x.who?.id === grok.id)).toBe(true);
    expect(s.id).toBeGreaterThan(0);
  });

  it('pages 50 at a time with next, and searches fact text', async () => {
    for (let i = 0; i < 55; i++) await brain.save(grok, { text: `Distinct item number ${i} zq${i}x`, topic: 'misc' });
    const one = brain.history();
    expect(one.rows).toHaveLength(50);
    expect(one.next).not.toBeNull();
    const two = brain.history({ before: one.next! });
    expect(two.rows).toHaveLength(6); // the last 5 saves and "connected Grok Bot"
    expect(two.next).toBeNull();
    expect(brain.history({ q: 'zq7x' }).rows.map((r) => r.text)).toEqual(['Distinct item number 7 zq7x']);
    expect(brain.history({ q: '100%' }).rows).toEqual([]);
  });

});
