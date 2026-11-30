// Hosted mode on Workers (vitest project "hosted": CARRYBRAIN_MODE=hosted, a local D1 as ACCOUNTS_DB). The account
// logic is shared with Node (test/hosted.test.ts covers it in depth); these check the Workers wiring: AccountsDO, the
// D1 directory and limiter, signed-token routing that never creates an object for an unknown user, per-user BrainDOs,
// account delete across BrainDO + RestoreLogDO + R2 + D1, the nightly backup's user list, and the founder's "me".
import { beforeEach, describe, expect, it } from 'vitest';
import { SELF, env, runInDurableObject, listDurableObjectIds } from 'cloudflare:test';
import { MemoryMailer } from '../../../src/hosted/mailer.js';
import { pkceChallenge } from '../../../src/hosted/oauth.js';
import { newSignedToken, newToken, sha256 } from '../../../src/tokens.js';
import { HOSTED_LIMITS } from '../../../src/brain.js';
import { DoSqlDb } from '../../do-sql.js';
import { ACCOUNT_SHARDS, type AccountsDO } from '../../accounts.js';
import { TokenBucket } from '../../../src/hosted/accounts.js';
import { userDirectory } from '../../index.js';
import { runNightlyBackups } from '../../backups.js';

const BASE = 'https://app.carrybrain.com';
const PW = 'a fine long password';
const H = { 'Content-Type': 'application/json', 'X-CarryBrain': '1' };

const mailer = new MemoryMailer();
const oauthCodes = new Map<string, { sub: string; email: string; verified: boolean; challenge?: string }>();
const providerFetch = (async (input: any, init?: any) => {
  const url = String(input instanceof Request ? input.url : input);
  const body = new URLSearchParams(init?.body ?? '');
  const ok = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });
  if (url === 'https://oauth2.googleapis.com/token') {
    const c = oauthCodes.get(body.get('code') ?? '');
    if (!c || body.get('client_secret') !== 'secret' || pkceChallenge(body.get('code_verifier') ?? '') !== c.challenge) return new Response('{"error":"invalid_grant"}', { status: 400 });
    return ok({ access_token: `at-${body.get('code')}` });
  }
  if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
    const c = oauthCodes.get(String(init?.headers?.Authorization ?? '').replace('Bearer at-', ''));
    return c ? ok({ sub: c.sub, email: c.email, email_verified: c.verified }) : new Response('{}', { status: 401 });
  }
  return new Response('not mocked', { status: 404 });
}) as typeof fetch;

/** The mailer and the provider mock into every AccountsDO shard (the front picks one at random). */
beforeEach(async () => {
  for (let n = 0; n < ACCOUNT_SHARDS; n++) {
    await runInDurableObject(env.ACCOUNTS.get(env.ACCOUNTS.idFromName(`accounts-${n}`)), (obj: AccountsDO) => {
      obj.mailer = mailer;
      obj.fetchImpl = providerFetch;
      obj.hashGate = undefined; // made again from HASHES_PER_SECOND (raised for the suite) on the next request
    });
  }
});

let ipN = 0;
class Browser {
  jar = new Map<string, string>();
  constructor(readonly ip = `203.0.113.${++ipN}`) {}
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = H) {
    const res = await SELF.fetch(`${BASE}${path}`, {
      method, redirect: 'manual',
      headers: { ...headers, 'CF-Connecting-IP': this.ip, cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      if (/Max-Age=0/.test(c)) this.jar.delete(kv.slice(0, i)); else this.jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() as any : await res.text() };
  }
}

/** The newest link mailed to `to`. Emails go out after the answer (waitUntil), so this waits up to 2 s for one. */
const link = async (to: string, kind: 'verify' | 'reset', after = 0) => {
  for (let i = 0; i < 100; i++) {
    const m = [...mailer.sent.slice(after)].reverse().find((x) => x.to === to && x.text.includes(`/#/${kind}/`));
    if (m) return /\/#\/(?:verify|reset)\/([A-Za-z0-9_-]+)/.exec(m.text)![1];
    await new Promise((r) => setTimeout(r, 20));
  }
  return null;
};
async function account(email: string) {
  const b = new Browser();
  expect((await b.req('POST', '/api/auth/signup', { email, password: PW })).status).toBe(200);
  const v = await b.req('POST', '/api/auth/verify', { token: await link(email.toLowerCase(), 'verify') });
  expect(v.status).toBe(200);
  const me = (await b.req('GET', '/api/me')).body;
  return { b, id: me.id as string };
}
const brief = async (token: string) => {
  const r = await SELF.fetch(`${BASE}/agent/brief`, { headers: { Authorization: `Bearer ${token}` } });
  const body = await r.text();
  return { status: r.status, body };
};
const d1 = () => env.ACCOUNTS_DB!;
const brainIds = async () => (await listDurableObjectIds(env.BRAIN)).map((id) => id.toString()).sort();

describe('hosted on Workers', () => {
  it('healthz, config and session say hosted; GitHub without secrets is off', async () => {
    expect(await (await SELF.fetch(`${BASE}/healthz`)).json()).toEqual({ ok: true, mode: 'hosted' });
    const b = new Browser();
    expect((await b.req('GET', '/api/auth/config')).body).toMatchObject({ mode: 'hosted', providers: { password: true, google: true, github: false }, link_minutes: 30 });
    expect((await b.req('GET', '/api/session')).body).toMatchObject({ authenticated: false, mode: 'hosted' });
    expect((await b.req('GET', '/auth/github', undefined, {})).headers.get('location')).toBe(`${BASE}/#/signin?error=provider_off`);
    // Security headers on the account routes too.
    const r = await SELF.fetch(`${BASE}/api/auth/config`);
    expect(r.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    await r.arrayBuffer();
  });

  it('sign-up -> verify provisions a BrainDO bound to the user; agents get signed tokens', async () => {
    const { b, id } = await account('ada@example.com');
    await runInDurableObject(env.BRAIN.get(env.BRAIN.idFromName(id)), (_o, state) => {
      expect(new DoSqlDb(state.storage).prepare(`SELECT value FROM do_meta WHERE key = 'user_id'`).pluck().get()).toBe(id);
    });
    const created = await b.req('POST', '/api/agents', { name: 'Codex', kind: 'codex' });
    expect(created.status).toBe(201);
    expect(created.body.token).toMatch(new RegExp(`^cb_${id}_[0-9a-f]{64}_[0-9a-f]{32}$`));
    expect((await brief(created.body.token)).status).toBe(200);
    const s = await b.req('GET', '/api/session');
    expect(s.body).toMatchObject({ authenticated: true, user: { email: 'ada@example.com', email_verified: true } });
  });

  it('pre-hijack: a sign-up password waits on its link; the inbox owner clicking an attacker\'s link verifies nothing', async () => {
    const before = mailer.sent.length;
    await new Browser().req('POST', '/api/auth/signup', { email: 'hijack@example.com', password: 'attacker password 1' });
    const token = await link('hijack@example.com', 'verify', before);
    const victim = new Browser();
    expect((await victim.req('POST', '/api/auth/verify', { token })).body.code).toBe('password_required');
    const row = await d1().prepare('SELECT u.email_verified_at AS v, (SELECT COUNT(*) FROM password_credentials c WHERE c.user_id = u.id) AS creds FROM users u WHERE email = ?').bind('hijack@example.com').first();
    expect(row).toEqual({ v: null, creds: 0 });
  });

  it('unverified: a session, but no brain routes (no agents)', async () => {
    const b = new Browser();
    await b.req('POST', '/api/auth/signup', { email: 'bea@example.com', password: PW });
    await link('bea@example.com', 'verify'); // the account is made after the answer
    expect((await b.req('POST', '/api/login', { email: 'bea@example.com', password: PW })).status).toBe(200);
    const r = await b.req('POST', '/api/agents', { name: 'x', kind: 'other' });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('email_unverified');
  });

  it('enumeration-safe answers, and the per-account limit lives in D1 (it holds across AccountsDO shards)', async () => {
    await account('cy@example.com');
    const a = await new Browser().req('POST', '/api/auth/signup', { email: 'cy@example.com', password: 'other fine password' });
    const n = await new Browser().req('POST', '/api/auth/signup', { email: 'new-one@example.com', password: 'other fine password' });
    expect([a.status, a.body.status]).toEqual([n.status, n.body.status]);
    const wrong = await new Browser().req('POST', '/api/login', { email: 'cy@example.com', password: 'wrong password!' });
    const unknown = await new Browser().req('POST', '/api/login', { email: 'nobody@example.com', password: 'wrong password!' });
    expect([wrong.status, wrong.body]).toEqual([unknown.status, unknown.body]);
    for (let i = 0; i < 4; i++) await new Browser().req('POST', '/api/login', { email: 'cy@example.com', password: 'wrong password!' });
    const blocked = await new Browser().req('POST', '/api/login', { email: 'cy@example.com', password: PW });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    const rows = await d1().prepare('SELECT COUNT(*) AS n FROM auth_attempts WHERE key = ?').bind(`login-acct:${sha256('cy@example.com')}`).first<{ n: number }>();
    expect(rows!.n).toBeGreaterThanOrEqual(5);
  });

  it('forged, unsigned or unknown-user tokens: 401 and no Durable Object is created', async () => {
    const { id } = await account('dee@example.com');
    const before = await brainIds();
    for (const t of [
      newToken('u-ffffffffffffffffffffffff'),
      newSignedToken('u-ffffffffffffffffffffffff', 'worker-test-token-signing-key-0123456789'), // signed, but no such user
      newSignedToken(id, 'not-the-key-not-the-key-not-the-key-000'),
      `cb_${id}_${'a'.repeat(64)}_${'b'.repeat(32)}`,
    ]) {
      expect((await brief(t)).status, t).toBe(401);
      const m = await SELF.fetch(`${BASE}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: '{}' });
      expect(m.status).toBe(401);
      await m.arrayBuffer();
    }
    expect(await brainIds()).toEqual(before);
    // The founder's legacy self-host token shape is refused while no account holds "me" (no object made either).
    expect((await brief(newToken('me'))).status).toBe(401);
    expect(await brainIds()).toEqual(before);
  });

  it("user A's token can't read user B's brain; a spoofed session header is ignored", async () => {
    const A = await account('eli@example.com');
    const B = await account('fox@example.com');
    const tb = (await B.b.req('POST', '/api/agents', { name: 'B', kind: 'other' })).body.token;
    const ta = (await A.b.req('POST', '/api/agents', { name: 'A', kind: 'other' })).body.token;
    const r = await SELF.fetch(`${BASE}/agent/pull`, { method: 'POST', headers: { Authorization: `Bearer ${tb}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ items: [{ text: 'Fox invoices in CHF', topic: 'style' }] }) });
    expect(r.status).toBe(200);
    await r.arrayBuffer();
    expect((await brief(ta)).body).not.toContain('CHF');
    expect((await brief(tb)).body).toContain('CHF');
    expect((await brief(ta.replace(`cb_${A.id}_`, `cb_${B.id}_`))).status).toBe(401);
    const spoof = await new Browser().req('GET', '/api/brain', undefined, { 'X-CarryBrain-Session-Brain': B.id });
    expect(spoof.status).toBe(401);
    expect(JSON.stringify((await A.b.req('GET', '/api/brain')).body)).not.toContain('CHF');
  });

  it('a disabled user gets 401 for tokens and sessions', async () => {
    const { b, id } = await account('gil@example.com');
    const token = (await b.req('POST', '/api/agents', { name: 'G', kind: 'other' })).body.token;
    await d1().prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(new Date().toISOString(), id).run();
    expect((await brief(token)).status).toBe(401);
    expect((await b.req('GET', '/api/brain')).status).toBe(401);
  });

  it('Google sign-in (mocked): PKCE + state, a new user gets a brain', async () => {
    const b = new Browser();
    const start = await b.req('GET', '/auth/google', undefined, {});
    expect(start.status).toBe(302);
    expect(start.headers.get('set-cookie')).toMatch(/^cb_oauth_google=[^;]+; HttpOnly; SameSite=Lax; Path=\/auth\/google; Max-Age=600; Secure$/);
    const to = new URL(start.headers.get('location')!);
    oauthCodes.set('w-code', { sub: 'g-hal', email: 'hal@example.com', verified: true, challenge: to.searchParams.get('code_challenge')! });
    const bad = await new Browser().req('GET', `/auth/google/callback?code=w-code&state=${to.searchParams.get('state')}`, undefined, {});
    expect(bad.headers.get('location')).toContain('error=oauth_state'); // another browser: no state cookie
    const back = await b.req('GET', `/auth/google/callback?code=w-code&state=${to.searchParams.get('state')}`, undefined, {});
    expect(back.headers.get('location')).toBe(`${BASE}/#/`);
    expect((await b.req('GET', '/api/me')).body).toMatchObject({ email: 'hal@example.com', brain_ready: true, providers: ['google'] });
    expect((await b.req('GET', '/api/brain')).status).toBe(200);
  });

  it('the nightly backup enumerates users from D1 ("me" only while an account holds it, not for FOUNDER_EMAIL alone)', async () => {
    const { id } = await account('ivo@example.com');
    const ids = await userDirectory(env).userIds();
    expect(ids).toContain(id);
    expect(ids).not.toContain('me'); // FOUNDER_EMAIL is set, but no account holds "me"
    expect(await listDurableObjectIds(env.BRAIN)).not.toContainEqual(env.BRAIN.idFromName('me'));
    const r = await runNightlyBackups(env, Date.parse('2026-12-01T03:17:00Z'), userDirectory(env));
    expect(r.written.map((w) => w.key)).toContain(`brains/${id}/2026-12-01.json.gz`);
    expect(await env.BACKUPS.head(`brains/${id}/2026-12-01.json.gz`)).not.toBeNull();
  });

  it('account delete: BrainDO storage, RestoreLogDO, R2 backups and D1 rows all go; tokens die', async () => {
    const { b, id } = await account('jay@example.com');
    const token = (await b.req('POST', '/api/agents', { name: 'J', kind: 'other' })).body.token;
    await env.BACKUPS.put(`brains/${id}/2026-11-30.json.gz`, 'x');
    await env.BACKUPS.put(`brains/${id}/pre-restore-2026-11-30T10-00-00-000Z.json.gz`, 'y');
    await env.BACKUPS.put('brains/someone-else/2026-11-30.json.gz', 'z');
    expect((await b.req('POST', '/api/account/delete', { password: 'wrong password!' })).body.code).toBe('wrong_password');
    const d = await b.req('POST', '/api/account/delete', { password: PW });
    expect(d.status).toBe(200);
    expect((await env.BACKUPS.list({ prefix: `brains/${id}/` })).objects).toHaveLength(0);
    expect(await env.BACKUPS.head('brains/someone-else/2026-11-30.json.gz')).not.toBeNull();
    await runInDurableObject(env.BRAIN.get(env.BRAIN.idFromName(id)), (_o, state) => {
      const tables = new DoSqlDb(state.storage).prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('facts','agents','do_meta')`).all();
      expect(tables).toEqual([]);
    });
    await runInDurableObject(env.RESTORE_LOG.get(env.RESTORE_LOG.idFromName(id)), (_o, state) => {
      expect(new DoSqlDb(state.storage).prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'restore_log'`).all()).toEqual([]);
    });
    for (const t of ['users WHERE id = ?', 'identities WHERE user_id = ?', 'password_credentials WHERE user_id = ?', 'email_tokens WHERE user_id = ?']) {
      expect((await d1().prepare(`SELECT COUNT(*) AS n FROM ${t}`).bind(id).first<{ n: number }>())!.n, t).toBe(0);
    }
    expect((await brief(token)).status).toBe(401);
    expect((await b.req('GET', '/api/me')).status).toBe(401);
    expect(await userDirectory(env).userIds()).not.toContain(id);
  });

  it('caps: the agent limit is on in hosted BrainDOs', async () => {
    const { b } = await account('kai@example.com');
    for (let i = 0; i < HOSTED_LIMITS.agents; i++) expect((await b.req('POST', '/api/agents', { name: `a${i}`, kind: 'other' })).status).toBe(201);
    const over = await b.req('POST', '/api/agents', { name: 'over', kind: 'other' });
    expect([over.status, over.body.code]).toEqual([403, 'limit_agents']);
  });

  it('the founder takes over brain "me": its self-host tokens keep working, new ones are signed for "me"', async () => {
    // The brain from the self-host era, with an agent and its unsigned token.
    const legacy = newToken('me');
    const me = env.BRAIN.get(env.BRAIN.idFromName('me'));
    await me.provision('me');
    await runInDurableObject(me, (_o, state) => {
      new DoSqlDb(state.storage).prepare(`INSERT INTO agents (name, kind, token_hash, scope, created_at) VALUES ('Claude Code', 'claude_code', ?, 'write', ?)`).run(sha256(legacy), new Date().toISOString());
    });
    expect((await brief(legacy)).status).toBe(401); // nobody owns "me" yet
    const f = await account('Founder@example.com');
    expect(f.id).toMatch(/^u-/);
    const agents = (await f.b.req('GET', '/api/agents')).body.agents.map((a: any) => a.name);
    expect(agents).toContain('Claude Code');
    expect((await brief(legacy)).status).toBe(200);
    const fresh = (await f.b.req('POST', '/api/agents', { name: 'OpenBot', kind: 'openbot' })).body.token;
    expect(fresh).toMatch(/^cb_me_[0-9a-f]{64}_[0-9a-f]{32}$/);
    expect((await brief(fresh)).status).toBe(200);
    expect((await d1().prepare(`SELECT id FROM users WHERE brain_id = 'me'`).all()).results).toEqual([{ id: f.id }]);
  });

  it('finding 11: over https the session, signup and device cookies are __Host- prefixed (Secure, Path=/, no Domain)', async () => {
    const b = new Browser();
    const up = await b.req('POST', '/api/auth/signup', { email: 'hostp@example.com', password: PW });
    expect(up.headers.getSetCookie()[0]).toMatch(/^__Host-cb_signup=[\w-]{43}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=604800; Secure$/);
    const v = await b.req('POST', '/api/auth/verify', { token: await link('hostp@example.com', 'verify') });
    const cookies = v.headers.getSetCookie();
    expect(cookies.map((c) => c.split('=')[0])).toEqual(['__Host-cb_session', '__Host-cb_device']);
    for (const c of cookies) expect(c).toMatch(/^[^;]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+; Secure$/);
    expect((await b.req('GET', '/api/brain')).status).toBe(200); // the front reads the __Host- session cookie
    const plain = new Browser();
    plain.jar.set('cb_session', b.jar.get('__Host-cb_session')!); // the unprefixed name is not read over https
    expect((await plain.req('GET', '/api/me')).status).toBe(401);
  });

  it('finding 1: on Workers no PBKDF2 call asks for more than 100,000 iterations (sign-up, verify, sign-in)', async () => {
    const subtle = crypto.subtle;
    const real = subtle.deriveBits.bind(subtle);
    const asked: number[] = [];
    (subtle as any).deriveBits = async (alg: any, key: CryptoKey, len: number) => {
      asked.push(alg.iterations);
      if (alg.iterations > 100_000) throw new DOMException('iteration counts above 100000 are not supported', 'NotSupportedError');
      return real(alg, key, len);
    };
    try {
      await account('iter@example.com');
      expect((await new Browser().req('POST', '/api/login', { email: 'iter@example.com', password: PW })).status).toBe(200);
      expect((await new Browser().req('POST', '/api/login', { email: 'nobody-iter@example.com', password: PW })).status).toBe(401);
    } finally { (subtle as any).deriveBits = real; }
    expect(asked.length).toBeGreaterThanOrEqual(6 * 3);
    expect(Math.max(...asked)).toBeLessThanOrEqual(100_000);
  });

  it('finding 7: each AccountsDO shard rations password hashes in memory: 429 busy with retry_after', async () => {
    for (let n = 0; n < ACCOUNT_SHARDS; n++) {
      await runInDurableObject(env.ACCOUNTS.get(env.ACCOUNTS.idFromName(`accounts-${n}`)), (obj: AccountsDO) => { obj.hashGate = new TokenBucket(0.001, 1); });
    }
    const out = [];
    // ACCOUNT_SHARDS + 2 sign-ins over ACCOUNT_SHARDS shards with one slot each: at least two are turned away.
    for (let i = 0; i < ACCOUNT_SHARDS + 2; i++) out.push(await new Browser().req('POST', '/api/login', { email: 'gate@example.com', password: 'wrong password!' }));
    const busy = out.filter((r) => r.body.code === 'busy');
    expect(busy.length).toBeGreaterThanOrEqual(2);
    expect(busy[0].status).toBe(429);
    expect(busy[0].body.retry_after).toBeGreaterThan(0);
    expect(busy[0].headers.get('retry-after')).toBeTruthy();
    for (let n = 0; n < ACCOUNT_SHARDS; n++) {
      await runInDurableObject(env.ACCOUNTS.get(env.ACCOUNTS.idFromName(`accounts-${n}`)), (obj: AccountsDO) => { obj.hashGate = undefined; });
    }
  });

  it('finding 2: account delete can be retried after a partial failure (BrainDO already destroyed)', async () => {
    const { b, id } = await account('retry@example.com');
    const stub = env.BRAIN.get(env.BRAIN.idFromName(id));
    expect(await stub.destroy(id)).toBe(true); // a first try got this far, then failed later (RestoreLogDO, R2 or D1)
    expect(await stub.destroy(id)).toBe(true); // and again: no "no such table"
    await env.BACKUPS.put(`brains/${id}/2026-11-30.json.gz`, 'x');
    const d = await b.req('POST', '/api/account/delete', { password: PW });
    expect([d.status, d.body]).toEqual([200, { deleted: true }]);
    expect((await env.BACKUPS.list({ prefix: `brains/${id}/` })).objects).toHaveLength(0);
    expect((await d1().prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?').bind(id).first<{ n: number }>())!.n).toBe(0);
  });

  it('finding 3 + 8 + 9: the founder\'s "me": no caps, only recorded cb_me_ tokens pass, and after a delete it stays gone until re-provisioned', async () => {
    // The founder from the test above holds "me" (with its recorded self-host token).
    const f = new Browser();
    expect((await f.req('POST', '/api/login', { email: 'founder@example.com', password: PW })).status).toBe(200);
    expect((await f.req('GET', '/api/me')).body.limits).toBeNull();
    expect((await brief(newToken('me'))).status).toBe(401); // made up: refused at the front
    expect((await d1().prepare(`SELECT COUNT(*) AS n FROM legacy_tokens WHERE brain_id = 'me'`).first<{ n: number }>())!.n).toBe(1);
    for (let i = 0; i < HOSTED_LIMITS.agents; i++) expect((await f.req('POST', '/api/agents', { name: `f${i}`, kind: 'other' })).status).toBe(201);
    expect((await f.req('GET', '/api/agents')).body.agents.length).toBeGreaterThan(HOSTED_LIMITS.agents);
    expect(await userDirectory(env).userIds()).toContain('me');

    expect((await f.req('POST', '/api/account/delete', { password: PW })).status).toBe(200);
    expect(await userDirectory(env).userIds()).not.toContain('me'); // the nightly backup no longer brings it back
    expect((await d1().prepare(`SELECT COUNT(*) AS n FROM legacy_tokens`).first<{ n: number }>())!.n).toBe(0);

    // The founder signs up again: "me" is provisioned again (the same object instance), empty.
    const sentBefore = mailer.sent.length;
    const again = new Browser();
    expect((await again.req('POST', '/api/auth/signup', { email: 'founder@example.com', password: PW })).status).toBe(200);
    expect((await again.req('POST', '/api/auth/verify', { token: await link('founder@example.com', 'verify', sentBefore) })).status).toBe(200);
    expect((await again.req('GET', '/api/me')).body).toMatchObject({ brain_ready: true, limits: null });
    expect((await again.req('GET', '/api/agents')).body.agents).toEqual([]);
    expect(await userDirectory(env).userIds()).toContain('me');
  });

  it('MAX_USERS: sign-up says the beta is full', async () => {
    const now = new Date().toISOString();
    const stmts = [];
    for (let i = 0; i < 50; i++) stmts.push(d1().prepare('INSERT INTO users (id, email, email_verified_at, created_at) VALUES (?, ?, ?, ?)').bind(`u-fill${String(i).padStart(20, '0')}`, `fill${i}@example.com`, now, now));
    await d1().batch(stmts);
    const r = await new Browser().req('POST', '/api/auth/signup', { email: 'late@example.com', password: PW });
    expect([r.status, r.body.code]).toEqual([403, 'beta_full']);
    expect((await new Browser().req('GET', '/api/auth/config')).body.beta_full).toBe(true);
  });
});
