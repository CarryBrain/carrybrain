// A big brain for the performance tests (test/perf.test.ts on Node, worker/test/perf.test.ts in workerd): written
// straight into the tables with SQL, in one transaction, so seeding takes seconds. The default size is the hosted
// beta's worst case: 10k facts (some held, some older versions), 200 skills, 20 agents and 50k events over 60 days.
// Works on any SqlDb (better-sqlite3 or the Durable Object adapter).

import type { SqlDb } from '../src/sql.js';

export interface SeedSize { facts: number; skills: number; agents: number; events: number }
export const BIG: SeedSize = { facts: 9_900, skills: 200, agents: 20, events: 50_000 };

const TOPICS = ['stack', 'style', 'clients', 'projects', 'about me', 'billing', 'infra', 'design', 'writing', 'hiring',
  'legal', 'marketing', 'support', 'sales', 'research', 'ops', 'security', 'data', 'mobile', 'web', 'api', 'docs',
  'testing', 'release', 'finance', 'travel', 'health', 'family', 'reading', 'music'];
const WORDS = ('deploy cache queue invoice refund client report weekly monthly euro dollar react postgres redis worker ' +
  'durable object sqlite index budget quote draft review merge branch test lint format style tone brief summary ' +
  'meeting standup roadmap launch beta pricing plan seat limit export import backup restore token session cookie').split(' ');

/** A deterministic pseudo-random sequence, so every run seeds the same brain. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

export interface Seeded { agentIds: number[]; liveIds: number[]; topics: string[] }

/** Seeds an empty, migrated brain. Returns the agent ids and live fact ids. */
export function seedBrain(db: SqlDb, size: SeedSize = BIG, now = Date.now()): Seeded {
  const r = rng(42);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const DAY = 86_400_000;
  const agentIds: number[] = [];
  const liveIds: number[] = [];
  db.transaction(() => {
    const kinds = ['claude_code', 'codex', 'cursor', 'grok_bot', 'openbot', 'other'];
    for (let i = 0; i < size.agents; i++) {
      const id = Number(db.prepare(`INSERT INTO agents (name, kind, token_hash, scope, created_at, last_seen_at, first_brief_at)
        VALUES (?, ?, ?, 'write', ?, ?, ?)`).run(`Agent ${i}`, kinds[i % kinds.length], `${'0'.repeat(56)}${String(i).padStart(8, '0')}`,
        iso(60 * DAY), iso(r() * DAY), iso(59 * DAY)).lastInsertRowid);
      agentIds.push(id);
    }
    const insFact = db.prepare(`INSERT INTO facts (text, norm, topic, pinned, status, action, source_agent_id, source_kind, replaces_id, flag_reason,
      use_count, created_at, last_confirmed_at) VALUES (?, ?, ?, ?, ?, 'save', ?, 'agent', ?, ?, ?, ?, ?)`);
    const insSource = db.prepare('INSERT INTO fact_sources (fact_id, agent_id, source_kind, at) VALUES (?, ?, ?, ?)');
    let prev = 0;
    for (let i = 0; i < size.facts; i++) {
      const words = Array.from({ length: 8 + Math.floor(r() * 14) }, () => pick(WORDS));
      const text = `Fact ${i}: ${words.join(' ')}.`;
      const topic = TOPICS[Math.floor(r() ** 2 * TOPICS.length)];
      // About 3% held, 5% older versions (replaced), the rest live.
      const roll = r();
      const status = roll < 0.03 ? 'held' : roll < 0.08 ? 'replaced' : 'live';
      const at = iso((size.facts - i) * (60 * DAY / size.facts));
      const agent = pick(agentIds);
      const id = Number(insFact.run(text, text.toLowerCase(), topic, r() < 0.01 ? 1 : 0, status, agent,
        status === 'live' && prev && r() < 0.05 ? prev : null, status === 'held' ? 'Seeded hold.' : null,
        Math.floor(r() ** 4 * 40), at, at).lastInsertRowid);
      insSource.run(id, agent, 'agent', at);
      if (status === 'live') liveIds.push(id);
      prev = id;
    }
    const insSkill = db.prepare(`INSERT INTO skills (root_id, name, slug, description, body, status, source_agent_id, source_kind, created_at, went_live_at)
      VALUES (?, ?, ?, ?, ?, 'live', NULL, 'user', ?, ?)`);
    for (let i = 0; i < size.skills; i++) {
      const at = iso((size.skills - i) * DAY / 4);
      const body = Array.from({ length: 12 }, (_, n) => `${n + 1}. ${Array.from({ length: 12 }, () => pick(WORDS)).join(' ')}.`).join('\n');
      const description = `Use when the user asks about ${Array.from({ length: 30 }, () => pick(WORDS)).join(' ')}`.slice(0, 300);
      const id = Number(insSkill.run(null, `Skill ${i} ${pick(WORDS)}`, `skill-${i}`, description, body, at, at).lastInsertRowid);
      db.prepare('UPDATE skills SET root_id = ? WHERE id = ?').run(id, id);
    }
    const insEvent = db.prepare('INSERT INTO events (agent_id, action, fact_id, detail, at) VALUES (?, ?, ?, ?, ?)');
    const actions = ['read_brief', 'read_brief', 'sync', 'sync', 'sync', 'search', 'search', 'save', 'confirm', 'refused'];
    for (let i = 0; i < size.events; i++) {
      const action = pick(actions);
      const fact = action === 'save' || action === 'confirm' ? pick(liveIds) : null;
      insEvent.run(pick(agentIds), action, fact, action === 'save' ? JSON.stringify({ changes: [{ id: fact, from: null, to: 'live' }] }) : null,
        iso((size.events - i) * (60 * DAY / size.events)));
    }
  })();
  return { agentIds, liveIds, topics: TOPICS };
}
