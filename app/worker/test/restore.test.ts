// "Restore a day" on Workers (worker/restore.ts). Point-in-time recovery does not run in workerd locally ("a durable log
// of data changes is not stored locally"), so:
//   - without a mock, every restore route must answer 501 with the local-dev message;
//   - the rest swaps a mock Pitr and abort hook into the BrainDO instance. The mock can't rewind storage, so the tests
//     check the calls, the RestoreLogDO log, the Worker front's handling of the abort, and what the restarted object
//     does (the "restore" event, re-revoked tokens), with abortAllDurableObjects() standing in for the restart.
import { describe, expect, it } from 'vitest';
import { SELF, env, runInDurableObject, abortAllDurableObjects } from 'cloudflare:test';
import { DoSqlDb } from '../do-sql.js';
import { LOCAL_DEV_MESSAGE, countsFor, keepSessionsEnded, sessionEpoch, type Pitr } from '../restore.js';
import { sha256 } from '../../src/tokens.js';
import type { BrainDO } from '../index.js';

const BASE = 'https://app.carrybrain.com';
const PW = 'worker-test-password';
const JSON_H = { 'Content-Type': 'application/json', 'X-CarryBrain': '1' };
const DAY = 86_400_000;

async function session(): Promise<string> {
  const res = await SELF.fetch(`${BASE}/api/login`, { method: 'POST', headers: { ...JSON_H, 'CF-Connecting-IP': '192.0.2.44' }, body: JSON.stringify({ password: PW }) });
  expect(res.status).toBe(200);
  await res.arrayBuffer();
  return res.headers.get('set-cookie')!.split(';')[0];
}

async function api(cookie: string, method: string, path: string, body?: unknown, headers: Record<string, string> = JSON_H) {
  const res = await SELF.fetch(`${BASE}/api${path}`, { method, headers: { ...headers, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any, headers: res.headers };
}

const brainStub = () => env.BRAIN.get(env.BRAIN.idFromName('me'));
const logStub = () => env.RESTORE_LOG.get(env.RESTORE_LOG.idFromName('me'));

/** A stand-in for ctx.storage's PITR calls. */
class MockPitr implements Pitr {
  n = 0;
  restoredTo: string[] = [];
  failNext = false;
  async getCurrentBookmark() { return `current-${++this.n}`; }
  async getBookmarkForTime(t: number | Date) { return `at-${new Date(t).toISOString()}`; }
  async onNextSessionRestoreBookmark(b: string) {
    if (this.failNext) { this.failNext = false; throw new Error('PITR said no'); }
    this.restoredTo.push(b);
    return `before-${this.restoredTo.length}`;
  }
}

/** Puts the mock, a moved clock and a fake abort (an ordinary throw, as a real abort cuts the request) into the live object. */
async function install(pitr: MockPitr, clock: () => Date) {
  await runInDurableObject(brainStub(), (obj: BrainDO) => {
    obj.pitr = pitr;
    obj.clock = clock;
    obj.abortHook = (reason) => { throw new Error(reason); };
  });
}

const sql = <T>(fn: (db: DoSqlDb) => T) => runInDurableObject(brainStub(), (_o, state) => fn(new DoSqlDb(state.storage)));

describe('restore on Workers', () => {
  it('local dev: no PITR, so a clear 501 (not a crash)', async () => {
    const c = await session();
    const list = await api(c, 'GET', '/restore-points');
    expect(list.status).toBe(501);
    expect(list.body.error).toBe(LOCAL_DEV_MESSAGE);
    expect((await api(c, 'POST', '/restore', { point: 'day:2026-11-20' })).status).toBe(501);
    expect((await api(c, 'POST', '/restore/undo', {})).status).toBe(501);
  });

  it('a brand-new brain (PITR has no history yet) lists just "now", not a 500', async () => {
    // Seen live on a new account: getBookmarkForTime throws "This database has no history." and, minutes later,
    // "Requested time is before this database existed." The restore banner asks on every page load.
    const c = await session();
    const pitr = new MockPitr();
    let message = 'This database has no history.';
    pitr.getBookmarkForTime = async () => { throw new Error(message); };
    await install(pitr, () => new Date());
    for (const m of ['This database has no history.', 'Requested time is before this database existed.']) {
      message = m;
      const list = await api(c, 'GET', '/restore-points');
      expect(list.status).toBe(200);
      expect(list.body.points.map((p: any) => p.id)).toEqual(['now']);
    }
    expect((await api(c, 'POST', '/restore', { point: 'day:2020-01-01' })).status).toBe(404);
  });

  it('owner session and the X-CarryBrain header, as on other routes', async () => {
    expect((await api('', 'GET', '/restore-points')).status).toBe(401);
    expect((await api('', 'POST', '/restore', { point: 'day:2026-11-20' })).status).toBe(401);
    const c = await session();
    expect((await api(c, 'POST', '/restore', { point: 'day:2026-11-20' }, { 'Content-Type': 'application/json' })).status).toBe(403);
    expect((await api(c, 'POST', '/restore/undo', {}, { 'Content-Type': 'application/json' })).status).toBe(403);
    // An agent token never reaches these routes (they are /api only, session only).
    const res = await SELF.fetch(`${BASE}/agent/restore`, { method: 'POST', headers: { Authorization: 'Bearer cb_me_' + 'x'.repeat(40) } });
    expect(res.status).toBe(401);
    await res.arrayBuffer();
  });

  it('lists, restores (abort -> 200 restoring), applies after restart, rate-limits, undoes', async () => {
    const c = await session();
    const pitr = new MockPitr();
    let now = new Date(Date.now() + 5 * DAY); // the brain was made today, so days 1-5 from now have points
    await install(pitr, () => now);

    // Something to count, and a token revoked before the restore.
    await sql((db) => {
      for (const t of ['Uses pnpm', 'Deploys on Fridays']) {
        db.prepare(`INSERT INTO facts (text, norm, topic, status, source_kind, created_at) VALUES (?, ?, 'stack', 'live', 'user', ?)`).run(t, t.toLowerCase(), new Date().toISOString());
      }
    });
    const agent = await api(c, 'POST', '/agents', { name: 'Old bot', kind: 'other' });
    expect(agent.status).toBe(201);
    expect((await api(c, 'DELETE', `/agents/${agent.body.agent.id}`)).status).toBe(200);

    const list = await api(c, 'GET', '/restore-points');
    expect(list.status).toBe(200);
    expect(list.body.method).toBe('pitr');
    expect(list.body.undo).toBeNull();
    const [first, ...days] = list.body.points;
    expect(first).toMatchObject({ id: 'now', kind: 'now', label: 'Now', counts: { facts: 2, skills: 0, routines: 0 } });
    expect(days.length).toBeGreaterThanOrEqual(4);
    expect(days.length).toBeLessThanOrEqual(6);
    for (const p of days) {
      expect(p.id).toMatch(/^day:\d{4}-\d{2}-\d{2}$/);
      expect(p.at).toMatch(/T03:00:00\.000Z$/);
      expect(p.label).toMatch(/^\d{1,2} [A-Z][a-z]{2} \d{4}, 03:00 UTC$/);
    }
    // Counts come from RestoreLogDO's daily_stats (no read-only view of a bookmark): recorded before this request.
    expect(days[0].counts).toEqual({ facts: 2, skills: 0, routines: 0 });

    // Unknown day, "now" and junk are refused before anything is scheduled.
    expect((await api(c, 'POST', '/restore', { point: 'day:2020-01-01' })).status).toBe(404);
    expect((await api(c, 'POST', '/restore', { point: 'now' })).status).toBe(400);
    expect((await api(c, 'POST', '/restore', { point: '../../x' })).status).toBe(400);
    expect((await api(c, 'POST', '/restore', {})).status).toBe(400);
    expect(pitr.restoredTo).toEqual([]);

    // Restore: onNextSessionRestoreBookmark, then the abort; the Worker front answers 200 "restoring".
    const target = days[1];
    const r = await api(c, 'POST', '/restore', { point: target.id });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'restoring', reload: true });
    expect(pitr.restoredTo).toEqual([`at-${target.at}`]);
    const logged = await logStub().latest();
    expect(logged).toMatchObject({ kind: 'restore', point: target.id, state: 'pending', undo_bookmark: 'before-1', counts_before: { facts: 2, skills: 0, routines: 0 } });
    expect(logged!.revoked).toHaveLength(1);

    // One restore every 2 minutes (the log is in RestoreLogDO, which the restore doesn't rewind).
    const again = await api(c, 'POST', '/restore', { point: days[2].id });
    expect(again.status).toBe(429);
    expect(Number(again.headers.get('retry-after'))).toBeGreaterThan(0);

    // The restart. Pretend PITR rewound the revocation, then let the restored object take its first request.
    await sql((db) => db.prepare('UPDATE agents SET revoked_at = NULL').run());
    await abortAllDurableObjects();
    await install(pitr, () => now);
    expect((await api(c, 'GET', '/brain')).status).toBe(200);
    expect(await logStub().get(logged!.id)).toMatchObject({ state: 'applied' });
    const after = await sql((db) => ({
      revoked: db.prepare('SELECT COUNT(*) FROM agents WHERE revoked_at IS NOT NULL').pluck().get(),
      event: db.prepare(`SELECT detail FROM events WHERE action = 'restore' ORDER BY id DESC LIMIT 1`).pluck().get() as string,
    }));
    expect(after.revoked).toBe(1); // a token revoked before the restore stays revoked
    expect(JSON.parse(after.event).reason).toBe(`Restored the brain to ${target.label}`);

    // The list now offers the undo and the "before restore" point.
    now = new Date(now.getTime() + 3 * 60_000);
    const list2 = (await api(c, 'GET', '/restore-points')).body;
    expect(list2.undo).toMatchObject({ id: logged!.id, kind: 'restore', point: target.id });
    expect(Date.parse(list2.undo.undo_until) - Date.parse(list2.undo.at)).toBeGreaterThanOrEqual(DAY);
    expect(list2.points.find((p: any) => p.id === `pre:${logged!.id}`)).toMatchObject({ kind: 'before_restore', counts: { facts: 2, skills: 0, routines: 0 } });

    // Undo: to the bookmark onNextSessionRestoreBookmark gave for "just before".
    const u = await api(c, 'POST', '/restore/undo', {});
    expect(u.status).toBe(200);
    expect(u.body.status).toBe('restoring');
    expect(pitr.restoredTo.at(-1)).toBe('before-1');
    await abortAllDurableObjects();
    await install(pitr, () => now);
    expect((await api(c, 'GET', '/brain')).status).toBe(200);
    expect((await logStub().get(logged!.id))!.undone_at).not.toBeNull();
    const undoEntry = (await logStub().latest())!;
    expect(undoEntry).toMatchObject({ kind: 'undo', state: 'applied', undoes: logged!.id });

    // A PITR failure is a 500, marked failed in the log, and doesn't count against the rate limit.
    now = new Date(now.getTime() + 3 * 60_000);
    pitr.failNext = true;
    expect((await api(c, 'POST', '/restore', { point: days[2].id })).status).toBe(500);
    expect((await logStub().list(1))[0].state).toBe('failed');
    expect((await api(c, 'POST', '/restore', { point: days[2].id })).status).toBe(200);
    await abortAllDurableObjects();
  });

  it('fails closed: a failing check-in answers 503 (UI and MCP) until it works, then the restore is finished first', async () => {
    const c = await session();
    const pitr = new MockPitr();
    let now = new Date(Date.now() + 20 * DAY);
    await install(pitr, () => now);
    const add = async (name: string, scope = 'write') => (await api(c, 'POST', '/agents', { name, kind: 'other', scope })).body as { agent: { id: number }; token: string };
    const revokedBot = await add('Revoked bot');
    const narrowedBot = await add('Narrowed bot');
    const keptBot = await add('Kept bot');
    expect((await api(c, 'DELETE', `/agents/${revokedBot.agent.id}`)).status).toBe(200);
    expect((await api(c, 'PATCH', `/agents/${narrowedBot.agent.id}`, { scope: 'read' })).status).toBe(200);

    const days = (await api(c, 'GET', '/restore-points')).body.points.filter((p: any) => p.kind === 'day');
    expect((await api(c, 'POST', '/restore', { point: days[0].id })).status).toBe(200);
    const logged = (await logStub().latest())!;
    expect(logged.state).toBe('pending');
    const snap = new Map(logged.agents!.map((a) => [a.token_hash, a]));
    expect(logged.agents!.length).toBeGreaterThanOrEqual(3);
    expect([...snap.values()].filter((a) => a.revoked_at).length).toBeGreaterThanOrEqual(1);

    // The restart. Pretend PITR rewound the agents to the restored day: the revoked one live again, the read-only one
    // write again, plus an agent no tombstone names (it keeps its row: the tombstones are the source of truth).
    const sessionEpochBefore = logged.session_epoch;
    await sql((db) => {
      db.prepare('UPDATE agents SET revoked_at = NULL WHERE id = ?').run(revokedBot.agent.id);
      db.prepare(`UPDATE agents SET scope = 'write' WHERE id = ?`).run(narrowedBot.agent.id);
      db.prepare(`INSERT INTO agents (name, kind, token_hash, scope, created_at) VALUES ('Unknown', 'other', ?, 'write', ?)`).run('f'.repeat(64), new Date().toISOString());
    });
    await abortAllDurableObjects();
    await install(pitr, () => now);
    let failing = true;
    await runInDurableObject(brainStub(), (obj: BrainDO) => {
      const real = obj.restoreLog;
      obj.restoreLog = (userId) => (failing ? { checkIn: async () => { throw new Error('RestoreLogDO is down'); } } as never : real(userId));
    });

    const mcpList = (token: string) => SELF.fetch(`${BASE}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const brief = async (token: string) => { const r = await SELF.fetch(`${BASE}/agent/brief`, { headers: { Authorization: `Bearer ${token}` } }); await r.arrayBuffer(); return r.status; };

    // While the check-in fails: nothing is authenticated, not even the token PITR brought back to life.
    for (let i = 0; i < 2; i++) { // retried (and still failing) on each request
      const ui = await api(c, 'GET', '/brain');
      expect(ui.status).toBe(503);
      expect(ui.headers.get('retry-after')).toBe('5');
      const m = await mcpList(revokedBot.token);
      expect(m.status).toBe(503);
      expect(m.headers.get('retry-after')).toBe('5');
      expect((await m.json() as any).error.code).toBe(-32000);
      expect(await brief(keptBot.token)).toBe(503);
    }
    expect((await logStub().get(logged.id))!.state).toBe('pending');
    expect((await SELF.fetch(`${BASE}/healthz`)).status).toBe(200);

    // It works again: the first request finishes the restore before anything is authenticated.
    failing = false;
    expect(await brief(revokedBot.token)).toBe(401); // revoked stays revoked
    expect((await logStub().get(logged.id))!.state).toBe('applied');
    expect(await brief(keptBot.token)).toBe(200);
    const m = await mcpList(keptBot.token);
    expect(m.status).toBe(200);
    await m.arrayBuffer();
    expect((await api(c, 'GET', '/brain')).status).toBe(200); // the session that asked for the restore still works
    const after = await sql((db) => ({
      agents: db.prepare('SELECT id, name, scope, revoked_at FROM agents').all() as Array<{ id: number; name: string; scope: string; revoked_at: string | null }>,
      epoch: sessionEpoch(db),
    }));
    const byId = new Map(after.agents.map((a) => [a.id, a]));
    expect(byId.get(revokedBot.agent.id)!.revoked_at).not.toBeNull();
    expect(byId.get(narrowedBot.agent.id)).toMatchObject({ scope: 'read', revoked_at: null }); // write -> read before the restore stays read
    expect(byId.get(keptBot.agent.id)).toMatchObject({ scope: 'write', revoked_at: null });
    expect(after.agents.find((a) => a.name === 'Unknown')!.revoked_at).toBeNull();
    expect(after.epoch).toBeGreaterThanOrEqual(sessionEpochBefore);
    // Read-only means read-only: the narrowed agent can't write through file sync.
    const pull = await SELF.fetch(`${BASE}/agent/pull`, { method: 'POST', headers: { Authorization: `Bearer ${narrowedBot.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ items: ['Uses pnpm'] }) });
    expect(pull.status).toBe(403);
    await pull.arrayBuffer();

    // Undo: the entry records the agents as they are now (for the record only; no merge with older snapshots).
    now = new Date(now.getTime() + 3 * 60_000);
    expect((await api(c, 'POST', '/restore/undo', {})).status).toBe(200);
    const undo = (await logStub().latest())!;
    expect(undo.kind).toBe('undo');
    expect(new Set(undo.agents!.map((a) => a.token_hash))).toEqual(new Set([...snap.keys(), 'f'.repeat(64)]));
    await abortAllDurableObjects();
  });

  describe('security tombstones (RestoreLogDO, which PITR never rewinds)', () => {
    type Bot = { agent: { id: number }; token: string };
    const brief = async (token: string) => { const r = await SELF.fetch(`${BASE}/agent/brief`, { headers: { Authorization: `Bearer ${token}` } }); const b = await r.json() as any; return { status: r.status, scope: b?.agent?.scope }; };
    const kinds = async (token: string) => (await logStub().tombstones()).filter((t) => t.token_hash === sha256(token)).map((t) => t.kind);
    const row = (id: number) => sql((db) => db.prepare('SELECT scope, revoked_at FROM agents WHERE id = ?').get(id) as { scope: string; revoked_at: string | null });
    /** A restore (or undo) as far as the mock can go: schedule it, pretend PITR rewound `rewind`, restart, first request. */
    async function restart(pitr: MockPitr, clock: () => Date, c: string, rewind: (db: DoSqlDb) => void) {
      await sql(rewind);
      await abortAllDurableObjects();
      await install(pitr, clock);
      expect((await api(c, 'GET', '/brain')).status).toBe(200);
      expect((await logStub().latest())!.state).toBe('applied');
    }
    async function setup(offsetDays: number) {
      const c = await session();
      const pitr = new MockPitr();
      const t = { now: new Date(Date.now() + offsetDays * DAY) };
      const clock = () => t.now;
      await install(pitr, clock);
      const add = async (name: string) => (await api(c, 'POST', '/agents', { name, kind: 'other' })).body as Bot;
      const later = () => { t.now = new Date(t.now.getTime() + 3 * 60_000); };
      const days = async () => (await api(c, 'GET', '/restore-points')).body.points.filter((p: any) => p.kind === 'day');
      return { c, pitr, clock, add, later, days };
    }

    it('revoke after restore A, then undo restore A: the token stays revoked', async () => {
      const { c, pitr, clock, add, later, days } = await setup(40);
      const bot = await add('Bot A');
      expect((await api(c, 'POST', '/restore', { point: (await days())[0].id })).status).toBe(200);
      await restart(pitr, clock, c, () => {});
      expect((await api(c, 'DELETE', `/agents/${bot.agent.id}`)).status).toBe(200); // after restore A's snapshot
      expect(await kinds(bot.token)).toEqual(['revoked']);
      later();
      expect((await api(c, 'POST', '/restore/undo', {})).status).toBe(200);
      // PITR goes back to just before A: the bot was live there.
      await restart(pitr, clock, c, (db) => db.prepare('UPDATE agents SET revoked_at = NULL WHERE id = ?').run(bot.agent.id));
      expect((await row(bot.agent.id)).revoked_at).not.toBeNull();
      expect((await brief(bot.token)).status).toBe(401);
      await abortAllDurableObjects();
    });

    it('read-only set after a snapshot, then a restore to before it: it stays read; write_granted after it: write', async () => {
      const { c, pitr, clock, add, later, days } = await setup(50);
      const bot = await add('Bot B');
      expect((await api(c, 'POST', '/restore', { point: (await days())[0].id })).status).toBe(200);
      await restart(pitr, clock, c, () => {});
      expect((await api(c, 'PATCH', `/agents/${bot.agent.id}`, { scope: 'read' })).status).toBe(200);
      expect((await brief(bot.token)).scope).toBe('read');
      later();
      expect((await api(c, 'POST', '/restore', { point: `pre:${(await logStub().latest())!.id}` })).status).toBe(200);
      await restart(pitr, clock, c, (db) => db.prepare(`UPDATE agents SET scope = 'write' WHERE id = ?`).run(bot.agent.id));
      expect((await row(bot.agent.id)).scope).toBe('read');
      expect((await brief(bot.token)).scope).toBe('read');

      // The owner grants write again (write_granted after read_only): a restore keeps it write.
      expect((await api(c, 'PATCH', `/agents/${bot.agent.id}`, { scope: 'write' })).status).toBe(200);
      expect(await kinds(bot.token)).toEqual(['read_only', 'write_granted']);
      later();
      expect((await api(c, 'POST', '/restore', { point: (await days())[0].id })).status).toBe(200);
      await restart(pitr, clock, c, () => {});
      expect((await row(bot.agent.id)).scope).toBe('write');
      expect((await brief(bot.token)).scope).toBe('write');
      // Never wider than the restored row: a row PITR brings back as read stays read.
      later();
      expect((await api(c, 'POST', '/restore', { point: (await days())[0].id })).status).toBe(200);
      await restart(pitr, clock, c, (db) => db.prepare(`UPDATE agents SET scope = 'read' WHERE id = ?`).run(bot.agent.id));
      expect((await row(bot.agent.id)).scope).toBe('read');
      await abortAllDurableObjects();
    });

    it('revoke is final, even against a later write_granted', async () => {
      const { c, pitr, clock, add, days } = await setup(60);
      const bot = await add('Bot C');
      expect((await api(c, 'DELETE', `/agents/${bot.agent.id}`)).status).toBe(200);
      expect((await api(c, 'PATCH', `/agents/${bot.agent.id}`, { scope: 'write' })).status).toBe(200);
      expect(await kinds(bot.token)).toEqual(['revoked', 'write_granted']);
      expect((await api(c, 'POST', '/restore', { point: (await days())[0].id })).status).toBe(200);
      await restart(pitr, clock, c, (db) => db.prepare('UPDATE agents SET revoked_at = NULL WHERE id = ?').run(bot.agent.id));
      expect((await row(bot.agent.id)).revoked_at).not.toBeNull();
      expect((await brief(bot.token)).status).toBe(401);
      await abortAllDurableObjects();
    });

    it('the authentication cache rejects a tombstoned token even if the brain row says active', async () => {
      const { c, add } = await setup(70);
      const bot = await add('Bot D');
      expect((await brief(bot.token)).status).toBe(200);
      expect((await api(c, 'DELETE', `/agents/${bot.agent.id}`)).status).toBe(200);
      await sql((db) => db.prepare('UPDATE agents SET revoked_at = NULL WHERE id = ?').run(bot.agent.id));
      expect((await row(bot.agent.id)).revoked_at).toBeNull();
      expect((await brief(bot.token)).status).toBe(401); // cached on the revoke
      // And loaded from RestoreLogDO at check-in, after a restart.
      await abortAllDurableObjects();
      await sql((db) => db.prepare('UPDATE agents SET revoked_at = NULL WHERE id = ?').run(bot.agent.id));
      expect((await brief(bot.token)).status).toBe(401);
      await abortAllDurableObjects();
    });

    it('a failed tombstone write fails the revoke and the scope change (503), and changes nothing', async () => {
      const { c, add } = await setup(80);
      const bot = await add('Bot E');
      await runInDurableObject(brainStub(), (obj: BrainDO) => {
        const real = obj.restoreLog;
        obj.restoreLog = (userId) => ({
          checkIn: (...a: Parameters<ReturnType<typeof real>['checkIn']>) => real(userId).checkIn(...a),
          addTombstone: async () => { throw new Error('RestoreLogDO is down'); },
        }) as never;
      });
      const del = await api(c, 'DELETE', `/agents/${bot.agent.id}`);
      expect(del.status).toBe(503);
      expect(del.headers.get('retry-after')).toBe('5');
      expect((await api(c, 'PATCH', `/agents/${bot.agent.id}`, { scope: 'read' })).status).toBe(503);
      expect(await row(bot.agent.id)).toEqual({ scope: 'write', revoked_at: null });
      expect(await kinds(bot.token)).toEqual([]);
      expect(await brief(bot.token)).toEqual({ status: 200, scope: 'write' });
      await abortAllDurableObjects();
    });

    it('backfill: the first check-in with the log writes tombstones for every revoked and read-scope agent', async () => {
      const { c, add } = await setup(90);
      const revoked = await add('Bot F revoked');
      const reader = await add('Bot F reader');
      const writer = await add('Bot F writer');
      // State from before the log existed: changed in the brain only, and the backfill marker cleared.
      await sql((db) => {
        db.prepare('UPDATE agents SET revoked_at = ? WHERE id = ?').run(new Date().toISOString(), revoked.agent.id);
        db.prepare(`UPDATE agents SET scope = 'read' WHERE id = ?`).run(reader.agent.id);
      });
      await runInDurableObject(logStub(), (_o, state) => { new DoSqlDb(state.storage).prepare('DELETE FROM restore_log_meta').run(); });
      await abortAllDurableObjects(); // the next start checks in
      expect((await api(c, 'GET', '/brain')).status).toBe(200);
      expect(await kinds(revoked.token)).toEqual(['revoked']);
      expect(await kinds(reader.token)).toEqual(['read_only']);
      expect(await kinds(writer.token)).toEqual([]);
      // Now the brain row alone can't bring the revoked one back.
      await sql((db) => db.prepare('UPDATE agents SET revoked_at = NULL WHERE id = ?').run(revoked.agent.id));
      expect((await brief(revoked.token)).status).toBe(401);
      await abortAllDurableObjects();
    });
  });

  it('a restore never brings back sessions a sign-out ended: the epoch goes back up to its pre-restore value', async () => {
    await session(); // makes sure the brain object exists
    await sql((db) => {
      db.prepare(`INSERT INTO do_meta (key, value) VALUES ('session_epoch', '2') ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
      keepSessionsEnded(db, 7); // PITR rewound it to 2; it was 7 just before the restore
      expect(sessionEpoch(db)).toBe(7);
      keepSessionsEnded(db, 3); // never lowers it
      expect(sessionEpoch(db)).toBe(7);
      db.prepare(`DELETE FROM do_meta WHERE key = 'session_epoch'`).run();
    });
  });

  it('counts for a day: the first row on or after it, unknown before rows were recorded', () => {
    const stats = [
      { day: '2026-11-20', facts: 10, skills: 1, routines: 0 },
      { day: '2026-11-23', facts: 14, skills: 2, routines: 1 },
    ];
    expect(countsFor(stats, '2026-11-19')).toBeUndefined();
    expect(countsFor(stats, '2026-11-20')).toEqual({ facts: 10, skills: 1, routines: 0 });
    expect(countsFor(stats, '2026-11-21')).toEqual({ facts: 14, skills: 2, routines: 1 });
    expect(countsFor(stats, '2026-11-24')).toBeUndefined();
    expect(countsFor([], '2026-11-24')).toBeUndefined();
  });
});
