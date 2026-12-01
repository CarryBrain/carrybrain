// "What your agents know about you" (round-11 pick 3B): topics grouped into sections (nothing hidden), the short
// answers of a disagreement, and the source chip's age.
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JS module from the web UI
import { SECTIONS, age, conflictLabels, focusSince, groupProfile, sectionFor, whyLine } from '../web/profile.js';
// @ts-expect-error plain JS module
import { topicLabel } from '../web/ui.js';

describe('sectionFor', () => {
  it('maps the usual topics', () => {
    expect(sectionFor('about me')).toBe('who');
    expect(sectionFor('style')).toBe('how');
    expect(sectionFor('preferences')).toBe('how');
    expect(sectionFor('projects')).toBe('projects');
    expect(sectionFor('clients')).toBe('clients');
    expect(sectionFor('customer notes')).toBe('clients');
    expect(sectionFor('project:orbit')).toBe('projects');
    expect(sectionFor('goals')).toBe('other');
    expect(sectionFor('stack')).toBe('stack');
    expect(sectionFor('rules')).toBe('rules');
    expect(sectionFor('Security')).toBe('rules');
  });
  it('matches looser names, and anything else is Other', () => {
    expect(sectionFor('house rules for agents')).toBe('rules');
    expect(sectionFor('deploy pipeline')).toBe('stack');
    expect(sectionFor('side project ideas')).toBe('projects');
    expect(sectionFor('general')).toBe('other');
    expect(sectionFor('reference')).toBe('other');
    expect(sectionFor('')).toBe('other');
    expect(SECTIONS.map((s: any) => s.key)).toEqual(['who', 'how', 'projects', 'clients', 'stack', 'rules', 'other']);
  });
});

describe('groupProfile', () => {
  const fact = (id: number, topic: string) => ({ id, topic, text: `Fact ${id}` });
  it('every topic lands in a section, in section order, with its full count; empty sections are left out', () => {
    const data = {
      facts: [fact(1, 'stack'), fact(2, 'clients'), fact(3, 'projects'), fact(4, 'music'), fact(5, 'about me')],
      topics: [{ topic: 'clients', count: 9 }, { topic: 'stack', count: 1 }, { topic: 'projects', count: 1 }, { topic: 'music', count: 1 }, { topic: 'about me', count: 1 }],
    };
    const s = groupProfile(data);
    expect(s.map((x: any) => x.key)).toEqual(['who', 'projects', 'clients', 'stack', 'other']);
    const clients = s.find((x: any) => x.key === 'clients');
    expect(clients.total).toBe(9);
    expect(clients.facts.map((f: any) => f.id)).toEqual([2]);
    expect(s.find((x: any) => x.key === 'projects').facts.map((f: any) => f.id)).toEqual([3]);
    // Nothing is lost: every fact shown is in exactly one section.
    expect(s.flatMap((x: any) => x.facts).length).toBe(data.facts.length);
  });
  it('an empty brain has no sections', () => {
    expect(groupProfile({ facts: [], topics: [] })).toEqual([]);
  });
});

describe('conflictLabels', () => {
  it('the few words that differ', () => {
    expect(conflictLabels('Client reports are in EUR', 'Client reports are in USD')).toEqual({ a: 'EUR', b: 'USD' });
    expect(conflictLabels('Standard hourly rate is 90 EUR', 'Standard hourly rate is 110 EUR.')).toEqual({ a: '90', b: '110' });
    expect(conflictLabels('Use pnpm in every repo', 'Use npm in every repo')).toEqual({ a: 'pnpm', b: 'npm' });
  });
  it('null when one only adds words, or they differ too much', () => {
    expect(conflictLabels('Use pnpm, never npm, in every repo', 'Use npm in every repo')).toBeNull();
    expect(conflictLabels('Deploys go through Cloudflare Workers', 'We ship the frontend as a static site on Netlify every Friday')).toBeNull();
    expect(conflictLabels('Same text', 'Same text')).toBeNull();
  });
});

describe('age', () => {
  const now = new Date('2026-11-30T12:00:00.000Z');
  const back = (ms: number) => new Date(now.getTime() - ms).toISOString();
  it('short ages for the source chip', () => {
    expect(age(back(10_000), now)).toBe('now');
    expect(age(back(5 * 60_000), now)).toBe('5m');
    expect(age(back(3 * 3600_000), now)).toBe('3h');
    expect(age(back(2 * 86_400_000), now)).toBe('2d');
    expect(age(back(15 * 86_400_000), now)).toBe('2w');
    expect(age(back(90 * 86_400_000), now)).toMatch(/^\d+ [A-Z][a-z]{2}$/);
    expect(age(null, now)).toBe('');
  });
});

describe('decisions, lessons and focus (spec 6.23, round-12 pick A)', () => {
  it('decisions and lessons leave the topic sections; the why line and the focus age read plainly', () => {
    const fact = (id: number, topic: string, type = 'fact') => ({ id, topic, type, text: `f${id}` });
    const g = groupProfile({ facts: [fact(1, 'stack'), fact(2, 'stack', 'decision'), fact(3, 'stack', 'lesson')], topics: [{ topic: 'stack', count: 3 }] });
    expect(g[0].facts.map((f: any) => f.id)).toEqual([1]);
    const now = new Date('2026-11-30T12:00:00Z');
    expect(whyLine({ type: 'decision', why: 'one less service', created_at: '2026-11-12T10:00:00Z' }, now)).toBe('Why: one less service · 12 Nov');
    expect(whyLine({ type: 'lesson', why: 'It broke all emails', project: 'carrybrain', created_at: '2026-11-29T10:00:00Z' }, now)).toBe('It broke all emails · carrybrain · 29 Nov');
    expect(focusSince({ days: 2, set_by: { agent_id: null } })).toBe('set 2 days ago');
    expect(focusSince({ days: 0, set_by: { agent_id: 3, name: 'Codex' } })).toBe('set by Codex today');
  });
});

describe('topicLabel', () => {
  it('capitalises a topic and shows a project topic by its name only', () => {
    expect(topicLabel('stack')).toBe('Stack');
    expect(topicLabel('project:orbit')).toBe('Orbit');
    expect(topicLabel('Project: helio solar')).toBe('Helio solar');
    expect(topicLabel('project:')).toBe('Project:');
    expect(topicLabel(null)).toBe(null);
  });
});
