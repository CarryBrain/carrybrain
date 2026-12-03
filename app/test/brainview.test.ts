// The round-16 Brain page's pure helpers (web/brainview.js): area tiles, the document's sections in the brief's
// order, the budget line, bubble sizing and packing, and the remembered view. Bounded for big brains.
import { describe, expect, it } from 'vitest';
import {
  MAX_BUBBLES, MAX_EMPTY, MAX_TILES, areaLabel, areaTiles, bubbleRadius, budgetLine, documentSections, mapBubbles, packCircles,
  portraitLine, readView, writeView,
  // @ts-expect-error plain JS module from the web UI
} from '../web/brainview.js';

const topics = (n: number) => Array.from({ length: n }, (_, i) => ({ topic: `topic ${i}`, count: 1000 - i * 10 }));

describe('area tiles', () => {
  it('"Who you are" first, then the biggest areas (decisions and lessons too), at most six; Skills and Routines always; All areas for the rest', () => {
    const t = areaTiles({ topics: [{ topic: 'stack', count: 6 }, { topic: 'about me', count: 3 }, { topic: 'projects', count: 12 }], decisions_count: 4, lessons_count: 0, skills_count: 2, routines_count: 0, routines_held: 1 });
    expect(t.areas.map((a: any) => a.label)).toEqual(['Who you are', 'Projects', 'Stack', 'Decisions']);
    expect(t.areas.find((a: any) => a.label === 'Decisions').href).toBe('#/decisions');
    expect(t.areas[1].href).toBe('#/brain/projects');
    expect(t.tools.map((x: any) => [x.label, x.count, x.held])).toEqual([['Skills', 2, 0], ['Routines', 0, 1]]);
    expect(t.more).toBeNull();
  });
  it('a brain with dozens of topics still shows six tiles and one All areas', () => {
    const t = areaTiles({ topics: topics(40), decisions_count: 300, lessons_count: 20 });
    expect(t.areas).toHaveLength(MAX_TILES);
    expect(t.more).toEqual({ count: 42 - MAX_TILES, total: 42 });
  });
});

describe('the document', () => {
  const doc = {
    focus: { text: 'Launch' }, lessons: [{ id: 2 }], lessons_title: 'Lessons', decisions: [{ id: 1 }],
    topics: [{ topic: 'about me', count: 3, in_brief: 3, facts: [{ id: 3 }] }, { topic: 'projects', count: 214, in_brief: 9, facts: [{ id: 4 }] }, { topic: 'empty', count: 1, facts: [] }],
    not_in_brief: [{ topic: 'projects', count: 205 }, { topic: 'travel', count: 12 }],
  };
  it('is in the brief\'s order: focus, lessons, decisions, then topics; topics link to their pages', () => {
    const { sections, notIn } = documentSections(doc);
    expect(sections.map((s: any) => s.key)).toEqual(['focus', 'lessons', 'decisions', 'topic:about me', 'topic:projects']);
    expect(sections[3]).toMatchObject({ title: 'Who you are', href: '#/brain/about%20me' });
    expect(sections[4]).toMatchObject({ count: 214, inBrief: 9 });
    expect(sections[1].href).toBe('#/lessons');
    // What the brief leaves out is one line per topic, never the facts.
    expect(notIn).toEqual([{ topic: 'projects', label: 'Projects', count: 205, href: '#/brain/projects' }, { topic: 'travel', label: 'Travel', count: 12, href: '#/brain/travel' }]);
  });
  it('the focus section is there even with nothing else (so it can be set)', () => {
    expect(documentSections({}).sections.map((s: any) => s.key)).toEqual(['focus']);
  });
  it('the budget line uses the real numbers and caps the bar', () => {
    expect(budgetLine({ tokens: 1180, budget_tokens: 1500, included: 40, total: 40 })).toEqual({ text: '1,180 of 1,500 tokens used', fill: 1180 / 1500, full: false });
    expect(budgetLine({ tokens: 1600, budget_tokens: 1500 }).fill).toBe(1);
    expect(budgetLine({ tokens: 1500, budget_tokens: 1500, included: 60, total: 180 })).toEqual({ text: 'Brief full · the most used facts are in, 120 more facts by search', fill: 1, full: true });
    expect(budgetLine({ tokens: 900, budget_tokens: 1500, included: 59, total: 60 }).text).toBe('Brief full · the most used facts are in, 1 more fact by search');
  });
});

describe('the map', () => {
  it('bubble radius follows the square root of the count, with a floor', () => {
    expect(bubbleRadius(100, 100)).toBe(112);
    expect(bubbleRadius(25, 100)).toBe(56); // a quarter of the facts: half the radius, a quarter of the area
    expect(bubbleRadius(1, 1000)).toBe(44);
    expect(bubbleRadius(0, 10)).toBe(44);
  });
  it('at most twelve topic bubbles, decisions and lessons, one "N more areas" and at most two empty suggestions', () => {
    const more = topics(30).slice(MAX_BUBBLES).map((t) => ({ topic: t.topic, count: t.count }));
    const b = mapBubbles({ areas: [...topics(MAX_BUBBLES).map((t) => ({ ...t, recent: false, agents: [] })), { key: 'kind:decision', kind: 'decision', topic: '', count: 50, agents: [] }], more });
    expect(b.filter((x: any) => !x.kind)).toHaveLength(MAX_BUBBLES);
    expect(b.find((x: any) => x.kind === 'decision')).toMatchObject({ label: 'Decisions', href: '#/decisions' });
    const fold = b.find((x: any) => x.kind === 'more');
    expect(fold.label).toBe(`${more.length} more areas`);
    expect(fold.areas).toHaveLength(more.length);
    expect(b.filter((x: any) => x.kind === 'empty').map((x: any) => x.label)).toEqual(['Clients', 'Goals']);
    expect(b.filter((x: any) => x.kind === 'empty').length).toBeLessThanOrEqual(MAX_EMPTY);
  });
  it('no empty suggestion for an area the brain already has', () => {
    const b = mapBubbles({ areas: [{ topic: 'clients', count: 3 }, { topic: 'goals', count: 1 }, { topic: 'about me', count: 2 }], more: [] });
    expect(b.filter((x: any) => x.kind === 'empty').map((x: any) => x.label)).toEqual(['Projects', 'Stack']);
    expect(b.find((x: any) => x.topic === 'about me').label).toBe('Who you are');
  });
  it('packs circles without overlaps, deterministically, wider than tall', () => {
    const radii = [112, 90, 80, 64, 60, 56, 50, 48, 44, 44, 44, 44, 56, 50, 50];
    const a = packCircles(radii);
    expect(packCircles(radii)).toEqual(a);
    const c = a.circles;
    for (let i = 0; i < c.length; i++) for (let j = i + 1; j < c.length; j++) {
      expect(Math.hypot(c[i].x - c[j].x, c[i].y - c[j].y)).toBeGreaterThanOrEqual(c[i].r + c[j].r + 10 - 1e-6);
    }
    expect(a.box.width).toBeGreaterThan(a.box.height);
    expect(c.map((x: any) => x.r)).toEqual(radii);
  });
});

describe('small helpers', () => {
  it('labels, the portrait line and the remembered view (storage may be off)', () => {
    expect(areaLabel('about me')).toBe('Who you are');
    expect(areaLabel('project:orbit')).toBe('Orbit');
    expect(portraitLine({ set_by: { agent_id: 3, name: 'Grok Bot' }, created_at: 'x' }, () => '1 hour ago')).toBe('Written by Grok Bot · updated 1 hour ago');
    expect(portraitLine({ set_by: { agent_id: null, name: 'You' }, created_at: 'x' }, () => 'today')).toBe('Written by you · updated today');
    const mem = new Map<string, string>();
    const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } };
    expect(readView(store)).toBe('document');
    writeView(store, 'map');
    expect(readView(store)).toBe('map');
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(readView(broken)).toBe('document');
    expect(() => writeView(broken, 'map')).not.toThrow();
    expect(readView(null)).toBe('document');
  });
});
