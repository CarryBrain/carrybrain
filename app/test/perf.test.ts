// Timing of the hot paths on Node (better-sqlite3), on a brain the size of the hosted beta's worst case (test/seed.ts).
// The rows-read budgets are in worker/test/perf.test.ts (workerd reports rows read; better-sqlite3 doesn't).
// The ceilings here are loose on purpose (CI machines vary): they catch a path that went back to scanning everything.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Tenancy } from '../src/tenancy.js';
import type { AgentRow, Brain } from '../src/brain.js';
import { BIG, seedBrain } from './seed.js';

let dir: string;
let t: Tenancy;
let brain: Brain;
let agent: AgentRow;
const times: Record<string, number> = {};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cb-perf-'));
  t = new Tenancy(dir);
  brain = t.openBrain('me');
  agent = t.createAgent('me', { name: 'Perf bot', kind: 'other' }).agent;
  seedBrain(brain.db, BIG);
}, 120_000);
afterAll(() => {
  console.log(`node timings (ms, median of 5): ${JSON.stringify(times)}`);
  t.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Median of n runs, in ms. */
async function time(name: string, fn: () => unknown, n = 5): Promise<number> {
  const runs: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    await fn();
    runs.push(performance.now() - t0);
  }
  const median = runs.sort((a, b) => a - b)[Math.floor(n / 2)];
  times[name] = Math.round(median * 10) / 10;
  return median;
}

describe('hot paths on a 10k-fact brain (Node)', () => {
  it('get_brief, search, save, listBrain, listAgents, syncFacts stay fast', async () => {
    expect(await time('get_brief', () => brain.brief(agent))).toBeLessThan(100);
    expect(await time('search', () => brain.search(agent, 'invoice refund client'))).toBeLessThan(100);
    let n = 0;
    expect(await time('save', () => brain.save(agent, { text: `Perf save number ${n++} deploys with wrangler`, topic: 'infra' }))).toBeLessThan(100);
    expect(await time('listBrain', () => brain.listBrain({}))).toBeLessThan(200);
    expect(await time('listBrain_topic', () => brain.listBrain({ topic: 'stack' }))).toBeLessThan(200);
    expect(await time('listAgents', () => brain.listAgents())).toBeLessThan(100);
    expect(await time('syncFacts', () => brain.syncFacts())).toBeLessThan(100);
  }, 120_000);
});
