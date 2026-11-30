// Nightly R2 snapshots (worker/backups.ts) and the operator's restore from one, inside workerd with a local R2 bucket
// (Miniflare simulates the BACKUPS binding from wrangler.jsonc). The R2 lifecycle rule (expire brains/ after 30 days)
// is a bucket setting, not code: see README "Backups and restore" and docs/backups.md.
import { describe, expect, it } from 'vitest';
import { SELF, env, runInDurableObject, createScheduledController, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker, { type BrainDO, type Env } from '../index.js';
import { DoSqlDb } from '../do-sql.js';
import { backupDay, backupKey, checkDump, dumpBrain, gunzipJson, loadDump, nextBackupAt, runNightlyBackups, type BackupWritten, type BrainDump } from '../backups.js';
import { MIGRATIONS } from '../../src/migrations.js';
import { sha256 } from '../../src/tokens.js';

const BASE = 'https://app.carrybrain.com';
const PW = 'worker-test-password';
const JSON_H = { 'Content-Type': 'application/json', 'X-CarryBrain': '1' };
const ADMIN = 'test-admin-token-0123456789abcdefghijklmnop';
const SCHEDULED = Date.parse('2026-11-20T03:17:00Z');

async function session(): Promise<string> {
  const res = await SELF.fetch(`${BASE}/api/login`, { method: 'POST', headers: { ...JSON_H, 'CF-Connecting-IP': '192.0.2.55' }, body: JSON.stringify({ password: PW }) });
  expect(res.status).toBe(200);
  await res.arrayBuffer();
  return res.headers.get('set-cookie')!.split(';')[0];
}

async function api(cookie: string, method: string, path: string, body?: unknown) {
  const res = await SELF.fetch(`${BASE}/api${path}`, { method, headers: { ...JSON_H, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}

/** The admin routes, through the Worker's own fetch with the one-off secret set (or not). */
async function admin(method: string, path: string, opts: { body?: unknown; token?: string | null; secret?: string | null } = {}) {
  const e = { ...env, RESTORE_ADMIN_TOKEN: opts.secret === undefined ? ADMIN : opts.secret ?? undefined } as Env;
  const token = opts.token === undefined ? ADMIN : opts.token;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const res = await worker.fetch(new Request(`${BASE}/api/admin${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }), e);
  return { status: res.status, body: await res.json() as any };
}

/** The nightly backup, as the brain's own alarm runs it (BrainDO.alarm calls backup() for its day). */
async function runCron(scheduledTime = SCHEDULED, opts: { force?: boolean } = {}) {
  return brainStub().backup('me', backupDay(scheduledTime), opts);
}
/** The weekly cron: it only makes sure every brain has its backup alarm. */
async function runWeeklyKick() {
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController({ scheduledTime: SCHEDULED, cron: '17 3 * * SUN' }), env, ctx);
  await waitOnExecutionContext(ctx);
}

const brainStub = () => env.BRAIN.get(env.BRAIN.idFromName('me'));
const sql = <T>(fn: (db: DoSqlDb) => T) => runInDurableObject(brainStub(), (_o, state) => fn(new DoSqlDb(state.storage)));
const addFact = (db: DoSqlDb, text: string) =>
  db.prepare(`INSERT INTO facts (text, norm, topic, status, source_kind, created_at) VALUES (?, ?, 'stack', 'live', 'user', ?)`).run(text, text.toLowerCase(), new Date().toISOString());

/**
 * Storage is shared by the tests in this file, and so is the restore log with its 2-minute limit: each restore test
 * moves the brain's clock further ahead.
 */
let clockAhead = 0;
/** days > 0 also starts a new UTC day for the brain, so its next request checks in with RestoreLogDO again. */
async function moveClock(days = 0) {
  clockAhead += 10 * 60_000 + days * 86_400_000;
  const ahead = clockAhead;
  await runInDurableObject(brainStub(), (obj: BrainDO) => { obj.clock = () => new Date(Date.now() + ahead); });
}
const liveFacts = () => sql((db) => db.prepare(`SELECT text FROM facts WHERE status = 'live' ORDER BY id`).pluck().all() as string[]);

async function readBackup(key: string): Promise<BrainDump> {
  const obj = await env.BACKUPS.get(key);
  expect(obj).not.toBeNull();
  return await gunzipJson(await obj!.arrayBuffer()) as BrainDump;
}

describe('nightly R2 snapshots', () => {
  it('the cron asks the BrainDO for a raw dump and writes brains/<user>/<day>.json.gz with a manifest', async () => {
    const c = await session();
    const agent = await api(c, 'POST', '/agents', { name: 'Claude Code', kind: 'other' });
    expect(agent.status).toBe(201);
    await sql((db) => addFact(db, 'Uses pnpm'));

    await runCron();
    const key = 'brains/me/2026-11-20.json.gz';
    expect(backupKey('me', '2026-11-20')).toBe(key);
    const obj = await env.BACKUPS.head(key);
    expect(obj!.httpMetadata?.contentType).toBe('application/gzip');
    expect(obj!.customMetadata).toMatchObject({ format: '1', user_id: 'me', day: '2026-11-20' });

    const raw = new Uint8Array(await (await env.BACKUPS.get(key))!.arrayBuffer());
    expect([raw[0], raw[1]]).toEqual([0x1f, 0x8b]); // gzip
    const dump = await readBackup(key);
    expect(dump.format).toBe(1);
    const m = dump.manifest;
    expect(m.user_id).toBe('me');
    expect(m.day).toBe('2026-11-20');
    expect(Date.parse(m.created_at)).not.toBeNaN();
    expect(m.migrations.map((x) => x.name)).toEqual([...MIGRATIONS.brain, ...MIGRATIONS.durable_object].map((x) => x.name));
    expect(m.counts).toEqual({ facts: (await liveFacts()).length, skills: 0, routines: 0 });
    for (const [t, rows] of Object.entries(dump.tables)) expect(m.row_counts[t]).toBe(rows.length);

    // Raw tables: agents with their token hashes (not exportJson), the bookkeeping tables, never the internals.
    expect(Object.keys(dump.tables)).toEqual(expect.arrayContaining(['agents', 'facts', 'events', 'schema_migrations', 'do_meta']));
    expect(Object.keys(dump.tables).filter((t) => /^(sqlite_|_cf_|__|facts_fts)/.test(t))).toEqual([]);
    expect(dump.tables.agents.map((a) => a.token_hash)).toContain(sha256(agent.body.token));
    // No secret that isn't already in the database: not the token, not the password, not the session secret.
    const text = JSON.stringify(dump);
    expect(text).not.toContain(agent.body.token);
    expect(text).not.toContain(PW);
    expect(text).not.toContain(env.SESSION_SECRET!);
    // And no fake "export" event per night.
    expect(dump.tables.events.filter((e) => e.action === 'export')).toEqual([]);

    // Nothing changed: the next night is skipped (no rows read for a dump)…
    expect(await runCron(SCHEDULED + 86_400_000)).toMatchObject({ skipped: true });
    expect(await env.BACKUPS.head('brains/me/2026-11-21.json.gz')).toBeNull();
    // …until a week has passed, so the 30-day lifecycle rule never leaves a quiet brain with no file.
    await runInDurableObject(brainStub(), (obj: BrainDO) => { obj.clock = () => new Date(Date.now() + 8 * 86_400_000); });
    expect((await runCron(SCHEDULED + 8 * 86_400_000)).skipped).toBeUndefined();
    expect(await env.BACKUPS.head('brains/me/2026-11-28.json.gz')).not.toBeNull();
    await runInDurableObject(brainStub(), (obj: BrainDO) => { obj.clock = () => new Date(); });
    // A change makes the next night write again.
    await sql((db) => addFact(db, 'Uses Biome'));
    expect((await runCron(SCHEDULED + 86_400_000)).skipped).toBeUndefined();
    expect(await env.BACKUPS.head('brains/me/2026-11-21.json.gz')).not.toBeNull();
  });

  it('each brain has its own daily alarm (03:00-06:00 UTC, fixed per user); the weekly cron only checks it is set', async () => {
    await session();
    await runInDurableObject(brainStub(), async (_o, state) => { await state.storage.deleteAlarm(); });
    await runWeeklyKick();
    const at = await runInDurableObject(brainStub(), (_o, state) => state.storage.getAlarm());
    expect(at).toBe(nextBackupAt('me', Date.now()));
    const hour = new Date(at!).getUTCHours();
    expect(hour >= 3 && hour < 6).toBe(true);
    expect(nextBackupAt('me', Date.now())).toBe(nextBackupAt('me', Date.now() - 1000));
    expect(nextBackupAt('a-user', 0)).not.toBe(nextBackupAt('another-user', 0));
  });

  it('streams the dump: one row per line, manifest last, still one JSON document; a 300k-row-scale brain stays in memory', async () => {
    await session();
    await runInDurableObject(brainStub(), (_o, state) => {
      const db = new DoSqlDb(state.storage);
      db.transaction(() => { for (let i = 0; i < 3000; i++) addFact(db, `Bulk fact ${i}`); })();
    });
    const w = await runCron(SCHEDULED, { force: true });
    const text = await new Response((await env.BACKUPS.get(w.key))!.body.pipeThrough(new DecompressionStream('gzip'))).text();
    const lines = text.split('\n');
    expect(lines[0]).toBe('{"format":1,"tables":{');
    expect(lines.filter((l) => l.startsWith('{"id":')).length).toBeGreaterThan(3000);
    expect(lines.at(-2)!.startsWith('"manifest":')).toBe(true);
    const parsed = JSON.parse(text) as BrainDump;
    expect(parsed.manifest.row_counts.facts).toBe(parsed.tables.facts.length);
    expect(Object.keys(parsed.tables).indexOf('agents')).toBeLessThan(Object.keys(parsed.tables).indexOf('events'));
  });

  it('dump and load round trip: every raw table comes back exactly, and the FTS index is rebuilt', async () => {
    const c = await session();
    expect((await api(c, 'POST', '/agents', { name: 'Bot', kind: 'other' })).status).toBe(201);
    await sql((db) => { addFact(db, 'Deploys on Fridays'); addFact(db, 'Prefers tabs over spaces'); });

    await runInDurableObject(brainStub(), (_o, state) => {
      const db = new DoSqlDb(state.storage);
      const meta = { userId: 'me', day: '2026-11-20', createdAt: '2026-11-20T03:17:00.000Z', bookmark: null };
      // A runtime's own table (Miniflare adds __miniflare_do_name under wrangler dev) is neither dumped nor touched.
      db.exec('CREATE TABLE IF NOT EXISTS __runtime_internal (v TEXT)');
      db.prepare('INSERT INTO __runtime_internal (v) VALUES (?)').run('kept');
      const before = JSON.parse(JSON.stringify(dumpBrain(db, meta))) as BrainDump;
      expect(Object.keys(before.tables)).not.toContain('__runtime_internal');
      // Change everything a restore must undo.
      addFact(db, 'Added after the backup');
      db.prepare('DELETE FROM facts WHERE text = ?').run('Deploys on Fridays');
      db.prepare(`UPDATE do_meta SET value = 'x' WHERE key = 'user_id'`).run();
      db.transaction(() => loadDump(db, checkDump(before, 'me')))();
      expect(dumpBrain(db, meta)).toEqual(before);
      expect(db.prepare('SELECT v FROM __runtime_internal').pluck().all()).toEqual(['kept']);
      const hits = db.prepare(`SELECT f.text FROM facts_fts JOIN facts f ON f.id = facts_fts.rowid WHERE facts_fts MATCH 'fridays'`).pluck().all();
      expect(hits).toEqual(['Deploys on Fridays']);
    });
  });

  it('decisions, lessons and the focus survive a dump and load; a file from before 007 loads and gets plain facts', async () => {
    await session();
    await runInDurableObject(brainStub(), (_o, state) => {
      const db = new DoSqlDb(state.storage);
      const at = new Date().toISOString();
      db.prepare(`INSERT INTO facts (text, norm, topic, status, source_kind, created_at, kind, why, project) VALUES (?, ?, 'stack', 'live', 'user', ?, 'decision', ?, ?)`)
        .run('Use D1, not Postgres', 'use d1, not postgres', at, 'One less service', 'carrybrain');
      db.prepare(`UPDATE focus SET status = 'replaced' WHERE status = 'live'`).run();
      db.prepare(`INSERT INTO focus (text, status, created_at) VALUES ('Launch the beta', 'live', ?)`).run(at);
      const meta = { userId: 'me', day: '2026-11-20', createdAt: at, bookmark: null };
      const before = JSON.parse(JSON.stringify(dumpBrain(db, meta))) as BrainDump;
      expect(before.tables.focus.some((r) => r.text === 'Launch the beta')).toBe(true);
      db.prepare(`UPDATE facts SET kind = 'fact', why = NULL WHERE text = 'Use D1, not Postgres'`).run();
      db.prepare(`DELETE FROM focus`).run();
      db.transaction(() => loadDump(db, checkDump(before, 'me')))();
      expect(db.prepare(`SELECT kind, why, project FROM facts WHERE text = 'Use D1, not Postgres'`).get()).toEqual({ kind: 'decision', why: 'One less service', project: 'carrybrain' });
      expect(db.prepare(`SELECT text FROM focus WHERE status = 'live'`).pluck().get()).toBe('Launch the beta');

      // As if taken before 007: no focus table, no kind or why on facts.
      const keep = (n: string) => !n.startsWith('007_');
      const { focus: _f, ...tables } = before.tables;
      const { focus: _fc, ...row_counts } = before.manifest.row_counts;
      tables.schema_migrations = tables.schema_migrations.filter((r) => keep(r.name as string));
      tables.facts = tables.facts.map(({ kind: _k, why: _w, ...r }) => r);
      row_counts.schema_migrations = tables.schema_migrations.length;
      const older = checkDump({ ...before, tables, manifest: { ...before.manifest, row_counts, migrations: before.manifest.migrations.filter((m) => keep(m.name)) } }, 'me');
      db.transaction(() => loadDump(db, older))();
      expect(db.prepare('SELECT name FROM schema_migrations').pluck().all()).toContain('007_decisions_lessons_focus.sql');
      expect(db.prepare(`SELECT kind, why FROM facts WHERE text = 'Use D1, not Postgres'`).get()).toEqual({ kind: 'fact', why: null });
      expect(db.prepare('SELECT COUNT(*) FROM focus').pluck().get()).toBe(0);
    });
  });

  it('a file from an older schema loads at that schema, then migrates up to the current one', async () => {
    await session();
    await runInDurableObject(brainStub(), (_o, state) => {
      const db = new DoSqlDb(state.storage);
      const d = dumpBrain(db, { userId: 'me', day: '2026-11-20', createdAt: new Date().toISOString(), bookmark: null });
      // As if taken before 003_skills_routines.sql (which only adds the skills and routines tables), and so before 004.
      const old = 'name' as const;
      const keep = (n: string) => !n.startsWith('003_') && !n.startsWith('004_');
      const { skills: _s, routines: _r, brain_state: _b, topic_counts: _t, ...tables } = d.tables;
      const { skills: _sc, routines: _rc, brain_state: _bc, topic_counts: _tc, ...row_counts } = d.manifest.row_counts;
      tables.schema_migrations = tables.schema_migrations.filter((r) => keep(r[old] as string));
      // 004's columns on agents didn't exist yet either.
      tables.agents = tables.agents.map(({ brief_count: _1, sync_count: _2, refused_count: _3, last_read_at: _4, ...r }) => r);
      row_counts.schema_migrations = tables.schema_migrations.length;
      const older = checkDump({ ...d, tables, manifest: { ...d.manifest, row_counts, migrations: d.manifest.migrations.filter((m) => keep(m.name)) } }, 'me');
      db.transaction(() => loadDump(db, older))();
      const names = db.prepare('SELECT name FROM schema_migrations').pluck().all();
      expect(names).toContain('003_skills_routines.sql');
      expect(db.prepare('SELECT COUNT(*) FROM skills').pluck().get()).toBe(0);
      expect(db.prepare('SELECT COUNT(*) FROM facts').pluck().get()).toBe(d.manifest.row_counts.facts);
    });
  });

  it('refuses a file for another user, from a newer schema, or with rows missing, before changing anything', async () => {
    await session();
    await runInDurableObject(brainStub(), (_o, state) => {
      const db = new DoSqlDb(state.storage);
      const d = dumpBrain(db, { userId: 'me', day: '2026-11-20', createdAt: new Date().toISOString(), bookmark: null });
      expect(() => checkDump({ ...d, manifest: { ...d.manifest, user_id: 'bob' } }, 'me')).toThrow(/belongs to user "bob"/);
      expect(() => checkDump({ ...d, manifest: { ...d.manifest, migrations: [...d.manifest.migrations, { name: '999_future.sql', applied_at: '' }] } }, 'me')).toThrow(/newer CarryBrain/);
      expect(() => checkDump({ ...d, manifest: { ...d.manifest, row_counts: { ...d.manifest.row_counts, schema_migrations: 99 } } }, 'me')).toThrow(/manifest says/);
      expect(() => checkDump({ ...d, tables: { ...d.tables, sqlite_sequence: [] } }, 'me')).toThrow(/Bad table/);
      expect(() => checkDump({ format: 2 }, 'me')).toThrow(/format 1/);
    });
  });

  it('a user whose backup fails does not stop the others, and the run throws so it shows as failed', async () => {
    const written: string[] = [];
    const fake = {
      BRAIN: {
        idFromName: (n: string) => n as unknown as DurableObjectId,
        get: (id: DurableObjectId) => ({
          backup: async (u: string, day: string): Promise<BackupWritten> => {
            expect(u).toBe(id as unknown as string);
            if (u === 'bad') throw new Error('boom');
            written.push(`${u}/${day}`);
            return { key: backupKey(u, day), bytes: 1, tables: 1, rows: 1 };
          },
        }),
      },
    };
    const users = Array.from({ length: 30 }, (_, i) => (i === 3 ? 'bad' : `u${i}`));
    await expect(runNightlyBackups(fake, SCHEDULED, { userIds: async () => users })).rejects.toThrow(/failed for 1 of 30 users: bad \(boom\)/);
    expect(written).toHaveLength(29);
    expect(written[0]).toBe('u0/2026-11-20');
  });
});

describe('restore from an R2 file (operator route)', () => {
  it('only exists while RESTORE_ADMIN_TOKEN is set, and only answers that token in the Authorization header', async () => {
    expect((await admin('GET', '/backups', { secret: null })).status).toBe(404);
    expect((await admin('GET', '/backups', { secret: 'too-short' })).status).toBe(404);
    expect((await admin('GET', '/backups', { token: null })).status).toBe(401);
    expect((await admin('GET', '/backups', { token: ADMIN + 'x' })).status).toBe(401);
    // The deployed Worker (no secret set) has no admin route at all, and a web session or an agent token is no key.
    const c = await session();
    const res = await SELF.fetch(`${BASE}/api/admin/backups`, { headers: { ...JSON_H, cookie: c } });
    expect(res.status).toBe(404);
    await res.arrayBuffer();
    const viaQuery = await worker.fetch(new Request(`${BASE}/api/admin/backups?token=${ADMIN}`), { ...env, RESTORE_ADMIN_TOKEN: ADMIN } as Env);
    expect(viaQuery.status).toBe(401);
    await viaQuery.arrayBuffer();
    expect((await admin('GET', '/backups?user=bob')).status).toBe(404); // not in the user directory
    expect((await admin('POST', '/restore-r2', { body: { user: 'me', file: '../x' } })).status).toBe(400);
    expect((await admin('POST', '/restore-r2', { body: { user: 'me', file: '2020-01-01' } })).status).toBe(404);
  });

  it('restores a day: pre-restore copy, the log, then the same post-restore steps as PITR (tombstones, sessions, event)', async () => {
    const c = await session();
    const keep = await api(c, 'POST', '/agents', { name: 'Kept bot', kind: 'other' });
    const later = await api(c, 'POST', '/agents', { name: 'Revoked after the backup', kind: 'other' });
    const narrowed = await api(c, 'POST', '/agents', { name: 'Read-only after the backup', kind: 'other' });
    await sql((db) => addFact(db, 'Uses pnpm'));
    await moveClock();
    await runCron();
    const factsAtBackup = await liveFacts();
    expect(factsAtBackup).toContain('Uses pnpm');

    // After the backup: a revocation, a scope change, a new agent, a new fact, a sign-out.
    expect((await api(c, 'DELETE', `/agents/${later.body.agent.id}`)).status).toBe(200);
    expect((await api(c, 'PATCH', `/agents/${narrowed.body.agent.id}`, { scope: 'read' })).status).toBe(200);
    const newer = await api(c, 'POST', '/agents', { name: 'Made after the backup', kind: 'other' });
    await sql((db) => addFact(db, 'Saved after the backup'));
    const c2 = await session();
    expect((await api(c2, 'POST', '/logout', {})).status).toBe(200);
    expect((await api(c, 'GET', '/brain')).status).toBe(401); // sign-out ends every session
    const c3 = await session();

    const list = await admin('GET', '/backups');
    expect(list.status).toBe(200);
    expect(list.body.files.map((f: any) => f.file)).toContain('2026-11-20.json.gz');

    const r = await admin('POST', '/restore-r2', { body: { user: 'me', file: '2026-11-20' } });
    expect(r.body.error).toBeUndefined();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, key: 'brains/me/2026-11-20.json.gz', finished: true, counts: { facts: factsAtBackup.length } });
    expect(r.body.pre_restore_key).toMatch(/^brains\/me\/pre-restore-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json\.gz$/);
    const pre = await readBackup(r.body.pre_restore_key);
    expect(pre.manifest.counts.facts).toBe(factsAtBackup.length + 1); // the brain just before, a second way back

    // The log entry, applied by the check-in that ran right after the load.
    const log = env.RESTORE_LOG.get(env.RESTORE_LOG.idFromName('me'));
    expect(await log.latest()).toMatchObject({ id: r.body.restore.id, kind: 'restore', point: 'day:2026-11-20', state: 'applied' });

    // The data is the backup's; the security changes made after it are not rewound.
    const after = await sql((db) => ({
      facts: db.prepare(`SELECT text FROM facts WHERE status = 'live' ORDER BY id`).pluck().all(),
      agents: db.prepare('SELECT name, scope, revoked_at FROM agents ORDER BY id').all() as Array<{ name: string; scope: string; revoked_at: string | null }>,
      event: JSON.parse(db.prepare(`SELECT detail FROM events WHERE action = 'restore' ORDER BY id DESC LIMIT 1`).pluck().get() as string),
    }));
    expect(after.facts).toEqual(factsAtBackup);
    const byName = new Map(after.agents.map((a) => [a.name, a]));
    expect(byName.has('Made after the backup')).toBe(false);
    expect(byName.get('Kept bot')).toMatchObject({ scope: 'write', revoked_at: null });
    expect(byName.get('Revoked after the backup')!.revoked_at).not.toBeNull();
    expect(byName.get('Read-only after the backup')!.scope).toBe('read');
    expect(after.event.reason).toBe('Restored the brain to the backup of 2026-11-20');

    // Sessions: ended ones stay ended (the backup's older epoch would have brought c back); the newest still works.
    expect((await api(c, 'GET', '/brain')).status).toBe(401);
    expect((await api(c3, 'GET', '/brain')).status).toBe(200);

    // Agent tokens: the kept one works, the revoked one and the one made after the backup don't.
    const brief = async (token: string) => {
      const res = await SELF.fetch(`${BASE}/agent/brief`, { headers: { Authorization: `Bearer ${token}` } });
      await res.arrayBuffer();
      return res.status;
    };
    expect(await brief(keep.body.token)).toBe(200);
    expect(await brief(later.body.token)).toBe(401);
    expect(await brief(newer.body.token)).toBe(401);

    // The UI offers the undo (PITR, to the bookmark from just before the load), and the 2-minute limit holds.
    expect((await admin('POST', '/restore-r2', { body: { user: 'me', file: '2026-11-20' } })).status).toBe(429);
  });

  it('a file that fails its check changes nothing; one that fails part-way through the load is put back from the pre-restore copy', async () => {
    const c = await session();
    await sql((db) => addFact(db, 'Still here'));
    await moveClock();
    await runCron(SCHEDULED, { force: true });
    const before = await liveFacts();
    const dump = await readBackup('brains/me/2026-11-20.json.gz');
    const put = async (d: BrainDump) => env.BACKUPS.put('brains/me/2026-11-20.json.gz',
      await new Response(new Blob([JSON.stringify(d)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    const log = env.RESTORE_LOG.get(env.RESTORE_LOG.idFromName('me'));
    const entries = (await log.list(50)).length;

    // 1. A row for a column the schema doesn't have: the check (a first read of the whole file) refuses it, nothing logged.
    await put({ ...dump, tables: { ...dump.tables, facts: [{ ...dump.tables.facts[0], no_such_column: 1 }, ...dump.tables.facts.slice(1)] } });
    await sql((db) => addFact(db, 'Saved later'));
    const r1 = await admin('POST', '/restore-r2', { body: { user: 'me', file: '2026-11-20.json.gz' } });
    expect(r1.status).toBe(422);
    expect(r1.body.error).toMatch(/column this schema doesn't: no_such_column/);
    expect((await log.list(50)).length).toBe(entries);
    expect(await liveFacts()).toEqual([...before, 'Saved later']);

    // 2. A row the check can't see is bad (a status the schema refuses): the load fails part-way, after the first
    // chunks committed, and the brain is loaded back from the pre-restore copy. The log entry is marked failed.
    const bad = dump.tables.facts.map((f, i) => (i === dump.tables.facts.length - 1 ? { ...f, status: 'bogus' } : f));
    await put({ ...dump, tables: { ...dump.tables, facts: bad } });
    const r2 = await admin('POST', '/restore-r2', { body: { user: 'me', file: '2026-11-20.json.gz' } });
    expect(r2.status).toBe(500);
    expect(r2.body.error).toMatch(/rolled back; the brain is unchanged/);
    expect((await log.list(1))[0].state).toBe('failed');
    expect(await liveFacts()).toEqual([...before, 'Saved later']);
    expect((await api(c, 'GET', '/brain')).status).toBe(200);
  });

  describe('races with requests', () => {
    type Log = ReturnType<BrainDO['restoreLog']>;
    type Hooks = Partial<Record<string, (real: Log, ...args: any[]) => Promise<unknown>>>;
    /** Wraps the brain's RestoreLogDO stub: hooked methods get the real stub first; the rest pass straight through. */
    async function hookLog(hooks: Hooks) {
      await runInDurableObject(brainStub(), (obj: BrainDO) => {
        const real = obj.restoreLog;
        (obj as any).realRestoreLog ??= real;
        obj.restoreLog = (userId) => new Proxy({}, {
          get: (_t, name: string) => (name === 'then' ? undefined : (...a: unknown[]) => {
            const stub = real(userId);
            const hook = hooks[name];
            return hook ? hook(stub, ...a) : (stub as any)[name](...a);
          }),
        }) as never;
      });
    }
    async function unhookLog() {
      await runInDurableObject(brainStub(), (obj: BrainDO) => {
        const real = (obj as any).realRestoreLog;
        if (real) obj.restoreLog = real;
      });
    }
    /** A promise to wait on, opened from the outside. */
    function gate() {
      let open!: () => void;
      const p = new Promise<void>((r) => { open = r; });
      return { p, open };
    }
    const raw = async (path: string, init: RequestInit = {}) => {
      const res = await SELF.fetch(`${BASE}${path}`, init);
      return { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.json() as any };
    };
    const brief = async (token: string) => (await raw('/agent/brief', { headers: { Authorization: `Bearer ${token}` } })).status;
    const latest = () => env.RESTORE_LOG.get(env.RESTORE_LOG.idFromName('me')).latest();

    it('a revoke issued concurrently with an R2 restore stays revoked after it', async () => {
      const c = await session();
      const bot = await api(c, 'POST', '/agents', { name: 'Revoked during the restore', kind: 'other' });
      expect(bot.status).toBe(201);
      await moveClock();
      await runCron(); // the backup still has the bot live
      expect(await brief(bot.body.token)).toBe(200);

      // The revoke gets as far as writing its tombstone, and is held there until the restore is inside its section.
      const tombstoneReached = gate();
      const release = gate();
      let released = false;
      await hookLog({
        addTombstone: async (real, ...a) => { tombstoneReached.open(); await release.p; return (real as any).addTombstone(...a); },
        latest: async (real) => { if (!released) { released = true; release.open(); } return real.latest(); },
      });
      try {
        const revoke = api(c, 'DELETE', `/agents/${bot.body.agent.id}`);
        await tombstoneReached.p;
        const r = await admin('POST', '/restore-r2', { body: { user: 'me', file: '2026-11-20' } });
        expect(r.status).toBe(200);
        expect(r.body.finished).toBe(true);
        expect(released).toBe(true);
        expect((await revoke).status).toBe(200);
      } finally {
        await unhookLog();
      }
      // The restored file had the bot live; the revoke still wins, in the database and at the door.
      const row = await sql((db) => db.prepare('SELECT revoked_at FROM agents WHERE id = ?').get(bot.body.agent.id) as { revoked_at: string | null });
      expect(row.revoked_at).not.toBeNull();
      expect(await brief(bot.body.token)).toBe(401);
      expect((await api(c, 'GET', '/brain')).status).toBe(200);
    });

    it('requests during the restore window get 503 with Retry-After', async () => {
      const c = await session();
      const bot = await api(c, 'POST', '/agents', { name: 'Window bot', kind: 'other' });
      await moveClock();
      await runCron();
      await moveClock(1); // a new day: the restore's own check-in goes to RestoreLogDO, and is held there

      const reached = gate();
      const release = gate();
      let calls = 0;
      await hookLog({
        checkIn: async (real, ...a) => {
          if (++calls === 1) { reached.open(); await release.p; }
          return (real as any).checkIn(...a);
        },
      });
      try {
        const restore = admin('POST', '/restore-r2', { body: { user: 'me', file: '2026-11-20' } });
        await reached.p;
        const ui = await raw('/api/brain', { headers: { ...JSON_H, cookie: c } });
        expect(ui).toMatchObject({ status: 503, retryAfter: '5' });
        expect(await brief(bot.body.token)).toBe(503);
        const mcp = await raw('/mcp', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${bot.body.token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        expect(mcp.status).toBe(503);
        expect(mcp.retryAfter).toBe('5');
        expect(mcp.body.error.message).toMatch(/finishing a restore/);
        // Not the health check, and not the admin route: a second restore is refused, not queued behind a 503.
        expect((await raw('/healthz')).status).toBe(200);
        const second = await admin('POST', '/restore-r2', { body: { user: 'me', file: '2026-11-20' } });
        expect(second.status).toBe(409);
        // Nor the nightly backup: it would dump a brain that is being replaced.
        await expect(runInDurableObject(brainStub(), (obj: BrainDO) => obj.backup('me', '2026-11-30'))).rejects.toThrow(/being restored/);
        expect(calls).toBe(1); // no request got as far as a check-in

        release.open();
        const r = await restore;
        expect(r.status).toBe(200);
        expect(r.body.finished).toBe(true);
      } finally {
        await unhookLog();
      }
      expect((await api(c, 'GET', '/brain')).status).toBe(200);
      expect(await brief(bot.body.token)).toBe(200);
    });

    it('a stale in-flight check-in cannot mark the day checked in after a restore (the restore still applies)', async () => {
      const c = await session();
      const later = await api(c, 'POST', '/agents', { name: 'Revoked after the backup (stale race)', kind: 'other' });
      await moveClock();
      await runCron();
      expect((await api(c, 'DELETE', `/agents/${later.body.agent.id}`)).status).toBe(200);
      await moveClock(1); // a new day: the next request checks in

      // 1: a request's check-in reads RestoreLogDO before the restore (no pending entry), then is held.
      // 2: the restore's own check-in. 3, 4: the post-restore check-in fails twice. 5: it works.
      const reached = gate();
      const release = gate();
      let calls = 0;
      await hookLog({
        checkIn: async (real, ...a) => {
          const n = ++calls;
          if (n === 1) {
            const before = await (real as any).checkIn(...a);
            reached.open();
            await release.p;
            return before;
          }
          if (n === 3 || n === 4) throw new Error('RestoreLogDO is down');
          return (real as any).checkIn(...a);
        },
      });
      try {
        const stale = api(c, 'GET', '/brain');
        await reached.p;
        const r = await admin('POST', '/restore-r2', { body: { user: 'me', file: '2026-11-20' } });
        expect(r.status).toBe(200);
        expect(r.body.finished).toBe(false); // check-in 3 failed
        expect(await latest()).toMatchObject({ id: r.body.restore.id, state: 'pending' });

        // The stale check-in finishes now. It must not count: its request gets 503, nothing is marked done.
        release.open();
        expect((await stale).status).toBe(503);
        expect(await runInDurableObject(brainStub(), (obj: BrainDO) => (obj as any).checkedInDay)).toBeUndefined();
        expect(await latest()).toMatchObject({ id: r.body.restore.id, state: 'pending' });
        // Meanwhile the backup brought the revoked bot back in the database, but nothing lets it in.
        expect(await brief(later.body.token)).toBe(503); // check-in 4 fails: still 503, with Retry-After
        // The next request runs the real post-restore check-in, which applies the pending entry.
        expect((await api(c, 'GET', '/brain')).status).toBe(200);
        expect(calls).toBe(5);
      } finally {
        await unhookLog();
      }
      expect(await latest()).toMatchObject({ state: 'applied' });
      expect(await brief(later.body.token)).toBe(401);
      const row = await sql((db) => db.prepare('SELECT revoked_at FROM agents WHERE id = ?').get(later.body.agent.id) as { revoked_at: string | null });
      expect(row.revoked_at).not.toBeNull();
    });
  });
});
