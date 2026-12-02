import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JS module
import { dayKey, dayTitle, groupByDay, mergeReads, readsText, whoText } from '../web/historyview.js';

const agent = { id: 1, name: 'Claude Code', kind: 'claude_code' };

describe('history view helpers', () => {
  it('titles days Today, Yesterday, then a date', () => {
    const now = new Date(2026, 11, 1, 15, 0);
    expect(dayTitle(dayKey(now.toISOString()), now)).toBe('Today');
    expect(dayTitle('2026-11-30', now)).toBe('Yesterday');
    expect(dayTitle('2026-11-28', now)).toBe('28 Nov');
    expect(dayTitle('2025-11-28', now)).toBe('28 Nov 2025');
  });

  it('groups rows and reads by day, newest first', () => {
    const rows = [{ at: new Date(2026, 11, 1, 10).toISOString() }, { at: new Date(2026, 10, 30, 22).toISOString() }];
    const days = groupByDay(rows, [{ day: '2026-11-29', agent, helper: null, count: 3 }]);
    expect(days.map((d: { key: string }) => d.key)).toEqual(['2026-12-01', '2026-11-30', '2026-11-29']);
  });

  it('says reads in one line and adds up counts across pages', () => {
    const a = [{ day: '2026-12-01', agent, helper: null, count: 2 }];
    const b = [{ day: '2026-12-01', agent, helper: null, count: 12 }, { day: '2026-12-01', agent: { ...agent, id: 2, name: 'Grok Bot' }, helper: 'Researcher', count: 1 }];
    const merged = mergeReads(a, b);
    expect(readsText(merged)).toBe('Claude Code read your brain 14 times · Grok Bot · Researcher 1 time');
    expect(a[0].count).toBe(2);
  });

  it('names who did it', () => {
    expect(whoText({ who: null })).toBe('You');
    expect(whoText({ who: { name: 'Grok Bot', helper: 'Researcher' } })).toBe('Grok Bot · Researcher');
  });
});
