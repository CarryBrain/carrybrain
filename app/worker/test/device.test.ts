// The CLI's link sign-in on Workers, self-host (spec 6.19, src/device.ts): /agent/device/* reaches the "me" object
// without a token, the codes live in that object's storage (not in the brain tables a restore rewinds), and an
// approved code hands over one working key, once.
import { describe, expect, it } from 'vitest';
import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { DoSqlDb } from '../do-sql.js';

const BASE = 'https://app.carrybrain.com';
const JSON_H = { 'Content-Type': 'application/json', 'X-CarryBrain': '1' };

async function session(): Promise<string> {
  const res = await SELF.fetch(`${BASE}/api/login`, { method: 'POST', headers: { ...JSON_H, 'CF-Connecting-IP': '203.0.113.50' }, body: JSON.stringify({ password: 'worker-test-password' }) });
  await res.arrayBuffer();
  expect(res.status).toBe(200);
  return res.headers.get('set-cookie')!.split(';')[0];
}
const cli = async (path: string, body: unknown, ip = '198.51.100.20') => {
  const r = await SELF.fetch(`${BASE}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};
const api = async (cookie: string, path: string, body: unknown) => {
  const r = await SELF.fetch(`${BASE}/api${path}`, { method: 'POST', headers: { ...JSON_H, cookie, 'CF-Connecting-IP': '203.0.113.51' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};

describe('device sign-in (self-host Worker)', () => {
  it('code, approve, one key that works; the store is in the object, outside the brain tables', async () => {
    const cookie = await session();
    const s = await cli('/agent/device/code', { hostname: 'worker-laptop' });
    expect(s.status).toBe(200);
    expect(s.body.verification_uri).toBe(`${BASE}/#/device`);
    expect((await cli('/agent/device/token', { device_code: s.body.device_code })).body.error).toBe('authorization_pending');
    const look = await api(cookie, '/device/lookup', { user_code: s.body.user_code });
    expect(look.body).toMatchObject({ hostname: 'worker-laptop', client_ip: '198.51.100.20', same_ip: false });
    expect((await api(cookie, '/device/approve', { user_code: s.body.user_code, scope: 'read' })).body.status).toBe('approved');
    const got = await cli('/agent/device/token', { device_code: s.body.device_code });
    expect(got.status).toBe(200);
    expect(got.body.access_token).toMatch(/^cb_me_/);
    expect(got.body.agent.scope).toBe('read');
    expect((await cli('/agent/device/token', { device_code: s.body.device_code })).body.error).toBe('invalid_grant');
    const brief = await SELF.fetch(`${BASE}/agent/brief?format=text`, { headers: { Authorization: `Bearer ${got.body.access_token}` } });
    expect(brief.status).toBe(200);
    await brief.arrayBuffer();
    // The login key makes a read-only key for one agent; it can't make a write one.
    const mint = (scope?: string) => SELF.fetch(`${BASE}/agent/agents`, { method: 'POST', headers: { Authorization: `Bearer ${got.body.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Codex on w', kind: 'codex', ...(scope ? { scope } : {}) }) });
    const w = await mint('write');
    expect(w.status).toBe(403);
    await w.arrayBuffer();
    const r = await mint();
    expect(r.status).toBe(201);
    const child = (await r.json()) as any;
    expect(child.agent).toMatchObject({ scope: 'read', kind: 'codex' });
    // Revoking the login key revokes the key it made (in the object's tenant layer), each with its own tombstone.
    const del = await SELF.fetch(`${BASE}/api/agents/${got.body.agent.id}`, { method: 'DELETE', headers: { 'X-CarryBrain': '1', cookie, 'CF-Connecting-IP': '203.0.113.51' } });
    expect(del.status).toBe(200);
    await del.arrayBuffer();
    const after = await SELF.fetch(`${BASE}/agent/brief?format=text`, { headers: { Authorization: `Bearer ${child.token}` } });
    expect(after.status).toBe(401);
    await after.arrayBuffer();

    await runInDurableObject(env.BRAIN.get(env.BRAIN.idFromName('me')), (_obj, state) => {
      const db = new DoSqlDb(state.storage);
      expect(db.prepare('SELECT COUNT(*) FROM device_codes').pluck().get()).toBe(0);
      expect(db.prepare(`SELECT name FROM schema_migrations WHERE name = '002_device_codes.sql'`).pluck().get()).toBe('002_device_codes.sql');
      expect(db.prepare('SELECT can_mint FROM agents WHERE id = ?').pluck().get(got.body.agent.id)).toBe(1);
    });
  });

  it('deny, and wrong codes are limited', async () => {
    const cookie = await session();
    const s = await cli('/agent/device/code', {}, '198.51.100.21');
    expect((await api(cookie, '/device/deny', { user_code: s.body.user_code })).body.status).toBe('denied');
    expect((await cli('/agent/device/token', { device_code: s.body.device_code }, '198.51.100.21')).body.error).toBe('access_denied');
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await api(cookie, '/device/lookup', { user_code: 'BBBB-BBBB' })).status;
    expect(last).toBe(429);
  });
});
