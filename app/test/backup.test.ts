// Node snapshots and "Restore a day" (src/backup.ts), and the REST routes on the Node server.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { NodeBackups } from '../src/backup.js';
import { Tenancy } from '../src/tenancy.js';
import { createApp } from '../src/server.js';
import { agentSecurity, parsePointId, resolveTombstones, utcDailyPoints, utcSnapshotDay, RESTORE_DAYS } from '../src/restore.js';
import type { Config } from '../src/config.js';

const DAY = 86_400_000;
let dir: string;
let tenancy: Tenancy;
let backups: NodeBackups;
let now: Date;

const addFacts = (...texts: string[]) => {
  const db = tenancy.openBrain('me').db;
  for (const t of texts) {
    db.prepare(`INSERT INTO facts (text, norm, topic, status, source_kind, created_at) VALUES (?, ?, 'stack', 'live', 'user', ?)`).run(t, t.toLowerCase(), now.toISOString());
  }
};
const liveFacts = () => tenancy.openBrain('me').db.prepare(`SELECT COUNT(*) FROM facts WHERE status = 'live'`).pluck().get();
const mode = (f: string) => statSync(f).mode & 0o777;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cb-backup-'));
  tenancy = new Tenancy(dir);
  backups = new NodeBackups(tenancy);
  now = new Date(2026, 10, 28, 10, 0, 0); // 28 Nov 2026, 10:00 local
  backups.clock = () => now;
  tenancy.openBrain('me').clock = () => now;
});
afterEach(() => { tenancy.close(); rmSync(dir, { recursive: true, force: true }); });

describe('snapshots', () => {
  it('writes DATA_DIR/backups/<user>/<YYYY-MM-DD>.sqlite with mode 600, readable read-only', async () => {
    addFacts('Uses pnpm', 'Deploys on Fridays');
    const snap = await backups.snapshot('me');
    expect(snap.file).toBe(join(dir, 'backups', 'me', '2026-11-28.sqlite'));
    expect(mode(snap.file)).toBe(0o600);
    expect(mode(join(dir, 'backups', 'me'))).toBe(0o700);
    expect(existsSync(`${snap.file}-wal`)).toBe(false);
    expect(backups.counts(snap.file)).toEqual({ facts: 2, skills: 0, routines: 0 });
  });

  it('the day is the local day of the last 03:00: before 03:00 it is still yesterday', async () => {
    now = new Date(2026, 10, 28, 2, 59);
    expect(backups.snapshotDay()).toBe('2026-11-27');
    now = new Date(2026, 10, 28, 3, 0);
    expect(backups.snapshotDay()).toBe('2026-11-28');
  });

  it('maybeSnapshot takes one a day, before the request changes anything', async () => {
    tenancy.openBrain('me');
    addFacts('one');
    await backups.maybeSnapshot();
    addFacts('two');
    await backups.maybeSnapshot(); // same day: nothing new
    expect(backups.counts(join(dir, 'backups', 'me', '2026-11-28.sqlite'))!.facts).toBe(1);
    now = new Date(now.getTime() + DAY);
    await backups.maybeSnapshot();
    expect(backups.snapshots('me').map((s) => s.day)).toEqual(['2026-11-29', '2026-11-28']);
    expect(backups.counts(join(dir, 'backups', 'me', '2026-11-29.sqlite'))!.facts).toBe(2);
  });

  it('keeps the newest 30', async () => {
    for (let i = 0; i < 35; i++) {
      await backups.snapshot('me');
      now = new Date(now.getTime() + DAY);
    }
    const days = backups.snapshots('me').map((s) => s.day);
    expect(days).toHaveLength(RESTORE_DAYS);
    expect(days[0]).toBe('2027-01-01');
    expect(days.at(-1)).toBe('2026-12-03');
  });
});

describe('restore and undo', () => {
  it('lists points with counts, restores a day, keeps a pre-restore copy, logs the event, and undoes', async () => {
    addFacts('a', 'b');
    await backups.snapshot('me'); // 28 Nov: 2 facts
    now = new Date(now.getTime() + DAY);
    addFacts('c', 'd', 'e');
    await backups.snapshot('me'); // 29 Nov: 5 facts
    addFacts('f');

    const list = await backups.listRestorePoints('me');
    expect(list.method).toBe('snapshots');
    expect(list.undo).toBeNull();
    expect(list.points.map((p) => [p.id, p.counts?.facts])).toEqual([['now', 6], ['day:2026-11-29', 5], ['day:2026-11-28', 2]]);
    expect(list.points[2].label).toBe('28 Nov 2026');

    const r = await backups.restoreTo('me', 'day:2026-11-28');
    expect(r.status).toBe('restored');
    expect(r.restore).toMatchObject({ kind: 'restore', point: 'day:2026-11-28', label: '28 Nov 2026' });
    expect(Date.parse(r.restore.undo_until) - Date.parse(r.restore.at)).toBeGreaterThanOrEqual(DAY);
    expect(liveFacts()).toBe(2);
    const ev = tenancy.openBrain('me').db.prepare(`SELECT detail FROM events WHERE action = 'restore'`).pluck().get() as string;
    expect(JSON.parse(ev).reason).toBe('Restored the brain to 28 Nov 2026');
    const pre = readdirSync(join(dir, 'backups', 'me', 'pre-restore'));
    expect(pre).toHaveLength(1);
    expect(mode(join(dir, 'backups', 'me', 'pre-restore', pre[0]))).toBe(0o600);
    expect(mode(tenancy.brainFile('me'))).toBe(0o600);

    // The "before restore" point and the undo, with the counts from the pre-restore copy.
    const list2 = await backups.listRestorePoints('me');
    expect(list2.undo).toMatchObject({ id: r.restore.id, kind: 'restore' });
    expect(list2.points.find((p) => p.kind === 'before_restore')).toMatchObject({ id: `pre:${r.restore.id}`, counts: { facts: 6, skills: 0, routines: 0 } });

    // One restore every 2 minutes.
    await expect(backups.undoRestore('me')).rejects.toMatchObject({ status: 429 });
    now = new Date(now.getTime() + 3 * 60_000);
    const u = await backups.undoRestore('me');
    expect(u.restore).toMatchObject({ kind: 'undo', point: `pre:${r.restore.id}` });
    expect(liveFacts()).toBe(6);
    expect((await backups.listRestorePoints('me')).points.find((p) => p.id === `pre:${r.restore.id}`)).toBeDefined();
    // Undo of the undo puts the restore back.
    now = new Date(now.getTime() + 3 * 60_000);
    await backups.undoRestore('me');
    expect(liveFacts()).toBe(2);
  });

  it('a token revoked before the restore stays revoked after it', async () => {
    const { agent, token } = tenancy.createAgent('me', { name: 'bot', kind: 'other' });
    await backups.snapshot('me'); // the agent is live in this snapshot
    tenancy.revokeAgent('me', agent.id);
    now = new Date(now.getTime() + 60_000);
    await backups.restoreTo('me', 'day:2026-11-28');
    expect(tenancy.openBrain('me').getAgent(agent.id)!.revoked_at).not.toBeNull();
    expect(tenancy.authenticate(token)).toBeNull();
  });

  it('agent access is current, not historical: write -> read before the restore stays read, revoked stays revoked', async () => {
    const narrowed = tenancy.createAgent('me', { name: 'narrowed', kind: 'other' });
    const revoked = tenancy.createAgent('me', { name: 'revoked', kind: 'other', scope: 'read' });
    const kept = tenancy.createAgent('me', { name: 'kept', kind: 'other', scope: 'read' });
    await backups.snapshot('me'); // 28 Nov: all three live, narrowed has write
    tenancy.updateAgent('me', narrowed.agent.id, { scope: 'read' });
    tenancy.revokeAgent('me', revoked.agent.id);
    now = new Date(now.getTime() + 60_000);
    await backups.restoreTo('me', 'day:2026-11-28');
    const b = tenancy.openBrain('me');
    expect(b.getAgent(narrowed.agent.id)).toMatchObject({ scope: 'read', revoked_at: null });
    expect(b.getAgent(revoked.agent.id)!.revoked_at).not.toBeNull();
    expect(b.getAgent(kept.agent.id)).toMatchObject({ scope: 'read', revoked_at: null });
    expect(tenancy.authenticate(narrowed.token)!.agent.scope).toBe('read');
    expect(tenancy.authenticate(revoked.token)).toBeNull();
    expect(tenancy.index.prepare('SELECT revoked_at FROM tokens WHERE token_hash = ?').pluck().get(b.getAgent(revoked.agent.id)!.token_hash)).not.toBeNull();
    expect(JSON.parse(b.db.prepare(`SELECT detail FROM events WHERE action = 'restore'`).pluck().get() as string).count).toBe(2);
    // A wider scope in the snapshot never widens the current one, and a write agent in both stays write.
    expect(tenancy.authenticate(kept.token)!.agent.scope).toBe('read');
  });

  it('agents made after the restored day are gone, and their tokens fail, even if a new agent reuses the id', async () => {
    await backups.snapshot('me'); // 28 Nov: no agents
    const later = tenancy.createAgent('me', { name: 'later', kind: 'other' });
    expect(tenancy.authenticate(later.token)).not.toBeNull();
    now = new Date(now.getTime() + 60_000);
    await backups.restoreTo('me', 'day:2026-11-28');
    expect(tenancy.openBrain('me').getAgent(later.agent.id)).toBeUndefined();
    expect(tenancy.authenticate(later.token)).toBeNull(); // the index still has the row; the brain doesn't
    const reuse = tenancy.createAgent('me', { name: 'new', kind: 'other' });
    expect(reuse.agent.id).toBe(later.agent.id);
    expect(tenancy.authenticate(later.token)).toBeNull();
    expect(tenancy.authenticate(reuse.token)!.agent.name).toBe('new');
    // Revoking the new agent revokes its token only, not the old token that had the same agent id.
    tenancy.revokeAgent('me', reuse.agent.id);
    // Undo goes back to the brain the old agent was made in. No tombstone names it, so it works again.
    now = new Date(now.getTime() + 3 * 60_000);
    await backups.undoRestore('me');
    expect(tenancy.authenticate(later.token)!.agent.name).toBe('later');
    expect(tenancy.authenticate(reuse.token)).toBeNull();
  });

  it('an agent in the restored brain that no tombstone names keeps its row (tombstones are the source of truth)', async () => {
    const ghost = tenancy.createAgent('me', { name: 'ghost', kind: 'other' });
    await backups.snapshot('me'); // 28 Nov: ghost is live here
    const db = tenancy.openBrain('me').db;
    db.prepare('DELETE FROM events').run();
    db.prepare('DELETE FROM agents WHERE id = ?').run(ghost.agent.id);
    now = new Date(now.getTime() + 60_000);
    await backups.restoreTo('me', 'day:2026-11-28');
    expect(tenancy.openBrain('me').getAgent(ghost.agent.id)!.revoked_at).toBeNull();
    expect(tenancy.authenticate(ghost.token)).not.toBeNull();
  });

  it('a failed restore puts the brain back and leaves nothing pending', async () => {
    const bot = tenancy.createAgent('me', { name: 'bot', kind: 'other' });
    await backups.snapshot('me');
    addFacts('after');
    now = new Date(now.getTime() + 60_000);
    // A restore source that isn't a brain: opening it fails after the file was replaced.
    const junk = join(dir, 'junk.sqlite');
    writeFileSync(junk, 'not a database '.repeat(100));
    expect(() => backups.restoreFile('me', junk, { kind: 'restore', point: 'file:junk.sqlite', label: 'junk' })).toThrow();
    expect(liveFacts()).toBe(1);
    expect(tenancy.authenticate(bot.token)).not.toBeNull();
    expect(tenancy.index.prepare(`SELECT state FROM restore_log`).pluck().all()).toEqual(['failed']);
    expect((await backups.listRestorePoints('me')).undo).toBeNull();
    expect(() => backups.finishPending()).not.toThrow();
  });

  it('refuses now, unknown days, junk ids, and an undo with nothing to undo; undo expires after 7 days', async () => {
    await expect(backups.restoreTo('me', 'now')).rejects.toMatchObject({ status: 400 });
    await expect(backups.restoreTo('me', 'day:2026-01-01')).rejects.toMatchObject({ status: 404 });
    await expect(backups.restoreTo('me', '../../etc/passwd')).rejects.toMatchObject({ status: 400 });
    await expect(backups.undoRestore('me')).rejects.toMatchObject({ status: 409 });
    await backups.snapshot('me');
    await backups.restoreTo('me', 'day:2026-11-28');
    now = new Date(now.getTime() + 8 * DAY);
    await expect(backups.undoRestore('me')).rejects.toMatchObject({ status: 409 });
    expect((await backups.listRestorePoints('me')).undo).toBeNull();
  });
});

describe('security tombstones (index.sqlite, outside every restore)', () => {
  const later = (ms = 3 * 60_000) => { now = new Date(now.getTime() + ms); };
  const row = (id: number) => tenancy.openBrain('me').getAgent(id)!;
  const kinds = (hash: string) => tenancy.tombstones('me').filter((t) => t.token_hash === hash).map((t) => t.kind);

  it('a revocation and each scope change write a tombstone at the moment of the change', () => {
    const a = tenancy.createAgent('me', { name: 'bot', kind: 'other' });
    tenancy.updateAgent('me', a.agent.id, { name: 'renamed' }); // no scope: no tombstone
    tenancy.updateAgent('me', a.agent.id, { scope: 'read' });
    tenancy.updateAgent('me', a.agent.id, { scope: 'write' });
    tenancy.revokeAgent('me', a.agent.id);
    expect(kinds(a.agent.token_hash)).toEqual(['read_only', 'write_granted', 'revoked']);
    // Append-only.
    expect(() => tenancy.index.prepare('DELETE FROM security_tombstones').run()).toThrow(/append-only/);
    expect(() => tenancy.index.prepare(`UPDATE security_tombstones SET kind = 'write_granted'`).run()).toThrow(/append-only/);
  });

  it('revoke after restore A, then undo restore A: the token stays revoked', async () => {
    const bot = tenancy.createAgent('me', { name: 'bot', kind: 'other' });
    await backups.snapshot('me');
    later(60_000);
    const a = await backups.restoreTo('me', 'day:2026-11-28'); // restore A: its "before" copy has bot live
    tenancy.revokeAgent('me', bot.agent.id); // after A's snapshot
    expect(tenancy.authenticate(bot.token)).toBeNull();
    later();
    await backups.undoRestore('me');
    expect(row(bot.agent.id).revoked_at).not.toBeNull();
    expect(tenancy.authenticate(bot.token)).toBeNull();
    // Going to A's "before restore" point the other way (restore pre:<id>) is the same.
    later();
    await backups.restoreTo('me', `pre:${a.restore.id}`);
    expect(tenancy.authenticate(bot.token)).toBeNull();
  });

  it('read-only set after a snapshot, then a restore to before it: it stays read', async () => {
    const bot = tenancy.createAgent('me', { name: 'bot', kind: 'other' });
    await backups.snapshot('me'); // write here
    later(60_000);
    await backups.restoreTo('me', 'day:2026-11-28');
    tenancy.updateAgent('me', bot.agent.id, { scope: 'read' }); // after restore A's snapshot too
    later();
    await backups.undoRestore('me'); // the before-A copy has write
    expect(row(bot.agent.id).scope).toBe('read');
    expect(tenancy.authenticate(bot.token)!.agent.scope).toBe('read');
    later();
    await backups.restoreTo('me', 'day:2026-11-28');
    expect(row(bot.agent.id).scope).toBe('read');
  });

  it('write_granted after read_only: write, but never wider than the restored row', async () => {
    const bot = tenancy.createAgent('me', { name: 'bot', kind: 'other' });
    await backups.snapshot('me'); // write here
    tenancy.updateAgent('me', bot.agent.id, { scope: 'read' });
    tenancy.updateAgent('me', bot.agent.id, { scope: 'write' });
    later(60_000);
    await backups.restoreTo('me', 'day:2026-11-28');
    expect(row(bot.agent.id).scope).toBe('write');
    expect(tenancy.authenticate(bot.token)!.agent.scope).toBe('write');

    // A restored row that is read stays read, even though the latest tombstone is write_granted.
    tenancy.updateAgent('me', bot.agent.id, { scope: 'read' });
    await backups.snapshot('me'); // read here (same day: replaces the file)
    tenancy.updateAgent('me', bot.agent.id, { scope: 'write' });
    later();
    await backups.restoreTo('me', 'day:2026-11-28');
    expect(row(bot.agent.id).scope).toBe('read');
    tenancy.updateAgent('me', bot.agent.id, { scope: 'write' }); // the owner grants it again: write
    expect(tenancy.authenticate(bot.token)!.agent.scope).toBe('write');
  });

  it('revoke is final, even against a later write_granted', async () => {
    const bot = tenancy.createAgent('me', { name: 'bot', kind: 'other' });
    await backups.snapshot('me');
    tenancy.revokeAgent('me', bot.agent.id);
    tenancy.updateAgent('me', bot.agent.id, { scope: 'write' }); // a write_granted after the revocation
    expect(kinds(bot.agent.token_hash)).toEqual(['revoked', 'write_granted']);
    expect(resolveTombstones(tenancy.tombstones('me')).get(bot.agent.token_hash)).toMatchObject({ revoked: true, scope: 'write' });
    later(60_000);
    await backups.restoreTo('me', 'day:2026-11-28');
    expect(row(bot.agent.id).revoked_at).not.toBeNull();
    expect(tenancy.authenticate(bot.token)).toBeNull();
  });

  it('authentication rejects a tombstoned token even if the brain row and the index say active', () => {
    const bot = tenancy.createAgent('me', { name: 'bot', kind: 'other' });
    tenancy.updateAgent('me', bot.agent.id, { scope: 'read' });
    tenancy.openBrain('me').db.prepare(`UPDATE agents SET scope = 'write' WHERE id = ?`).run(bot.agent.id);
    expect(tenancy.authenticate(bot.token)!.agent.scope).toBe('read'); // read_only tombstone narrows it
    tenancy.revokeAgent('me', bot.agent.id);
    tenancy.openBrain('me').db.prepare('UPDATE agents SET revoked_at = NULL WHERE id = ?').run(bot.agent.id);
    tenancy.index.prepare('UPDATE tokens SET revoked_at = NULL').run();
    expect(row(bot.agent.id).revoked_at).toBeNull();
    expect(tenancy.authenticate(bot.token)).toBeNull();
  });

  it('a failed tombstone write fails the revoke and the scope change, and changes nothing', () => {
    const bot = tenancy.createAgent('me', { name: 'bot', kind: 'other' });
    tenancy.recordTombstone = () => { throw new Error('disk full'); };
    expect(() => tenancy.revokeAgent('me', bot.agent.id)).toThrow('disk full');
    expect(() => tenancy.updateAgent('me', bot.agent.id, { scope: 'read' })).toThrow('disk full');
    expect(row(bot.agent.id)).toMatchObject({ revoked_at: null, scope: 'write' });
    expect(tenancy.tombstones('me')).toEqual([]);
    expect(tenancy.authenticate(bot.token)!.agent.scope).toBe('write');
  });

  it('backfill: on the first run with the log, every revoked and every read-scope agent gets a tombstone', async () => {
    const revoked = tenancy.createAgent('me', { name: 'revoked', kind: 'other' });
    const reader = tenancy.createAgent('me', { name: 'reader', kind: 'other' });
    const writer = tenancy.createAgent('me', { name: 'writer', kind: 'other' });
    await backups.snapshot('me'); // all three live with write
    // State from before the tombstone log existed: changed in the brain only.
    const db = tenancy.openBrain('me').db;
    db.prepare('UPDATE agents SET revoked_at = ? WHERE id = ?').run(now.toISOString(), revoked.agent.id);
    db.prepare(`UPDATE agents SET scope = 'read' WHERE id = ?`).run(reader.agent.id);
    tenancy.setMeta('security_tombstones_backfilled', '');
    tenancy.close();
    tenancy = new Tenancy(dir); // first run with the log
    backups = new NodeBackups(tenancy);
    backups.clock = () => now;
    tenancy.openBrain('me').clock = () => now;
    expect(kinds(revoked.agent.token_hash)).toEqual(['revoked']);
    expect(kinds(reader.agent.token_hash)).toEqual(['read_only']);
    expect(kinds(writer.agent.token_hash)).toEqual([]);
    // Only once.
    tenancy.close();
    tenancy = new Tenancy(dir);
    backups = new NodeBackups(tenancy);
    backups.clock = () => now;
    tenancy.openBrain('me').clock = () => now;
    expect(tenancy.tombstones('me')).toHaveLength(2);
    // And it holds against a restore to the snapshot where both were live with write.
    later(60_000);
    await backups.restoreTo('me', 'day:2026-11-28');
    expect(tenancy.authenticate(revoked.token)).toBeNull();
    expect(tenancy.authenticate(reader.token)!.agent.scope).toBe('read');
    expect(tenancy.authenticate(writer.token)!.agent.scope).toBe('write');
  });
});

describe('REST on the Node server', () => {
  let server: Server;
  let base: string;
  let cookie = '';
  const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-CarryBrain': '1' }) => {
    const res = await fetch(`${base}/api${path}`, { method, headers: { ...headers, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any };
  };

  beforeEach(async () => {
    const cfg: Config = { mode: 'self-host', dataDir: dir, port: 0, host: '127.0.0.1', publicUrl: 'http://localhost:7411', adminPassword: 'pw-test-restore' };
    server = createApp(cfg, tenancy, { backups });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cookie = '';
  });
  afterEach(() => { server.close(); });

  it('fails closed: a restore that replaced the file but did not finish answers 503 until it is finished', async () => {
    const revoked = tenancy.createAgent('me', { name: 'revoked', kind: 'other' });
    const narrowed = tenancy.createAgent('me', { name: 'narrowed', kind: 'other' });
    const snap = await backups.snapshot('me'); // both live with write
    tenancy.revokeAgent('me', revoked.agent.id);
    tenancy.updateAgent('me', narrowed.agent.id, { scope: 'read' });
    // The server stopped mid-restore: logged pending (with the agents' state), file replaced, afterRestore never ran.
    const agents = agentSecurity(tenancy.openBrain('me').db);
    tenancy.index.prepare(`INSERT INTO restore_log (user_id, kind, point, label, at, pre_file, agents, state) VALUES ('me', 'restore', 'day:2026-11-28', '28 Nov 2026', ?, ?, ?, 'pending')`)
      .run(now.toISOString(), join(dir, 'nope.sqlite'), JSON.stringify(agents));
    tenancy.closeBrain('me');
    copyFileSync(snap.file, tenancy.brainFile('me'));

    const real = backups.finishPending.bind(backups);
    let failing = true;
    backups.finishPending = () => { if (failing) throw new Error('disk full'); real(); };
    const brief = async (token: string) => { const r = await fetch(`${base}/agent/brief`, { headers: { Authorization: `Bearer ${token}` } }); await r.arrayBuffer(); return r; };
    const mcp = await fetch(`${base}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${revoked.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(mcp.status).toBe(503);
    expect(mcp.headers.get('retry-after')).toBe('5');
    expect((await mcp.json() as any).error.code).toBe(-32000);
    expect((await brief(revoked.token)).status).toBe(503);
    expect((await api('GET', '/session')).status).toBe(503);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);

    failing = false;
    expect((await brief(revoked.token)).status).toBe(401);
    expect((await brief(narrowed.token)).status).toBe(200);
    const pull = await fetch(`${base}/agent/pull`, { method: 'POST', headers: { Authorization: `Bearer ${narrowed.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ items: ['Uses pnpm'] }) });
    expect(pull.status).toBe(403);
    await pull.arrayBuffer();
    expect(tenancy.index.prepare(`SELECT state FROM restore_log`).pluck().all()).toEqual(['applied']);
  });

  it('needs the owner session and the X-CarryBrain header; then lists, restores and undoes', async () => {
    expect((await api('GET', '/restore-points')).status).toBe(401);
    expect((await api('POST', '/restore', { point: 'day:2026-11-28' })).status).toBe(401);
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CarryBrain': '1' }, body: JSON.stringify({ password: 'pw-test-restore' }) });
    cookie = login.headers.get('set-cookie')!.split(';')[0];
    expect((await api('POST', '/restore', { point: 'day:2026-11-28' }, { 'Content-Type': 'application/json' })).status).toBe(403);
    // An agent token is not a session.
    const { token } = tenancy.createAgent('me', { name: 'bot', kind: 'other' });
    const asAgent = await fetch(`${base}/api/restore-points`, { headers: { Authorization: `Bearer ${token}` } });
    expect(asAgent.status).toBe(401);
    await asAgent.arrayBuffer();

    addFacts('a');
    await backups.snapshot('me');
    addFacts('b');
    const list = await api('GET', '/restore-points');
    expect(list.status).toBe(200);
    expect(list.body.points.map((p: any) => p.id)).toEqual(['now', 'day:2026-11-28']);
    expect(list.body.points[1]).toMatchObject({ kind: 'day', label: '28 Nov 2026', counts: { facts: 1, skills: 0, routines: 0 } });

    const r = await api('POST', '/restore', { point: 'day:2026-11-28' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'restored', reload: true, restore: { kind: 'restore', point: 'day:2026-11-28' } });
    expect(liveFacts()).toBe(1);
    expect((await api('POST', '/restore/undo', {})).status).toBe(429);
    now = new Date(now.getTime() + 3 * 60_000);
    expect((await api('POST', '/restore/undo', {})).body).toMatchObject({ status: 'restored', restore: { kind: 'undo' } });
    expect(liveFacts()).toBe(2);
  });
});

describe('shared helpers', () => {
  it('point ids', () => {
    expect(parsePointId('now')).toEqual({ kind: 'now' });
    expect(parsePointId('day:2026-11-20')).toEqual({ kind: 'day', day: '2026-11-20' });
    expect(parsePointId('pre:12')).toEqual({ kind: 'before_restore', restoreId: 12 });
    for (const bad of ['', 'day:2026-11', 'day:x', 'pre:', 'pre:-1', 42, null]) expect(() => parsePointId(bad)).toThrow();
  });

  it('daily points on Workers: 03:00 UTC on each of the last 30 days, newest first', () => {
    const pts = utcDailyPoints(new Date('2026-11-29T02:00:00Z'));
    expect(pts[0]).toEqual({ day: '2026-11-28', at: new Date('2026-11-28T03:00:00Z') });
    expect(pts).toHaveLength(30);
    expect(pts.at(-1)!.day).toBe('2026-10-30');
    expect(utcDailyPoints(new Date('2026-11-29T03:00:00Z'))[0].day).toBe('2026-11-29');
    expect(utcSnapshotDay(new Date('2026-11-29T02:59:00Z'))).toBe('2026-11-28');
  });
});
