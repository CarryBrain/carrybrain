// Round 18: topics that look like one, and moving every fact of a topic (with Undo and a History row).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Tenancy } from '../src/tenancy.js';
import type { AgentRow, Brain } from '../src/brain.js';
import { alike, suggestMerge, topicWords } from '../src/topics.js';

describe('look-alike topics', () => {
  it('tidies words: case, punctuation, plurals, filler', () => {
    expect(topicWords('X-Outreach')).toEqual(['x', 'outreach']);
    expect(topicWords('Projects')).toEqual(['project']);
    expect(topicWords('about me')).toEqual([]);
  });
  it('finds a shared subject word, the same words, or a near spelling', () => {
    expect(alike('brand-x', 'x outreach')).toBe(true);
    expect(alike('project', 'projects')).toBe(true);
    expect(alike('billing', 'biling')).toBe(true);
    expect(alike('stack', 'style')).toBe(false);
    expect(alike('about me', 'me goals')).toBe(false);
  });
  it('suggests the biggest group, into its largest topic, and skips one dismissed', () => {
    const counts = [{ topic: 'projects', count: 48 }, { topic: 'x outreach', count: 23 }, { topic: 'brand-x', count: 5 }, { topic: 'x specialist', count: 4 }, { topic: 'project', count: 2 }];
    const s = suggestMerge(counts)!;
    expect(s).toMatchObject({ into: 'projects', total: 50 });
    const next = suggestMerge(counts, [s.key])!;
    expect(next.topics.map((t) => t.topic)).toEqual(['x outreach', 'brand-x', 'x specialist']);
    expect(next.into).toBe('x outreach');
    expect(suggestMerge([{ topic: 'stack', count: 3 }, { topic: 'style', count: 2 }])).toBeNull();
  });
});

let dir: string;
let t: Tenancy;
let brain: Brain;
let grok: AgentRow;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cb-topics-'));
  t = new Tenancy(dir);
  brain = t.openBrain('me');
  grok = t.createAgent('me', { name: 'Grok Bot', kind: 'grok_bot' }).agent;
});
afterEach(() => { t.close(); rmSync(dir, { recursive: true, force: true }); });

describe('moving a topic', () => {
  it('moves every fact, shows in History, and Undo puts them back', async () => {
    await brain.save(grok, { text: 'Brand-x tone is plain and calm', topic: 'brand-x' });
    await brain.save(grok, { text: 'Posts at 9am Costa Rica time', topic: 'x outreach' });
    const r = brain.moveTopic('brand-x', 'X outreach');
    expect(r).toMatchObject({ moved: 1, topic: 'x outreach' });
    expect(brain.topicCounts().find((c) => c.topic === 'x outreach')?.count).toBe(2);
    expect(brain.topicCounts().find((c) => c.topic === 'brand-x')?.count ?? 0).toBe(0);
    const row = brain.history().rows[0];
    expect(row).toMatchObject({ verb: 'moved 1 fact', text: 'brand-x → x outreach', undoable: true });
    brain.undo(r.event_id);
    expect(brain.topicCounts().find((c) => c.topic === 'brand-x')?.count).toBe(1);
    expect(() => brain.moveTopic('x outreach', 'X Outreach')).toThrow(/different topic/);
    expect(() => brain.moveTopic('nothing here', 'x')).toThrow(/no facts/);
  });
  it('suggests a merge until Not now', async () => {
    await brain.save(grok, { text: 'Brand-x tone is plain and calm', topic: 'brand-x' });
    await brain.save(grok, { text: 'Posts at 9am Costa Rica time', topic: 'x outreach' });
    const { suggestion } = brain.topicSuggestion();
    expect(suggestion?.topics.map((x) => x.topic).sort()).toEqual(['brand-x', 'x outreach']);
    brain.dismissTopicSuggestion(suggestion!.key);
    expect(brain.topicSuggestion().suggestion).toBeNull();
  });
});
