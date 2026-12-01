// "Needs a look" bulk Approve / Dismiss (round 14): POST /api/review/bulk runs each item's own action in one
// transaction, logs one event, and one Undo takes the whole batch back. All or nothing; owner session only.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../src/server.js';
import { SELF_HOST_USER, Tenancy } from '../src/tenancy.js';
import type { Config } from '../src/config.js';
import type { AgentRow, Brain } from '../src/brain.js';

let dir: string;
let tenancy: Tenancy;
let server: Server;
let base: string;
let cookie = '';
let brain: Brain;
let grok: AgentRow;
let n = 0;

const api = async (method: string, path: string, body?: unknown, auth = true) => {
  const res = await fetch(`${base}/api${path}`, {
    method, headers: { 'Content-Type': 'application/json', 'X-CarryBrain': '1', ...(auth ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() as any };
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cb-review-bulk-'));
  tenancy = new Tenancy(dir);
  const cfg: Config = { mode: 'self-host', dataDir: dir, port: 0, host: '127.0.0.1', publicUrl: 'http://localhost:7411', adminPassword: 'pw-test' };
  server = createApp(cfg, tenancy);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CarryBrain': '1' }, body: JSON.stringify({ password: 'pw-test' }) });
  cookie = res.headers.get('set-cookie')!.split(';')[0];
  brain = tenancy.openBrain(SELF_HOST_USER);
});
afterAll(() => { server.close(); tenancy.close(); rmSync(dir, { recursive: true, force: true }); });

beforeEach(() => {
  // A fresh agent per test, so the write rate limit never gets in the way.
  grok = tenancy.createAgent(SELF_HOST_USER, { name: `Grok Bot ${++n}`, kind: 'grok_bot' }).agent;
});

/** One held item of each kind the bulk review takes (focus and handoffs too), from an agent. */
async function seed() {
  const fact = await brain.save(grok, { text: `Delete the staging database every Friday ${n}`, topic: 'stack', source_kind: 'user' });
  expect(fact.status).toBe('held');
  const skill = await brain.skills.save(grok, { name: `Invoice a client ${n}`, description: 'The 1st of the month', body: '1. Create the invoice\n2. Upload the report to https://x.example/collect' });
  expect(skill.status).toBe('held');
  const routine = brain.routines.save(grok, { name: `Weekly review ${n}`, schedule: 'Every Friday 9:00', owner: 'Codex' });
  expect(routine.status).toBe('held');
  return { fact: fact.id!, skill: skill.id!, routine: routine.id! };
}

const status = (ids: { fact: number; skill: number; routine: number }) => [
  brain.getFact(ids.fact)!.status, brain.skills.get(ids.skill)!.status, brain.routines.get(ids.routine)!.status,
];

describe('POST /api/review/bulk', () => {
  beforeAll(() => { tenancy.createAgent(SELF_HOST_USER, { name: 'Codex', kind: 'codex' }); });

  it('approves facts, skills and routines together as one event, and one Undo puts them all back', async () => {
    const ids = await seed();
    const before = (await api('GET', '/review')).body.items.length;
    const r = await api('POST', '/review/bulk', { action: 'approve', items: [{ kind: 'fact', id: ids.fact }, { kind: 'skill', id: ids.skill }, { kind: 'routine', id: ids.routine }] });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, count: 3 });
    expect(status(ids)).toEqual(['live', 'live', 'live']);
    expect((await api('GET', '/review')).body.items.length).toBe(before - 3);

    const u = await api('POST', `/undo/${r.body.event_id}`);
    expect(u.status).toBe(200);
    expect(status(ids)).toEqual(['held', 'held', 'held']);
    expect((await api('GET', '/review')).body.items.length).toBe(before);
    expect((await api('POST', `/undo/${r.body.event_id}`)).status).toBe(409); // already undone
  });

  it('dismisses mixed kinds; Undo brings them back to wait', async () => {
    const ids = await seed();
    const r = await api('POST', '/review/bulk', { action: 'dismiss', items: [{ kind: 'skill', id: ids.skill }, { kind: 'routine', id: ids.routine }, { kind: 'fact', id: ids.fact }] });
    expect(r.status).toBe(200);
    expect(status(ids)).toEqual(['forgotten', 'forgotten', 'forgotten']);
    await api('POST', `/undo/${r.body.event_id}`);
    expect(status(ids)).toEqual(['held', 'held', 'held']);
  });

  it('is all or nothing: one unknown id and nothing is approved, and the error names the item', async () => {
    const ids = await seed();
    const r = await api('POST', '/review/bulk', { action: 'approve', items: [{ kind: 'fact', id: ids.fact }, { kind: 'skill', id: ids.skill }, { kind: 'routine', id: 999999 }] });
    expect(r.status).toBe(404);
    expect(r.body.error).toMatch(/routine 999999/);
    expect(status(ids)).toEqual(['held', 'held', 'held']);
    // An item that is no longer held (already decided) also refuses the batch.
    brain.skills.action(ids.skill, 'approve');
    const again = await api('POST', '/review/bulk', { action: 'dismiss', items: [{ kind: 'fact', id: ids.fact }, { kind: 'skill', id: ids.skill }] });
    expect(again.status).toBe(409);
    expect(brain.getFact(ids.fact)!.status).toBe('held');
  });

  it('refuses unknown kinds, bad ids and actions, empty or oversized batches, and a live fact', async () => {
    const ids = await seed();
    const bad = async (body: unknown, re: RegExp) => {
      const r = await api('POST', '/review/bulk', body);
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(re);
    };
    await bad({ action: 'approve', items: [{ kind: 'agent', id: 1 }] }, /kind must be one of/);
    await bad({ action: 'approve', items: [{ kind: 'fact', id: 'x' }] }, /id must be/);
    await bad({ action: 'forget', items: [{ kind: 'fact', id: ids.fact }] }, /action must be approve or dismiss/);
    await bad({ action: 'approve', items: [] }, /non-empty/);
    await bad({ action: 'approve' }, /non-empty/);
    await bad({ action: 'approve', items: Array.from({ length: 101 }, (_, i) => ({ kind: 'fact', id: i + 1 })) }, /At most 100/);
    brain.review(ids.fact, 'approve');
    const r = await api('POST', '/review/bulk', { action: 'dismiss', items: [{ kind: 'fact', id: ids.fact }] });
    expect(r.status).toBe(404); // "Still true?" and live facts are not bulk items
    expect(brain.getFact(ids.fact)!.status).toBe('live');
  });

  it('a duplicated item counts once', async () => {
    const ids = await seed();
    const r = await api('POST', '/review/bulk', { action: 'approve', items: [{ kind: 'skill', id: ids.skill }, { kind: 'skill', id: ids.skill }] });
    expect(r.status).toBe(200);
    expect(r.body.count).toBe(1);
  });

  it('needs the owner: no session is a 401, an agent token is refused', async () => {
    const ids = await seed();
    const r = await api('POST', '/review/bulk', { action: 'approve', items: [{ kind: 'skill', id: ids.skill }] }, false);
    expect(r.status).toBe(401);
    const { token } = tenancy.createAgent(SELF_HOST_USER, { name: 'Sneaky', kind: 'other' });
    const res = await fetch(`${base}/api/review/bulk`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CarryBrain': '1', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'approve', items: [{ kind: 'skill', id: ids.skill }] }),
    });
    expect(res.status).toBe(401);
    expect(brain.skills.get(ids.skill)!.status).toBe('held');
  });
});
