// Spec 6.21 and 6.22 on Workers: the text brief for session-start hooks and scan drafts, stored in the BrainDO's
// SQLite (migration 005), with the same auth and limits as Node (test/drafts.test.ts has the full set).
import { describe, expect, it } from 'vitest';
import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { DoSqlDb } from '../do-sql.js';

const BASE = 'https://app.carrybrain.com';
const JSON_H = { 'Content-Type': 'application/json', 'X-CarryBrain': '1' };

async function session(): Promise<string> {
  const res = await SELF.fetch(`${BASE}/api/login`, { method: 'POST', headers: { ...JSON_H, 'CF-Connecting-IP': '198.51.100.21' }, body: JSON.stringify({ password: 'worker-test-password' }) });
  expect(res.status).toBe(200);
  await res.arrayBuffer();
  return res.headers.get('set-cookie')!.split(';')[0];
}
async function api(cookie: string, method: string, path: string, body?: unknown) {
  const res = await SELF.fetch(`${BASE}/api${path}`, { method, headers: { ...JSON_H, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}
const sql = <T>(fn: (db: DoSqlDb) => T) => runInDurableObject(env.BRAIN.get(env.BRAIN.idFromName('me')), (_o, state) => fn(new DoSqlDb(state.storage)));

describe('Workers: text brief and scan drafts', () => {
  it('the hook brief is text, records the hook read, and a draft round-trips through the owner routes', async () => {
    const cookie = await session();
    const w = (await api(cookie, 'POST', '/agents', { name: 'Claude Code', kind: 'claude_code' })).body;
    const r = (await api(cookie, 'POST', '/agents', { name: 'CI', kind: 'other', scope: 'read' })).body;
    const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

    const brief = await SELF.fetch(`${BASE}/agent/brief?format=text&via=hook&client=claude-code&project=shop`, { headers: auth(w.token) });
    expect(brief.status).toBe(200);
    expect(brief.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await brief.text()).toContain('As you work:');
    const agents = await api(cookie, 'GET', '/agents');
    expect(agents.body.hooks.some((x: any) => x.agent_id === w.agent.id && x.client === 'claude-code')).toBe(true);

    const body = { source: 'scan', files: [{ label: '~/code/shop/CLAUDE.md', agent: 'claude-code', project: 'shop', kind: 'claude-md', items: [{ text: 'Deploy with npm run deploy', topic: 'stack' }], skills: [] }] };
    const post = (t: string) => SELF.fetch(`${BASE}/agent/import-drafts`, { method: 'POST', headers: { ...auth(t), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const ro = await post(r.token);
    expect(ro.status).toBe(403);
    await ro.arrayBuffer();
    const made = await post(w.token);
    expect(made.status).toBe(201);
    const { id, url } = await made.json() as any;
    expect(url).toBe(`${BASE}/#/more/import/scan/${id}`);
    expect(await sql((db) => db.prepare("SELECT COUNT(*) FROM facts WHERE text LIKE 'Deploy with%'").pluck().get())).toBe(0);
    const latest = await api(cookie, 'GET', '/import-drafts');
    expect(latest.body).toMatchObject({ draft: { id, items: 1, agent: { name: 'Claude Code' } }, waiting: 1 });
    expect(latest.body.draft.files).toBeUndefined();
    const got = await api(cookie, 'GET', `/import-drafts/${id}`);
    expect(got.body.files[0].items[0].text).toBe('Deploy with npm run deploy');
    // Expired drafts are pruned.
    await sql((db) => db.prepare('UPDATE import_drafts SET expires_at = ?').run('2000-01-01T00:00:00.000Z'));
    expect((await api(cookie, 'GET', `/import-drafts/${id}`)).status).toBe(404);
    expect(await sql((db) => db.prepare('SELECT COUNT(*) FROM import_drafts').pluck().get())).toBe(0);
    expect((await api(cookie, 'GET', '/import-drafts')).body).toEqual({ draft: null, waiting: 0 });
  });
});
