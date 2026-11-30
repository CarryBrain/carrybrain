// The CLI's link sign-in on Workers, hosted (spec 6.19): the front answers /agent/device/* from D1 before any brain is
// chosen; a signed-in account binds the code to its brain when it approves; the key is made in that BrainDO (over RPC)
// and is a signed token for it. Another account never sees the code.
import { beforeEach, describe, expect, it } from 'vitest';
import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { MemoryMailer } from '../../../src/hosted/mailer.js';
import { ACCOUNT_SHARDS, type AccountsDO } from '../../accounts.js';

const BASE = 'https://app.carrybrain.com';
const PW = 'a fine long password';
const H = { 'Content-Type': 'application/json', 'X-CarryBrain': '1' };
const mailer = new MemoryMailer();

beforeEach(async () => {
  for (let n = 0; n < ACCOUNT_SHARDS; n++) {
    await runInDurableObject(env.ACCOUNTS.get(env.ACCOUNTS.idFromName(`accounts-${n}`)), (obj: AccountsDO) => { obj.mailer = mailer; obj.hashGate = undefined; });
  }
});

let ipN = 100;
class Browser {
  jar = new Map<string, string>();
  constructor(readonly ip = `203.0.113.${++ipN}`) {}
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = H) {
    const res = await SELF.fetch(`${BASE}${path}`, {
      method, redirect: 'manual', headers: { ...headers, 'CF-Connecting-IP': this.ip, cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); this.jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return { status: res.status, body: (res.headers.get('content-type') ?? '').includes('json') ? await res.json() as any : await res.text() };
  }
}
async function account(email: string) {
  const b = new Browser();
  expect((await b.req('POST', '/api/auth/signup', { email, password: PW })).status).toBe(200);
  let token: string | null = null;
  for (let i = 0; i < 100 && !token; i++) {
    const m = [...mailer.sent].reverse().find((x) => x.to === email && x.text.includes('/#/verify/'));
    token = m ? /\/#\/verify\/([A-Za-z0-9_-]+)/.exec(m.text)![1] : null;
    if (!token) await new Promise((r) => setTimeout(r, 20));
  }
  expect((await b.req('POST', '/api/auth/verify', { token })).status).toBe(200);
  return { b, id: (await b.req('GET', '/api/me')).body.id as string };
}

describe('device sign-in (hosted Worker)', () => {
  it('binds to the approver\'s brain; the key is signed for it; another account never sees the code', async () => {
    const ada = await account('ada-device@example.com');
    const bob = await account('bob-device@example.com');
    const cli = new Browser('198.51.100.60');
    const s = await cli.req('POST', '/agent/device/code', { hostname: 'ada-laptop' }, { 'Content-Type': 'application/json' });
    expect(s.status).toBe(200);
    expect((await cli.req('POST', '/agent/device/token', { device_code: s.body.device_code }, { 'Content-Type': 'application/json' })).body.error).toBe('authorization_pending');
    // Signed out: refused at the front.
    expect((await new Browser().req('POST', '/api/device/lookup', { user_code: s.body.user_code })).status).toBe(401);
    expect((await ada.b.req('POST', '/api/device/lookup', { user_code: s.body.user_code })).body.hostname).toBe('ada-laptop');
    expect((await ada.b.req('POST', '/api/device/approve', { user_code: s.body.user_code, name: 'Ada laptop' })).body.status).toBe('approved');
    expect((await bob.b.req('POST', '/api/device/lookup', { user_code: s.body.user_code })).status).toBe(404);
    const got = await cli.req('POST', '/agent/device/token', { device_code: s.body.device_code }, { 'Content-Type': 'application/json' });
    expect(got.status).toBe(200);
    expect(got.body.access_token).toMatch(new RegExp(`^cb_${ada.id}_[0-9a-f]{64}_[0-9a-f]{32}$`));
    expect((await cli.req('POST', '/agent/device/token', { device_code: s.body.device_code }, { 'Content-Type': 'application/json' })).body.error).toBe('invalid_grant');
    const agents = (await ada.b.req('GET', '/api/agents')).body.agents;
    expect(agents.find((a: any) => a.id === got.body.agent.id)).toMatchObject({ name: 'Ada laptop', can_mint: 1 });
    expect((await bob.b.req('GET', '/api/agents')).body.agents.some((a: any) => a.name === 'Ada laptop')).toBe(false);
    // The login key works through the front (signed) and makes signed keys for Ada's brain.
    const child = await cli.req('POST', '/agent/agents', { name: 'Codex on ada-laptop', kind: 'codex' }, { Authorization: `Bearer ${got.body.access_token}`, 'Content-Type': 'application/json' });
    expect(child.status).toBe(201);
    expect(child.body.token).toMatch(new RegExp(`^cb_${ada.id}_`));
    // The codes live in D1 (the directory), never in a brain object.
    const rows = await env.ACCOUNTS_DB!.prepare('SELECT COUNT(*) AS n FROM device_codes').first<{ n: number }>();
    expect(rows!.n).toBe(0);
  });
});
