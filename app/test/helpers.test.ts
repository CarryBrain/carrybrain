// Spec 7.9: one app (Grok Bot, OpenBot) runs several agents on one key. Each may name itself (helper) on a read, a
// save or a handoff; the events, the fact's sources, Live and Connect then say "Grok Bot · Researcher".
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Tenancy } from '../src/tenancy.js';
import { Brain, cleanHelper, type AgentRow } from '../src/brain.js';
import { chatSetup, helperRule, HOUSE_RULE } from '../src/snippets.js';
import { SERVER_INSTRUCTIONS } from '../src/mcp.js';

let dir: string;
let t: Tenancy;
let brain: Brain;
let grok: AgentRow;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cb-helpers-'));
  t = new Tenancy(dir);
  brain = t.openBrain('me');
  grok = t.createAgent('me', { name: 'Grok Bot', kind: 'grok_bot' }).agent;
});
afterEach(() => { t.close(); rmSync(dir, { recursive: true, force: true }); });

describe('cleanHelper', () => {
  it('keeps a plain name, drops odd characters, caps the length, and ignores the key\'s own name', () => {
    expect(cleanHelper('  Researcher ')).toBe('Researcher');
    expect(cleanHelper('Ops <script>agent</script>')).toBe('Ops script agent script');
    expect(cleanHelper('x'.repeat(80))).toHaveLength(40);
    expect(cleanHelper('grok bot', 'Grok Bot')).toBeNull();
    expect(cleanHelper('')).toBeNull();
    expect(cleanHelper(undefined)).toBeNull();
  });
});

describe('a helper on one key', () => {
  it('is recorded on the save, the fact\'s source, Live and the agent list; reads count as seen, not saves', async () => {
    const researcher = { ...grok, helper: 'Researcher' };
    const writer = { ...grok, helper: 'Writer' };
    const r = await brain.save(researcher, { text: 'The user ships the beta on Fridays', topic: 'work' });
    expect(r.status).toBe('saved');
    brain.brief(writer);

    const live = brain.activity().events.find((e) => e.kind === 'save')!;
    expect(live.agent.helper).toBe('Researcher');
    const detail = brain.factDetail((r as { id: number }).id);
    expect((detail.sources[0] as { helper: string }).helper).toBe('Researcher');

    const me = brain.listAgents().find((a) => a.id === grok.id)!;
    const byName = Object.fromEntries(me.helpers.map((x) => [x.name, x]));
    expect(byName.Researcher.saves_7d).toBe(1);
    expect(byName.Writer.saves_7d).toBe(0);
  });

  it('a search and a forget request carry the helper too', async () => {
    const r = await brain.save(grok, { text: 'The user drinks green tea daily', topic: 'about me' }) as { id: number };
    brain.search({ ...grok, helper: 'Ethan (Researcher)' }, 'green tea');
    brain.forgetRequest({ ...grok, helper: 'Shipper' }, r.id, 'outdated');
    const names = brain.listAgents().find((a) => a.id === grok.id)!.helpers.map((x) => x.name);
    expect(names).toEqual(expect.arrayContaining(['Ethan (Researcher)', 'Shipper']));
  });

  it('without a helper, nothing changes', async () => {
    await brain.save(grok, { text: 'The user prefers short answers', topic: 'style' });
    expect(brain.activity().events[0].agent.helper).toBeNull();
    expect(brain.listAgents()[0].helpers).toEqual([]);
  });
});

describe('the wording', () => {
  it('asks agents to save decisions and lessons before finishing, and helpers to name themselves', () => {
    expect(HOUSE_RULE).toMatch(/before you finish a task/);
    expect(SERVER_INSTRUCTIONS).toMatch(/Before you finish a task/);
    expect(SERVER_INSTRUCTIONS).toMatch(/pass helper/);
    expect(helperRule('Researcher')).toContain('helper = "<your name or role>"');
    expect(chatSetup('Grok Bot', 'https://x/mcp', 'tok')).toContain(helperRule());
  });
});

describe('first run (round 18)', () => {
  it('a new agent lists its first saves, oldest first', async () => {
    const agent = grok;
    expect(brain.listAgents().find((a) => a.id === agent.id)?.first_run).toEqual({ first_save_at: null, saves: [] });
    await brain.save(agent, { text: 'Prefers pnpm over npm', topic: 'stack' });
    await brain.save(agent, { text: 'Works in TypeScript', topic: 'stack' });
    const fr = brain.listAgents().find((a) => a.id === agent.id)?.first_run;
    expect(fr?.saves.map((s) => s.text)).toEqual(['Prefers pnpm over npm', 'Works in TypeScript']);
    expect(fr?.first_save_at).toBeTruthy();
  });
});
