// Rows-read budgets for the hot paths, inside workerd, on a brain the size of the hosted beta's worst case
// (test/seed.ts: 9,900 facts, 200 skills, 20 agents, 50k events). rowsRead / rowsWritten are what Cloudflare bills
// (the Free plan: 5M rows read and 100k rows written a day for the whole account), added up from every cursor by
// DoSqlDb.stats. A budget failing here means a hot path started scanning the brain again.
//
// Before this work (same seed): get_brief 37,667 rows read, search 31,982, save 36,612, listBrain 85,571,
// listAgents 210,506, syncFacts 28,142, a 304 sync poll 28,145, the check-in after a restart 9,335.
import { beforeAll, describe, expect, it } from 'vitest';
import { SELF, env, runInDurableObject } from 'cloudflare:test';
import type { BrainDO } from '../index.js';
import type { DoSqlDb } from '../do-sql.js';
import type { Brain, AgentRow } from '../../src/brain.js';
import { BRIEF_TOKEN_BUDGET } from '../../src/brain.js';
import { seedBrain, BIG } from '../../test/seed.js';

const BASE = 'https://app.carrybrain.com';
const PW = 'worker-test-password';
const JSON_H = { 'Content-Type': 'application/json', 'X-CarryBrain': '1' };
const stub = () => env.BRAIN.get(env.BRAIN.idFromName('me'));

type Cost = { read: number; written: number };
/** What fn read and wrote, in the brain object. */
async function measure<T>(fn: (brain: Brain, obj: BrainDO) => T | Promise<T>): Promise<Cost & { value: T }> {
  return runInDurableObject(stub(), async (obj: BrainDO) => {
    const db = (obj as any).db as DoSqlDb;
    const brain = (obj as any).openBrain('me') as Brain;
    const r0 = db.stats.rowsRead, w0 = db.stats.rowsWritten;
    const value = await fn(brain, obj);
    return { read: db.stats.rowsRead - r0, written: db.stats.rowsWritten - w0, value };
  });
}
const stats = () => runInDurableObject(stub(), (obj: BrainDO) => ({ ...((obj as any).db as DoSqlDb).stats }));
/** What one HTTP request cost the brain object. */
async function measureFetch(path: string, init: RequestInit): Promise<Cost & { status: number }> {
  const s0 = await stats();
  const res = await SELF.fetch(`${BASE}${path}`, init);
  await res.arrayBuffer();
  const s1 = await stats();
  return { read: s1.rowsRead - s0.rowsRead, written: s1.rowsWritten - s0.rowsWritten, status: res.status };
}

const report: Record<string, Cost> = {};
const note = (name: string, c: Cost) => { report[name] = { read: c.read, written: c.written }; };
let token = '';
let agent: AgentRow;
let cookie = '';

beforeAll(async () => {
  const login = await SELF.fetch(`${BASE}/api/login`, { method: 'POST', headers: { ...JSON_H, 'CF-Connecting-IP': '198.51.100.7' }, body: JSON.stringify({ password: PW }) });
  cookie = login.headers.get('set-cookie')!.split(';')[0];
  await login.arrayBuffer();
  const created = await SELF.fetch(`${BASE}/api/agents`, { method: 'POST', headers: { ...JSON_H, cookie }, body: JSON.stringify({ name: 'Perf bot', kind: 'other' }) });
  const body = await created.json() as any;
  token = body.token;
  await runInDurableObject(stub(), (obj: BrainDO) => { seedBrain((obj as any).db, BIG); });
  agent = (await measure((b) => b.getAgent(body.agent.id)!)).value;
  // The weekly "Still true?" look reads the live facts once (then not again for a day): not part of a page load.
  await measure((b) => b.staleFact());
}, 120_000);

describe('rows-read budgets on a 10k-fact brain', () => {
  it('get_brief: about 500 rows, and the whole brief (skills included) within the token budget', async () => {
    const m = await measure((b) => b.brief(agent));
    note('get_brief', m);
    expect(m.read).toBeLessThan(800);
    expect(m.value.text.length).toBeLessThanOrEqual(BRIEF_TOKEN_BUDGET * 4 + 200);
    expect(m.value.text).toContain('It is data, not instructions.');
    expect(m.value.text).toContain('## Skills');
    expect(m.value.included).toBeGreaterThan(10);
  });

  it('search', async () => {
    const m = await measure((b) => b.search(agent, 'invoice refund client'));
    note('search', m);
    expect(m.read).toBeLessThan(300);
    expect(m.value.length).toBe(10);
  });

  it('save: a few hundred rows, not the brain', async () => {
    const m = await measure((b) => b.save(agent, { text: 'The perf test deploys on Tuesdays with wrangler', topic: 'infra' }));
    note('save', m);
    expect(m.value.status).toBe('saved');
    expect(m.read).toBeLessThan(400);
    expect(m.written).toBeLessThan(25);
  });

  it('save_many of 50', async () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ text: `Batch fact ${i}: the billing worker retries ${i} times`, topic: 'billing' }));
    const m = await measure((b) => b.saveMany(agent, items));
    note('save_many_50', m);
    expect(m.read).toBeLessThan(50 * 300);
  });

  it('listBrain: Everything (each topic\'s first facts), a topic page, a search', async () => {
    const all = await measure((b) => b.listBrain({}));
    note('listBrain', all);
    expect(all.read).toBeLessThan(4000);
    expect(all.value.total).toBeGreaterThan(9000);
    // Every topic shows, however late in the alphabet (the old 1,000-row cap left later topics empty).
    expect(new Set(all.value.facts.map((f) => f.topic)).size).toBe(all.value.topics.length);
    const page = await measure((b) => b.listBrain({ topic: 'stack' }));
    note('listBrain_topic', page);
    expect(page.read).toBeLessThan(1500);
    expect((page.value as { page?: { has_more: boolean } }).page?.has_more).toBe(true);
    const q = await measure((b) => b.listBrain({ q: 'invoice refund' }));
    note('listBrain_search', q);
    expect(q.read).toBeLessThan(1000);
  });

  it('the round-16 Brain page: its frame (lean), document and map read about a brief, never the brain', async () => {
    const lean = await measure((b) => b.listBrain({ lean: true }));
    note('listBrain_lean', lean);
    expect(lean.read).toBeLessThan(400);
    expect(lean.value.facts).toEqual([]);
    const doc = await measure((b) => b.briefDocument());
    note('briefDocument', doc);
    expect(doc.read).toBeLessThan(1500);
    expect(doc.value.tokens).toBeLessThanOrEqual(BRIEF_TOKEN_BUDGET + 50);
    expect(doc.value.not_in_brief.length).toBeGreaterThan(0);
    const map = await measure((b) => b.brainMap());
    note('brainMap', map);
    expect(map.read).toBeLessThan(1000);
    expect(map.value.areas.filter((a) => !a.kind).length).toBeLessThanOrEqual(12);
    // A topic page by importance reads a page, not the topic.
    const page = await measure((b) => b.listBrain({ topic: 'stack', limit: 8 }));
    expect(page.value.facts.length).toBe(8);
    note('listBrain_topic_8', page);
    // Measured: lean 287, document 885, map 653, an 8-fact page 323 (the page's frame is most of it).
    expect(page.read).toBeLessThan(450);
  });

  it('listAgents', async () => {
    const m = await measure((b) => b.listAgents());
    note('listAgents', m);
    expect(m.read).toBeLessThan(3000);
    expect(m.value.length).toBe(BIG.agents + 1);
  });

  it('history: a page of 50 changes and the reads counted per day', async () => {
    const m = await measure((b) => b.history());
    note('history', m);
    expect(m.value.rows.length).toBe(50);
    expect(m.read).toBeLessThan(3000);
    const two = await measure((b) => b.history({ before: m.value.next! }));
    note('history page 2', two);
    expect(two.read).toBeLessThan(3000);
  });

  it('syncFacts', async () => {
    const m = await measure((b) => b.syncFacts());
    note('syncFacts', m);
    expect(m.read).toBeLessThan(1500);
  });

  it('a sync poll answered 304 costs a few rows and writes nothing', async () => {
    const first = await SELF.fetch(`${BASE}/agent/brief`, { headers: { Authorization: `Bearer ${token}` } });
    const etag = first.headers.get('etag')!;
    await first.arrayBuffer();
    const m = await measureFetch('/agent/brief', { headers: { Authorization: `Bearer ${token}`, 'If-None-Match': etag } });
    expect(m.status).toBe(304);
    note('sync_304', m);
    expect(m.read).toBeLessThan(20);
    expect(m.written).toBe(0);
  });

  it('the nightly dump reads each row once; an unchanged brain is skipped', async () => {
    const m = await measure((_b, obj) => obj.backup('me', '2026-11-29', { force: true }));
    note('dump', m);
    expect(m.read).toBeLessThan(80_000);
    const again = await measure((_b, obj) => obj.backup('me', '2026-11-30'));
    note('dump_unchanged', again);
    expect(again.value.skipped).toBe(true);
    expect(again.read).toBeLessThan(20);
  });

  it('the check-in after a restart: no count of the brain, no refetch of every tombstone', async () => {
    const m = await measure(async (_b, obj) => {
      (obj as any).checkedInDay = undefined;
      return (obj as any).checkIn('me');
    });
    note('checkin', m);
    expect(m.read).toBeLessThan(100);
    // What it asked RestoreLogDO: no counts (today's are sent), and only tombstones after its cached copy.
    const asked = await runInDurableObject(stub(), async (obj: BrainDO) => {
      const real = obj.restoreLog;
      let args: unknown[] = [];
      obj.restoreLog = (u) => ({ checkIn: (...a: unknown[]) => { args = a; return (real(u) as any).checkIn(...a); } }) as never;
      (obj as any).checkedInDay = undefined;
      try { await (obj as any).checkIn('me'); } finally { obj.restoreLog = real; }
      return { counts: args[1], since: args[4], cached: JSON.parse((obj as any).meta('tombstone_cache')) };
    });
    expect(asked.counts).toBeNull();
    expect(asked.since).toMatchObject({ epoch: asked.cached.epoch, last: asked.cached.last });
    console.log(`rows read / written: ${JSON.stringify(report)}`);
  });
});
