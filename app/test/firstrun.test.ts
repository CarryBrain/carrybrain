// The Brain page's first run (round-11 pick 2B): which steps are done, which agent read the brain after "Try it",
// and when the first run shows instead of the normal Brain page.
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JS module from the web UI
import { TRY_PROMPT, isEmpty, setupState, showFirstRun, splitAgentName, tryItVisible } from '../web/firstrun.js';

const agent = (id: number, extra: Record<string, unknown> = {}) => ({
  id, name: `Agent ${id}`, kind: 'codex', created_at: `2026-11-30T10:0${id}:00.000Z`, revoked_at: null,
  last_seen_at: null, last_read_at: null, can_mint: 0, ...extra,
});

describe('setupState', () => {
  it('nothing yet: not signed in, nothing connected', () => {
    const s = setupState({ agents: [] });
    expect(s).toMatchObject({ signedIn: false, viaLogin: false, connected: [], read: null });
  });

  it('the login key signs the computer in but is not listed as an agent', () => {
    const s = setupState({ agents: [agent(1, { can_mint: 1, name: 'This computer' })] });
    expect(s.signedIn).toBe(true);
    expect(s.viaLogin).toBe(true);
    expect(s.connected).toEqual([]);
  });

  it('lists live agents oldest first, never revoked ones; a Connect-page key also counts as signed in', () => {
    const s = setupState({ agents: [agent(3), agent(2, { revoked_at: '2026-11-30T11:00:00.000Z' }), agent(1)] });
    expect(s.connected.map((a: any) => a.id)).toEqual([1, 3]);
    expect(s.signedIn).toBe(true);
    expect(s.viaLogin).toBe(false);
  });

  it('Try it: only a read after the prompt was copied counts, from a read, a call or a hook read', () => {
    const copiedAt = '2026-11-30T12:00:00.000Z';
    const before = agent(1, { last_read_at: '2026-11-30T11:59:00.000Z', last_seen_at: '2026-11-30T11:59:00.000Z' });
    expect(setupState({ agents: [before], copiedAt }).read).toBeNull();
    expect(setupState({ agents: [before] }).read).toBeNull(); // nothing copied yet
    const reader = agent(2, { last_read_at: '2026-11-30T12:00:05.000Z' });
    expect(setupState({ agents: [before, reader], copiedAt }).read.id).toBe(2);
    const hooks = [{ agent_id: 1, client: 'codex', first_at: copiedAt, last_at: '2026-11-30T12:00:09.000Z' }];
    expect(setupState({ agents: [before, reader], hooks, copiedAt }).read.id).toBe(1); // the newest
    // The login key's own calls (carrybrain scan) are not an agent reading.
    expect(setupState({ agents: [agent(4, { can_mint: 1, last_seen_at: '2026-11-30T12:01:00.000Z' })], copiedAt }).read).toBeNull();
  });

  it('passes the scan draft and the brain size through', () => {
    const draft = { id: 'a'.repeat(24), items: 23 };
    expect(setupState({ agents: [], draft, total: 5 })).toMatchObject({ draft, total: 5 });
  });
});

describe('showFirstRun', () => {
  it('only for an empty brain: once an agent saved something, the Brain page shows', () => {
    expect(showFirstRun({ empty: true })).toBe(true);
    expect(showFirstRun({ empty: false })).toBe(false);
  });
});

describe('helpers', () => {
  it('isEmpty: no facts, nothing to review, no handoff, skills or routines', () => {
    const base = { total: 0, needs_a_look: 0, skills_count: 0, routines_count: 0 };
    expect(isEmpty(base)).toBe(true);
    expect(isEmpty({ ...base, total: 1 })).toBe(false);
    expect(isEmpty({ ...base, needs_a_look: 2 })).toBe(false);
    expect(isEmpty({ ...base, skills_count: 1 })).toBe(false);
    expect(isEmpty(base, { active: [{ id: 1 }] })).toBe(false);
  });
  it('splitAgentName: "<Agent> on <host>" from carrybrain install', () => {
    expect(splitAgentName('Claude Code on mbp-2')).toEqual({ name: 'Claude Code', host: 'mbp-2' });
    expect(splitAgentName('Codex')).toEqual({ name: 'Codex', host: null });
    expect(splitAgentName('Work on stuff on laptop')).toEqual({ name: 'Work on stuff', host: 'laptop' });
  });
  it('the Try it prompt works on any brain', () => {
    expect(TRY_PROMPT).toBe('What do you know about me?');
  });
});

describe('tryItVisible (round 15)', () => {
  it('shows until any agent has read the brain', () => {
    expect(tryItVisible({ agents: [] })).toBe(true);
    expect(tryItVisible({})).toBe(true);
    // An agent that only saved (seen, never read) still gets the tip.
    expect(tryItVisible({ agents: [agent(1, { last_seen_at: '2026-11-30T10:00:00.000Z' })] })).toBe(true);
    expect(tryItVisible({ agents: [agent(1), agent(2, { last_read_at: '2026-11-30T10:05:00.000Z' })] })).toBe(false);
  });

  it('a session-start hook read counts as a read', () => {
    expect(tryItVisible({ agents: [agent(1)], hooks: [{ agent_id: 1, client: 'codex', last_at: '2026-11-30T10:05:00.000Z' }] })).toBe(false);
  });
});
