// The Live card on Workers: GET /api/activity reads the BrainDO's events log (the same query as Node, which
// test/activity.test.ts covers in full).
import { describe, expect, it } from 'vitest';
import { SELF } from 'cloudflare:test';

const BASE = 'https://app.carrybrain.com';
const JSON_H = { 'Content-Type': 'application/json', 'X-CarryBrain': '1' };

async function session(): Promise<string> {
  const res = await SELF.fetch(`${BASE}/api/login`, { method: 'POST', headers: { ...JSON_H, 'CF-Connecting-IP': '198.51.100.31' }, body: JSON.stringify({ password: 'worker-test-password' }) });
  expect(res.status).toBe(200);
  await res.arrayBuffer();
  return res.headers.get('set-cookie')!.split(';')[0];
}
async function api(cookie: string, method: string, path: string, body?: unknown) {
  const res = await SELF.fetch(`${BASE}/api${path}`, { method, headers: { ...JSON_H, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}

describe('Workers: the Live card', () => {
  it('lists an agent save and read, newest first; agents cannot ask', async () => {
    const cookie = await session();
    const before = (await api(cookie, 'GET', '/activity')).body.events.length;
    const a = (await api(cookie, 'POST', '/agents', { name: 'Codex', kind: 'codex' })).body;
    const auth = { Authorization: `Bearer ${a.token}` };
    const pull = await SELF.fetch(`${BASE}/agent/pull`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ items: [{ text: 'Deploys go through Cloudflare Workers', topic: 'stack' }] }) });
    expect(pull.status).toBe(200);
    await pull.arrayBuffer();
    const brief = await SELF.fetch(`${BASE}/agent/brief?format=text`, { headers: auth });
    expect(brief.status).toBe(200);
    await brief.arrayBuffer();
    const r = await api(cookie, 'GET', '/activity');
    expect(r.status).toBe(200);
    expect(r.body.events.length).toBe(before + 2);
    expect(r.body.events[0]).toMatchObject({ kind: 'read', agent: { name: 'Codex', kind: 'codex' } });
    expect(r.body.events[1]).toMatchObject({ kind: 'save', fact: { text: 'Deploys go through Cloudflare Workers', status: 'live' } });
    const agent = await SELF.fetch(`${BASE}/api/activity`, { headers: { ...auth, 'X-CarryBrain': '1' } });
    expect(agent.status).toBe(401);
    await agent.arrayBuffer();
  });
});
