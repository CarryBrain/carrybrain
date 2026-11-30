// Hosted mode on Node (CARRYBRAIN_MODE=hosted): accounts, sessions, Google/GitHub with mocked providers, signed agent
// tokens, one brain per user, caps, account delete and the founder's "me" brain. The account code is the same module
// the Worker runs (src/hosted/); worker/test/hosted/ checks the Workers wiring.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/server.js';
import { Tenancy } from '../src/tenancy.js';
import type { Config } from '../src/config.js';
import { MemoryMailer } from '../src/hosted/mailer.js';
import { createNodeHosted } from '../src/hosted/node.js';
import { Accounts, hostedConfigFromEnv, ipBudgetKey, type AccountsDeps, type HostedConfig } from '../src/hosted/accounts.js';
import { AccountStore } from '../src/hosted/store.js';
import { normalizeEmail } from '../src/hosted/store.js';
import { asyncSql, runMigrationsAsync } from '../src/sql.js';
import { CURRENT_PARAMS, DUMMY_RECORD, PBKDF2_COST, PBKDF2_ITERATIONS, PBKDF2_ROUNDS, hashPassword, needsRehash, passwordProblem, verifyPassword } from '../src/hosted/password.js';
import { newSignedToken, newToken, verifySignedToken } from '../src/tokens.js';
import { pkceChallenge } from '../src/hosted/oauth.js';
import { HOSTED_LIMITS } from '../src/brain.js';

const PW = 'a fine long password';
const H = { 'Content-Type': 'application/json', 'X-CarryBrain': '1' };

/** Google and GitHub, mocked. Each code maps to a profile; PKCE is checked like Google does. */
class Providers {
  codes = new Map<string, { sub: string; email: string; verified: boolean; challenge?: string }>();
  calls: string[] = [];
  turnstile: Array<Record<string, string>> = [];
  fetch = (async (input: any, init?: any) => {
    const url = String(input instanceof Request ? input.url : input);
    this.calls.push(url);
    const body = new URLSearchParams(init?.body ?? '');
    const auth = String(init?.headers?.Authorization ?? '');
    const ok = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url === 'https://oauth2.googleapis.com/token' || url === 'https://github.com/login/oauth/access_token') {
      const c = this.codes.get(body.get('code') ?? '');
      if (!c || body.get('client_secret') !== 'secret') return new Response('{"error":"invalid_grant"}', { status: 400 });
      if (c.challenge && pkceChallenge(body.get('code_verifier') ?? '') !== c.challenge) return new Response('{"error":"invalid_grant"}', { status: 400 });
      return ok({ access_token: `at-${body.get('code')}` });
    }
    const c = this.codes.get(auth.replace('Bearer at-', ''));
    if (!c && url !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify') return new Response('{}', { status: 401 });
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') return ok({ sub: c!.sub, email: c!.email, email_verified: c!.verified });
    if (url === 'https://api.github.com/user') return ok({ id: Number(c!.sub), login: 'someone' });
    if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      this.turnstile.push(Object.fromEntries(body));
      return ok({ success: body.get('secret') === 'ts-secret' && body.get('response') === 'good-token' });
    }
    if (url === 'https://api.github.com/user/emails') {
      return ok([{ email: 'other@example.com', primary: false, verified: true }, { email: c!.email, primary: true, verified: c!.verified }]);
    }
    return new Response('not mocked', { status: 404 });
  }) as typeof fetch;
}

let dir: string;
let tenancy: Tenancy;
let server: Server;
let base: string;
let mailer: MemoryMailer;
const providers = new Providers();
// The global limits (sign-ups per hour, hashes per second) are raised here; their own tests lower them.
const config = { maxUsers: 1000, founderEmail: 'founder@example.com' as string | undefined, signupsPerHour: 100_000, hashesPerSecond: 100_000 };

async function start(env: Record<string, string> = {}, cfgOver: Partial<typeof config & HostedConfig> = {}) {
  dir = mkdtempSync(join(tmpdir(), 'cb-hosted-'));
  tenancy = new Tenancy(dir);
  mailer = new MemoryMailer();
  const cfg: Config = { mode: 'hosted', dataDir: dir, port: 0, host: '127.0.0.1', publicUrl: 'http://localhost:7411', adminPassword: undefined, trustProxy: { kind: 'proxy', hops: 1 } };
  server = createApp(cfg, tenancy, {
    hosted: {
      env: { SESSION_SECRET: 's'.repeat(40), TOKEN_SIGNING_KEY: 'k'.repeat(40), GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'secret', GITHUB_CLIENT_ID: 'hid', GITHUB_CLIENT_SECRET: 'secret', ...env },
      mailer, fetch: providers.fetch, config: { ...config, ...cfgOver },
    },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
beforeAll(() => start());
afterAll(() => { server.close(); tenancy.close(); rmSync(dir, { recursive: true, force: true }); });

let ipN = 0;
const freshIp = () => `198.51.100.${++ipN}`;

/** A browser: keeps cookies (by name), talks to /api with the CSRF header. Each gets its own client address. */
class Browser {
  jar = new Map<string, string>();
  constructor(readonly ip = freshIp()) {}
  cookie() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '); }
  keep(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      const [k, v] = [kv.slice(0, i), kv.slice(i + 1)];
      if (/Max-Age=0/.test(c)) this.jar.delete(k); else this.jar.set(k, v);
    }
  }
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = H) {
    const res = await fetch(`${base}${path}`, {
      method, redirect: 'manual',
      headers: { ...headers, cookie: this.cookie(), 'X-Forwarded-For': this.ip },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    this.keep(res);
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() as any : await res.text() };
  }
}

const lastLink = (to: string, kind: 'verify' | 'reset') => {
  const m = [...mailer.sent].reverse().find((x) => x.to === to && x.text.includes(`/#/${kind}/`));
  return m ? /\/#\/(?:verify|reset)\/([A-Za-z0-9_-]+)/.exec(m.text)![1] : null;
};
const mailsTo = (to: string) => mailer.sent.filter((m) => m.to === to);

/** Signs up and verifies: a signed-in browser with a brain. */
async function account(email: string, b = new Browser()) {
  expect((await b.req('POST', '/api/auth/signup', { email, password: PW })).status).toBe(200);
  const r = await b.req('POST', '/api/auth/verify', { token: lastLink(email.trim().toLowerCase(), 'verify') });
  expect(r.status).toBe(200);
  return b;
}

async function mcp(token: string) {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(transport);
  return client;
}
const call = async (c: Client, name: string, args: Record<string, unknown>) => JSON.parse(((await c.callTool({ name, arguments: args })).content as any)[0].text);

describe('PBKDF2 passwords', () => {
  it('6 chained rounds of 100,000 SHA-256 iterations (600,000 in all), 16-byte salt, 256 bits; verifies, refuses, rehashes weaker params', async () => {
    expect([PBKDF2_ROUNDS, PBKDF2_ITERATIONS, PBKDF2_COST]).toEqual([6, 100_000, 600_000]);
    expect(CURRENT_PARAMS).toEqual({ alg: 'pbkdf2c-sha256', rounds: 6, iterations: 100_000, bits: 256 });
    const a = await hashPassword(PW);
    const b = await hashPassword(PW);
    expect(Buffer.from(a.salt, 'base64')).toHaveLength(16);
    expect(a.hash).toMatch(/^pbkdf2c-sha256\$6x100000\$[A-Za-z0-9+/]{43}=$/); // the params live in the hash string
    expect(Buffer.from(a.hash.split('$')[2], 'base64')).toHaveLength(32);
    expect(a.salt).not.toBe(b.salt); // per-user salt
    expect(a.hash).not.toBe(b.hash);
    expect(await verifyPassword(PW, a)).toBe(true);
    expect(await verifyPassword(PW + 'x', a)).toBe(false);
    expect(await verifyPassword(PW, DUMMY_RECORD)).toBe(false);
    expect(DUMMY_RECORD.hash.startsWith('pbkdf2c-sha256$6x100000$')).toBe(true); // unknown emails pay the same cost
    expect(needsRehash(a)).toBe(false);
    const weaker = await hashPassword(PW, { rounds: 2, iterations: 1000, bits: 256 });
    expect(await verifyPassword(PW, weaker)).toBe(true);
    expect(needsRehash(weaker)).toBe(true);
    // The first format (one call, params as JSON) still verifies, and is always rehashed.
    const salt = Buffer.alloc(16, 3);
    const legacyBits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 1000 },
      await crypto.subtle.importKey('raw', new TextEncoder().encode(PW), 'PBKDF2', false, ['deriveBits']), 256);
    const old = { hash: Buffer.from(legacyBits).toString('base64'), salt: salt.toString('base64'), params: JSON.stringify({ alg: 'pbkdf2-sha256', iterations: 1000, bits: 256 }) };
    expect(await verifyPassword(PW, old)).toBe(true);
    expect(await verifyPassword(PW + 'x', old)).toBe(false);
    expect(needsRehash(old)).toBe(true);
    // Matches a known PBKDF2-SHA256 vector (RFC 7914 section 11, c=1).
    const v = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode('salt'), iterations: 1 },
      await crypto.subtle.importKey('raw', new TextEncoder().encode('passwd'), 'PBKDF2', false, ['deriveBits']), 512);
    expect(Buffer.from(v).toString('hex').slice(0, 32)).toBe('55ac046e56e3089fec1691c22544b605');
  });

  it('policy: 10 to 256 characters, not a very common one, not the email', () => {
    expect(passwordProblem('short')?.code).toBe('password_too_short');
    expect(passwordProblem('x'.repeat(9) + 'y')).toBeNull();
    expect(passwordProblem('é'.repeat(257))?.code).toBe('password_too_long');
    expect(passwordProblem('Password123')?.code).toBe('password_common');
    expect(passwordProblem('aaaaaaaaaaaaaa')?.code).toBe('password_common');
    expect(passwordProblem('someone@example.com', 'someone@example.com')?.code).toBe('password_is_email');
    expect(passwordProblem(undefined)?.code).toBe('password_too_short');
  });
});

describe('sign-up, verify, sign-in, reset', () => {
  it('config and session say hosted, with the providers that are on', async () => {
    const b = new Browser();
    const s = await b.req('GET', '/api/session');
    expect(s.body).toMatchObject({ authenticated: false, mode: 'hosted', user: null, providers: { password: true, google: true, github: true }, beta_full: false });
    const c = await b.req('GET', '/api/auth/config');
    expect(c.body).toMatchObject({ mode: 'hosted', password: { min: 10, max: 256 }, link_minutes: 30 });
  });

  it('sign-up -> unverified (no brain) -> verify link signs in and provisions the brain', async () => {
    const b = new Browser();
    const r = await b.req('POST', '/api/auth/signup', { email: 'Ada@Example.com ', password: PW });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, status: 'check_email', email: 'ada@example.com' });
    expect(r.headers.get('set-cookie')).not.toMatch(/cb_session=/); // no session from sign-up (only the signup cookie)
    const token = lastLink('ada@example.com', 'verify')!;
    expect(token).toBeTruthy();
    expect(mailsTo('ada@example.com')[0].text).toContain('30 minutes');

    // Signed in before verifying: a session, but no brain routes and no agents.
    expect((await b.req('POST', '/api/login', { email: 'ada@example.com', password: PW })).body.user.email_verified).toBe(false);
    const agents = await b.req('POST', '/api/agents', { name: 'x', kind: 'other' });
    expect(agents.status).toBe(403);
    expect(agents.body.code).toBe('email_unverified');
    expect((await b.req('GET', '/api/me')).body).toMatchObject({ email_verified: false, brain_ready: false });

    const v = await b.req('POST', '/api/auth/verify', { token });
    expect(v.status).toBe(200);
    expect(v.body.user).toMatchObject({ email: 'ada@example.com', email_verified: true });
    const me = (await b.req('GET', '/api/me')).body;
    expect(me).toMatchObject({ email_verified: true, brain_ready: true, has_password: true, providers: ['password'], limits: HOSTED_LIMITS });
    expect(existsSync(join(dir, 'brains', `${me.id}.sqlite`))).toBe(true);
    expect((await b.req('GET', '/api/brain')).status).toBe(200);
    // Single use.
    const again = await new Browser().req('POST', '/api/auth/verify', { token });
    expect(again.body.code).toBe('link_used');
    expect((await new Browser().req('POST', '/api/auth/verify', { token: 'x'.repeat(43) })).body.code).toBe('link_invalid');
  });

  it('the verify link expires after 30 minutes', async () => {
    const b = new Browser();
    await b.req('POST', '/api/auth/signup', { email: 'late@example.com', password: PW });
    const token = lastLink('late@example.com', 'verify')!;
    // Move the token's expiry into the past directly in the directory.
    const db = (await import('better-sqlite3')).default;
    const d = new db(join(dir, 'accounts.sqlite'));
    d.prepare('UPDATE email_tokens SET expires_at = ? WHERE purpose = ?').run(new Date(Date.now() - 1000).toISOString(), 'verify');
    const row = d.prepare('SELECT expires_at, created_at FROM email_tokens ORDER BY created_at DESC LIMIT 1').get() as any;
    d.close();
    expect(row).toBeTruthy();
    expect((await b.req('POST', '/api/auth/verify', { token })).body.code).toBe('link_expired');
  });

  it('sign-in: right password works, wrong and unknown get the same 401', async () => {
    await account('bob@example.com');
    const b = new Browser();
    const ok = await b.req('POST', '/api/login', { email: 'BOB@example.com', password: PW });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('set-cookie')).toMatch(/^cb_session=u-[0-9a-f]{24}\.\d+\.\d+\.[\w-]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=1209600/);
    const wrong = await new Browser().req('POST', '/api/login', { email: 'bob@example.com', password: 'not the password' });
    const unknown = await new Browser().req('POST', '/api/login', { email: 'nobody@example.com', password: 'not the password' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
    expect(wrong.body.code).toBe('wrong_credentials');
  });

  it('enumeration-safe: sign-up, resend and forgot answer the same for existing and new emails', async () => {
    await account('carol@example.com');
    const before = mailer.sent.length;
    const existing = await new Browser().req('POST', '/api/auth/signup', { email: 'carol@example.com', password: 'another fine password' });
    const fresh = await new Browser().req('POST', '/api/auth/signup', { email: 'dave@example.com', password: 'another fine password' });
    expect(existing.status).toBe(fresh.status);
    expect(Object.keys(existing.body)).toEqual(Object.keys(fresh.body));
    expect(existing.body.status).toBe(fresh.body.status);
    // The owner gets an "already have an account" note; the password did NOT change.
    expect(mailer.sent.slice(before).find((m) => m.to === 'carol@example.com')?.subject).toBe('You already have a CarryBrain account');
    expect((await new Browser().req('POST', '/api/login', { email: 'carol@example.com', password: PW })).status).toBe(200);
    expect((await new Browser().req('POST', '/api/login', { email: 'carol@example.com', password: 'another fine password' })).status).toBe(401);
    for (const path of ['/api/auth/forgot', '/api/auth/verify/resend']) {
      const a = await new Browser().req('POST', path, { email: 'carol@example.com' });
      const n = await new Browser().req('POST', path, { email: 'nobody-here@example.com' });
      expect(a.status, path).toBe(200);
      expect(a.body, path).toEqual(n.body);
    }
    expect(mailsTo('nobody-here@example.com')).toHaveLength(0);
  });

  it('forgot -> reset: single use, ends every session, signs in with the new password', async () => {
    const b1 = await account('erin@example.com');
    const b2 = new Browser();
    expect((await b2.req('POST', '/api/login', { email: 'erin@example.com', password: PW })).status).toBe(200);
    await new Browser().req('POST', '/api/auth/forgot', { email: 'erin@example.com' });
    const token = lastLink('erin@example.com', 'reset')!;
    expect(mailsTo('erin@example.com').at(-1)!.text).toContain('30 minutes');
    const weak = await new Browser().req('POST', '/api/auth/reset', { token, password: 'short' });
    expect(weak.body.code).toBe('password_too_short');
    const b3 = new Browser();
    const r = await b3.req('POST', '/api/auth/reset', { token, password: 'a brand new password' });
    expect(r.status).toBe(200);
    expect((await b1.req('GET', '/api/me')).status).toBe(401); // every older session ended
    expect((await b2.req('GET', '/api/me')).status).toBe(401);
    expect((await b3.req('GET', '/api/me')).status).toBe(200);
    expect((await new Browser().req('POST', '/api/auth/reset', { token, password: 'yet another password' })).body.code).toBe('link_used');
    expect((await new Browser().req('POST', '/api/login', { email: 'erin@example.com', password: PW })).status).toBe(401);
    expect((await new Browser().req('POST', '/api/login', { email: 'erin@example.com', password: 'a brand new password' })).status).toBe(200);
  });

  it('sign-out ends every session of that user', async () => {
    const b1 = await account('fay@example.com');
    const b2 = new Browser();
    await b2.req('POST', '/api/login', { email: 'fay@example.com', password: PW });
    expect((await b1.req('POST', '/api/logout', {})).body).toEqual({ authenticated: false });
    expect((await b2.req('GET', '/api/me')).status).toBe(401);
  });

  it('CSRF rules: X-CarryBrain, strict JSON, Origin', async () => {
    const b = new Browser();
    expect((await b.req('POST', '/api/login', { email: 'bob@example.com', password: PW }, { 'Content-Type': 'application/json' })).status).toBe(403);
    expect((await b.req('POST', '/api/login', { email: 'bob@example.com', password: PW }, { 'Content-Type': 'text/plain', 'X-CarryBrain': '1' })).status).toBe(415);
    expect((await b.req('POST', '/api/auth/signup', { email: 'z@example.com', password: PW }, { ...H, Origin: 'https://evil.example' })).status).toBe(403);
    expect((await b.req('POST', '/api/login', { email: 'bob@example.com', password: PW }, { ...H, Origin: 'http://localhost:7411' })).status).toBe(200);
  });
});

describe('rate limits', () => {
  it('per account: backoff after 5 failures, from any address; the right password then waits too', async () => {
    await account('gus@example.com');
    for (let i = 0; i < 5; i++) expect((await new Browser().req('POST', '/api/login', { email: 'gus@example.com', password: 'wrong password!' })).status).toBe(401);
    const blocked = await new Browser().req('POST', '/api/login', { email: 'gus@example.com', password: PW });
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('rate_limited');
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    // The same for an email with no account: the limit is keyed by email, not by user.
    for (let i = 0; i < 5; i++) await new Browser().req('POST', '/api/login', { email: 'ghost@example.com', password: 'wrong password!' });
    expect((await new Browser().req('POST', '/api/login', { email: 'ghost@example.com', password: 'wrong password!' })).status).toBe(429);
  });

  it('per IP: backoff after 10 failures from one address, across accounts', async () => {
    const b = new Browser();
    for (let i = 0; i < 10; i++) expect((await b.req('POST', '/api/login', { email: `spray${i}@example.com`, password: 'wrong password!' })).status).toBe(401);
    expect((await b.req('POST', '/api/login', { email: 'bob@example.com', password: PW })).status).toBe(429);
    expect((await new Browser().req('POST', '/api/login', { email: 'bob@example.com', password: PW })).status).toBe(200);
  });

  it('sign-ups and emails are capped per IP; one user gets at most one email a minute', async () => {
    const b = new Browser();
    await b.req('POST', '/api/auth/forgot', { email: 'bob@example.com' });
    const n = mailsTo('bob@example.com').length;
    await b.req('POST', '/api/auth/forgot', { email: 'bob@example.com' });
    expect(mailsTo('bob@example.com').length).toBe(n); // a minute apart
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await b.req('POST', '/api/auth/forgot', { email: `x${i}@example.com` })).status;
    expect(last).toBe(429);
  });
});

describe('Google and GitHub (mocked providers)', () => {
  /** Starts the flow, plays the provider, calls back. */
  async function oauth(b: Browser, p: 'google' | 'github', profile: { sub: string; email: string; verified: boolean }, opts: { intent?: string; tamper?: boolean; noCookie?: boolean } = {}) {
    const start = await b.req('GET', `/auth/${p}${opts.intent ? `?intent=${opts.intent}` : ''}`, undefined, {});
    expect(start.status).toBe(302);
    const to = new URL(start.headers.get('location')!);
    const state = to.searchParams.get('state')!;
    const code = `code-${Math.random().toString(36).slice(2)}`;
    providers.codes.set(code, { ...profile, challenge: to.searchParams.get('code_challenge') ?? undefined });
    if (opts.noCookie) b.jar.delete(`cb_oauth_${p}`);
    const back = await b.req('GET', `/auth/${p}/callback?code=${code}&state=${opts.tamper ? state + 'x' : state}`, undefined, {});
    expect(back.status).toBe(302);
    return { to, location: back.headers.get('location')!, setCookies: back.headers.getSetCookie() };
  }

  it('Google: PKCE S256 + state in a Lax, HttpOnly cookie; a new verified user gets an account and a brain', async () => {
    const b = new Browser();
    const r = await oauth(b, 'google', { sub: 'g-1', email: 'hana@example.com', verified: true });
    expect(r.to.origin + r.to.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(r.to.searchParams.get('code_challenge_method')).toBe('S256');
    expect(r.to.searchParams.get('redirect_uri')).toBe('http://localhost:7411/auth/google/callback');
    expect(r.location).toBe('http://localhost:7411/#/');
    expect((await b.req('GET', '/api/me')).body).toMatchObject({ email: 'hana@example.com', email_verified: true, brain_ready: true, has_password: false, providers: ['google'] });
    // The start response's state cookie.
    const start = await new Browser().req('GET', '/auth/google', undefined, {});
    expect(start.headers.get('set-cookie')).toMatch(/^cb_oauth_google=[^;]+; HttpOnly; SameSite=Lax; Path=\/auth\/google; Max-Age=600$/);
  });

  it('state: a wrong state or a missing cookie is refused; PKCE: the verifier must match', async () => {
    expect((await oauth(new Browser(), 'google', { sub: 'g-2', email: 'ivy@example.com', verified: true }, { tamper: true })).location).toContain('error=oauth_state');
    expect((await oauth(new Browser(), 'google', { sub: 'g-2', email: 'ivy@example.com', verified: true }, { noCookie: true })).location).toContain('error=oauth_state');
    // A code bound to another challenge fails at the token endpoint.
    const b = new Browser();
    const start = await b.req('GET', '/auth/google', undefined, {});
    const state = new URL(start.headers.get('location')!).searchParams.get('state');
    providers.codes.set('stolen', { sub: 'g-2', email: 'ivy@example.com', verified: true, challenge: 'someone-elses-challenge' });
    const back = await b.req('GET', `/auth/google/callback?code=stolen&state=${state}`, undefined, {});
    expect(back.headers.get('location')).toContain('error=oauth_failed');
    expect((await new Browser().req('POST', '/api/login', { email: 'ivy@example.com', password: PW })).status).toBe(401);
  });

  it('only verified provider emails count (Google email_verified, GitHub primary+verified)', async () => {
    expect((await oauth(new Browser(), 'google', { sub: 'g-3', email: 'jo@example.com', verified: false })).location).toContain('error=provider_email_unverified');
    expect((await oauth(new Browser(), 'github', { sub: '33', email: 'jo@example.com', verified: false })).location).toContain('error=provider_email_unverified');
    const b = new Browser();
    expect((await oauth(b, 'github', { sub: '34', email: 'jo@example.com', verified: true })).location).toBe('http://localhost:7411/#/');
    expect((await b.req('GET', '/api/me')).body.email).toBe('jo@example.com'); // the primary one, not other@example.com
  });

  it('linking: a verified password account gets Google linked; an unverified one is taken over by the verified provider email', async () => {
    await account('kim@example.com');
    const b = new Browser();
    expect((await oauth(b, 'google', { sub: 'g-kim', email: 'kim@example.com', verified: true })).location).toBe('http://localhost:7411/#/');
    const me = (await b.req('GET', '/api/me')).body;
    expect(me.providers).toEqual(['google', 'password']);
    // Someone signs up with lee@ and never verifies (and holds an unverified session). Lee then uses Google, which
    // proves the inbox: Lee gets the account; the sign-up's pending password, links and sessions are gone.
    const squatter = new Browser();
    await squatter.req('POST', '/api/auth/signup', { email: 'lee@example.com', password: 'attacker password' });
    const squatLink = lastLink('lee@example.com', 'verify')!;
    expect((await squatter.req('POST', '/api/login', { email: 'lee@example.com', password: 'attacker password' })).status).toBe(200);
    const lee = new Browser();
    expect((await oauth(lee, 'google', { sub: 'g-lee', email: 'lee@example.com', verified: true })).location).toBe('http://localhost:7411/#/');
    expect((await lee.req('GET', '/api/me')).body).toMatchObject({ email: 'lee@example.com', email_verified: true, brain_ready: true, has_password: false, providers: ['google'] });
    expect((await squatter.req('GET', '/api/me')).status).toBe(401); // the epoch was bumped
    expect((await new Browser().req('POST', '/api/login', { email: 'lee@example.com', password: 'attacker password' })).status).toBe(401);
    expect((await squatter.req('POST', '/api/auth/verify', { token: squatLink })).body.code).toBe('link_invalid');
    // A second Google sign-in reuses the identity.
    const again = new Browser();
    await oauth(again, 'google', { sub: 'g-kim', email: 'kim@example.com', verified: true });
    expect((await again.req('GET', '/api/me')).body.id).toBe(me.id);
  });

  it('a provider without secrets is off: the flag is false and the route says provider_off', async () => {
    const old = { server, tenancy, dir, base, mailer };
    await start({ GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: '' });
    try {
      const b = new Browser();
      expect((await b.req('GET', '/api/auth/config')).body.providers).toEqual({ password: true, google: true, github: false });
      expect((await b.req('GET', '/auth/github', undefined, {})).headers.get('location')).toBe('http://localhost:7411/#/signin?error=provider_off');
    } finally {
      server.close(); tenancy.close(); rmSync(dir, { recursive: true, force: true });
      ({ server, tenancy, dir, base, mailer } = old);
    }
  });
});

describe('signed agent tokens and one brain per user', () => {
  it('tokens are cb_<brain>_<random>_<hmac>; forged, unsigned or re-addressed tokens get 401 and no brain is created', async () => {
    const a = await account('mia@example.com');
    const created = await a.req('POST', '/api/agents', { name: 'Codex', kind: 'codex' });
    expect(created.status).toBe(201);
    const meId = (await a.req('GET', '/api/me')).body.id;
    expect(created.body.token).toMatch(new RegExp(`^cb_${meId}_[0-9a-f]{64}_[0-9a-f]{32}$`));
    expect(verifySignedToken(created.body.token, 'k'.repeat(40))).toBe(meId);
    const c = await mcp(created.body.token);
    expect((await call(c, 'save', { text: 'Mia deploys with Fly.io', topic: 'stack', source_kind: 'user' })).status).toBe('saved');
    await c.close();

    const brainsBefore = tenancy.userIds();
    const bad = [
      newToken('u-000000000000000000000000'), // unsigned, unknown user
      newSignedToken('u-000000000000000000000000', 'k'.repeat(40)), // signed, but no such user
      newSignedToken(meId, 'wrong-key'.repeat(5)), // forged signature
      created.body.token.replace(/.$/, (ch: string) => (ch === '0' ? '1' : '0')), // tampered
    ];
    for (const t of bad) {
      const r = await fetch(`${base}/agent/brief`, { headers: { Authorization: `Bearer ${t}` } });
      expect(r.status, t).toBe(401);
      await r.arrayBuffer();
    }
    expect(tenancy.userIds()).toEqual(brainsBefore);
    expect(existsSync(join(dir, 'brains', 'u-000000000000000000000000.sqlite'))).toBe(false);
  });

  it("user A's token can't read user B's brain, and sessions only reach their own brain", async () => {
    const a = await account('nia@example.com');
    const b = await account('oto@example.com');
    const ta = (await a.req('POST', '/api/agents', { name: 'A', kind: 'other' })).body.token;
    const tb = (await b.req('POST', '/api/agents', { name: 'B', kind: 'other' })).body.token;
    const cb = await mcp(tb);
    await call(cb, 'save', { text: 'Oto bills in NOK', topic: 'style', source_kind: 'user' });
    await cb.close();
    const ca = await mcp(ta);
    expect(JSON.stringify(await call(ca, 'search', { query: 'NOK' }))).not.toContain('Oto bills');
    await ca.close();
    // Pointing A's token at B's brain breaks the signature.
    const bId = (await b.req('GET', '/api/me')).body.id;
    const aId = (await a.req('GET', '/api/me')).body.id;
    const moved = ta.replace(`cb_${aId}_`, `cb_${bId}_`);
    const r = await fetch(`${base}/agent/brief`, { headers: { Authorization: `Bearer ${moved}` } });
    expect(r.status).toBe(401);
    await r.arrayBuffer();
    // A spoofed session header from the client is ignored.
    const spoof = await new Browser().req('GET', '/api/brain', undefined, { 'X-CarryBrain-Session-Brain': bId });
    expect(spoof.status).toBe(401);
    expect(JSON.stringify((await a.req('GET', '/api/brain')).body)).not.toContain('Oto bills');
    expect(JSON.stringify((await b.req('GET', '/api/brain')).body)).toContain('Oto bills');
  });

  it('a disabled user: sessions and tokens get 401', async () => {
    const a = await account('pia@example.com');
    const token = (await a.req('POST', '/api/agents', { name: 'P', kind: 'other' })).body.token;
    const db = new (await import('better-sqlite3')).default(join(dir, 'accounts.sqlite'));
    db.prepare("UPDATE users SET disabled_at = ? WHERE email = 'pia@example.com'").run(new Date().toISOString());
    db.close();
    const r = await fetch(`${base}/agent/brief`, { headers: { Authorization: `Bearer ${token}` } });
    expect(r.status).toBe(401);
    await r.arrayBuffer();
    expect((await a.req('GET', '/api/brain')).status).toBe(401);
    expect((await new Browser().req('POST', '/api/login', { email: 'pia@example.com', password: PW })).body.code).toBe('account_disabled');
  });
});

describe('caps, account delete, the founder', () => {
  it('per-brain caps: agents (20)', async () => {
    const a = await account('quinn@example.com');
    for (let i = 0; i < HOSTED_LIMITS.agents; i++) expect((await a.req('POST', '/api/agents', { name: `a${i}`, kind: 'other' })).status).toBe(201);
    const over = await a.req('POST', '/api/agents', { name: 'one too many', kind: 'other' });
    expect(over.status).toBe(403);
    expect(over.body.code).toBe('limit_agents');
    // Revoking makes room.
    const list = (await a.req('GET', '/api/agents')).body.agents;
    await a.req('DELETE', `/api/agents/${list[0].id}`, undefined, { 'X-CarryBrain': '1' });
    expect((await a.req('POST', '/api/agents', { name: 'fits again', kind: 'other' })).status).toBe(201);
  });

  it('per-brain caps: facts and skills (lowered on the brain to test quickly)', async () => {
    const a = await account('ravi@example.com');
    const id = (await a.req('GET', '/api/me')).body.id;
    tenancy.openBrain(id).limits = { facts: 2, agents: 20, skills: 1 };
    const token = (await a.req('POST', '/api/agents', { name: 'R', kind: 'other' })).body.token;
    const c = await mcp(token);
    expect((await call(c, 'save', { text: 'Ravi uses Postgres 16', topic: 'stack', source_kind: 'user' })).status).toBe('saved');
    expect((await call(c, 'save', { text: 'Ravi writes in British English', topic: 'style', source_kind: 'user' })).status).toBe('saved');
    const third = await c.callTool({ name: 'save', arguments: { text: 'Ravi lives in Leeds', topic: 'about', source_kind: 'user' } });
    expect(JSON.stringify(third)).toContain('the most the beta allows');
    await c.close();
    expect((await a.req('POST', '/api/skills', { name: 'Weekly report', description: 'How to write the weekly report', body: '1. Gather numbers.\n2. Write it.' })).status).toBe(201);
    const skill2 = await a.req('POST', '/api/skills', { name: 'Release notes', description: 'How to write release notes', body: '1. List changes.\n2. Publish.' });
    expect(skill2.status).toBe(403);
    expect(skill2.body.code).toBe('limit_skills');
    tenancy.openBrain(id).limits = HOSTED_LIMITS;
  });

  it('MAX_USERS: sign-up and new Google users get "beta is full"; the founder still gets in', async () => {
    const old = { server, tenancy, dir, base, mailer };
    await start({}, { maxUsers: 2 });
    try {
    const first = await account('first@example.com');
    // Unverified sign-ups take no seat: any number of them leave the beta open.
    const pending = new Browser();
    for (const e of ['second@example.com', 'third@example.com', 'fourth@example.com']) expect((await (e === 'second@example.com' ? pending : new Browser()).req('POST', '/api/auth/signup', { email: e, password: PW })).status).toBe(200);
    expect((await new Browser().req('GET', '/api/auth/config')).body.beta_full).toBe(false);
    await account('fifth@example.com');
    expect((await new Browser().req('GET', '/api/auth/config')).body.beta_full).toBe(true);
    // The cap is checked when an email gets verified: second@ is refused, and its link isn't spent.
    const secondLink = lastLink('second@example.com', 'verify')!;
    expect((await pending.req('POST', '/api/auth/verify', { token: secondLink })).body.code).toBe('beta_full');
    await new Browser().req('POST', '/api/auth/forgot', { email: 'third@example.com' });
    expect((await new Browser().req('POST', '/api/auth/reset', { token: lastLink('third@example.com', 'reset'), password: 'a brand new password' })).body.code).toBe('beta_full');
    const r = await new Browser().req('POST', '/api/auth/signup', { email: 'late-comer@example.com', password: PW });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('beta_full');
    expect(r.body.error).toMatch(/beta is full/i);
    const g = new Browser();
    const start = await g.req('GET', '/auth/google', undefined, {});
    const state = new URL(start.headers.get('location')!).searchParams.get('state');
    providers.codes.set('full-code', { sub: 'g-full', email: 'full@example.com', verified: true });
    expect((await g.req('GET', `/auth/google/callback?code=full-code&state=${state}`, undefined, {})).headers.get('location')).toContain('error=beta_full');
    // Existing users still sign in, and the founder still gets in.
    expect((await new Browser().req('POST', '/api/login', { email: 'first@example.com', password: PW })).status).toBe(200);
    // A seat opens (an account is deleted): second@'s link, still unspent, now works.
    expect((await first.req('POST', '/api/account/delete', { password: PW })).status).toBe(200);
    expect((await pending.req('POST', '/api/auth/verify', { token: secondLink })).status).toBe(200);
    await account('founder@example.com'); // full again, and the founder still gets in
    } finally {
      server.close(); tenancy.close(); rmSync(dir, { recursive: true, force: true });
      ({ server, tenancy, dir, base, mailer } = old);
    }
  });

  it('the founder: the verified FOUNDER_EMAIL account takes brain "me", and the self-host tokens keep working', async () => {
    // The brain that ran in self-host mode, with an agent and its unsigned self-host token.
    const meBrain = tenancy.openBrain('me');
    const selfHost = newToken('me');
    // Same as a token from the self-host era: insert its hash the way self-host did.
    const { sha256 } = await import('../src/tokens.js');
    const agent = meBrain.insertAgent('Codex (self-host)', 'codex', 'write', sha256(selfHost));
    tenancy.index.prepare('INSERT INTO tokens (token_hash, user_id, agent_id, created_at) VALUES (?, ?, ?, ?)').run(sha256(selfHost), 'me', agent.id, agent.created_at);

    // Before the founder has an account, nobody owns "me": its tokens get 401.
    let r = await fetch(`${base}/agent/brief`, { headers: { Authorization: `Bearer ${selfHost}` } });
    expect(r.status).toBe(401);
    await r.arrayBuffer();

    const f = await account('Founder@Example.com');
    const me = (await f.req('GET', '/api/me')).body;
    expect(me.brain_ready).toBe(true);
    const agents = (await f.req('GET', '/api/agents')).body.agents.map((x: any) => x.name);
    expect(agents).toContain('Codex (self-host)'); // the session reaches brain "me"
    r = await fetch(`${base}/agent/brief`, { headers: { Authorization: `Bearer ${selfHost}` } });
    expect(r.status).toBe(200);
    await r.arrayBuffer();
    // New tokens for the founder are signed for brain "me".
    const fresh = (await f.req('POST', '/api/agents', { name: 'Grok Bot', kind: 'grok_bot' })).body.token;
    expect(fresh).toMatch(/^cb_me_[0-9a-f]{64}_[0-9a-f]{32}$/);
    // Only one account can hold "me".
    const db = new (await import('better-sqlite3')).default(join(dir, 'accounts.sqlite'));
    expect(db.prepare("SELECT COUNT(*) AS n FROM users WHERE brain_id = 'me'").get()).toEqual({ n: 1 });
    // The self-host token live at the claim is the one recorded for the front (finding 8); a made-up one is refused.
    expect(db.prepare("SELECT token_hash FROM legacy_tokens WHERE brain_id = 'me'").pluck().all()).toEqual([sha256(selfHost)]);
    db.close();
    r = await fetch(`${base}/agent/brief`, { headers: { Authorization: `Bearer ${newToken('me')}` } });
    expect(r.status).toBe(401);
    await r.arrayBuffer();
  });

  it('account delete: needs the password, removes the brain file, backups and directory rows; tokens die', async () => {
    const a = await account('sam@example.com');
    const id = (await a.req('GET', '/api/me')).body.id;
    const token = (await a.req('POST', '/api/agents', { name: 'S', kind: 'other' })).body.token;
    const { NodeBackups } = await import('../src/backup.js');
    await new NodeBackups(tenancy).snapshot(id);
    expect(existsSync(join(dir, 'backups', id))).toBe(true);
    expect((await a.req('POST', '/api/account/delete', { password: 'wrong password!' })).body.code).toBe('wrong_password');
    const d = await a.req('POST', '/api/account/delete', { password: PW });
    expect(d.status).toBe(200);
    expect(d.body).toEqual({ deleted: true });
    expect(existsSync(join(dir, 'brains', `${id}.sqlite`))).toBe(false);
    expect(existsSync(join(dir, 'backups', id))).toBe(false);
    expect(tenancy.userIds()).not.toContain(id);
    const db = new (await import('better-sqlite3')).default(join(dir, 'accounts.sqlite'));
    for (const t of ['users WHERE id = ?', 'identities WHERE user_id = ?', 'password_credentials WHERE user_id = ?', 'email_tokens WHERE user_id = ?']) {
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get(id), t).toEqual({ n: 0 });
    }
    expect(db.prepare("SELECT action FROM audit WHERE user_id = ?").all(id)).toEqual([{ action: 'account_deleted' }]);
    db.close();
    const r = await fetch(`${base}/agent/brief`, { headers: { Authorization: `Bearer ${token}` } });
    expect(r.status).toBe(401);
    await r.arrayBuffer();
    expect((await a.req('GET', '/api/me')).status).toBe(401);
    expect((await new Browser().req('POST', '/api/login', { email: 'sam@example.com', password: PW })).status).toBe(401);
  });

  it('OAuth-only users: password change and delete need a fresh Google sign-in (reauth)', async () => {
    const b = new Browser();
    const go = async (intent?: string) => {
      const start = await b.req('GET', `/auth/google${intent ? `?intent=${intent}` : ''}`, undefined, {});
      const state = new URL(start.headers.get('location')!).searchParams.get('state');
      const code = `c-${Math.random()}`;
      providers.codes.set(code, { sub: 'g-tia', email: 'tia@example.com', verified: true });
      return (await b.req('GET', `/auth/google/callback?code=${code}&state=${state}`, undefined, {})).headers.get('location');
    };
    expect(await go()).toBe('http://localhost:7411/#/');
    expect((await b.req('POST', '/api/account/delete', {})).body.code).toBe('reauth_required');
    expect((await b.req('POST', '/api/account/password', { new_password: 'my first password' })).body.code).toBe('reauth_required');
    expect(await go('reauth')).toBe('http://localhost:7411/#/account?reauth=ok');
    expect((await b.req('POST', '/api/account/password', { new_password: 'my first password' })).status).toBe(200);
    expect((await new Browser().req('POST', '/api/login', { email: 'tia@example.com', password: 'my first password' })).status).toBe(200);
    // Now it has a password: changing needs the current one.
    expect((await b.req('POST', '/api/account/password', { current_password: 'nope nope nope', new_password: 'my second password' })).body.code).toBe('wrong_password');
    expect((await b.req('POST', '/api/account/password', { current_password: 'my first password', new_password: 'my second password' })).status).toBe(200);
    expect((await b.req('GET', '/api/me')).status).toBe(200); // this browser got a fresh cookie
  });
});

describe('security review fixes', () => {
  const tokensDb = async () => new ((await import('better-sqlite3')).default)(join(dir, 'accounts.sqlite'));
  /** Moves every email token of this address 2 minutes back, past the one-email-a-minute budget. */
  async function ageTokens(email: string) {
    const d = await tokensDb();
    d.prepare('UPDATE email_tokens SET created_at = ? WHERE user_id = (SELECT id FROM users WHERE email = ?)').run(new Date(Date.now() - 120_000).toISOString(), email);
    d.close();
  }

  it('pre-hijack 1: an attacker signs up with your email; your click on their link does not verify their password', async () => {
    const attacker = new Browser();
    await attacker.req('POST', '/api/auth/signup', { email: 'vic1@example.com', password: 'attacker password 1' });
    const token = lastLink('vic1@example.com', 'verify')!;
    // The victim opens the unexpected link in their own browser: refused, and the link isn't spent.
    const victim = new Browser();
    const r = await victim.req('POST', '/api/auth/verify', { token });
    expect([r.status, r.body.code]).toEqual([403, 'password_required']);
    expect(victim.jar.has('cb_session')).toBe(false);
    // Guessing the password doesn't help either.
    expect((await victim.req('POST', '/api/auth/verify', { token, password: 'not their password' })).body.code).toBe('password_required');
    // The attacker's password still reaches nothing: an unverified session only.
    const a = await new Browser().req('POST', '/api/login', { email: 'vic1@example.com', password: 'attacker password 1' });
    expect(a.body.user.email_verified).toBe(false);
    // The inbox owner takes it over with a reset; the attacker's password and link are dead after that.
    await victim.req('POST', '/api/auth/forgot', { email: 'vic1@example.com' });
    expect((await victim.req('POST', '/api/auth/reset', { token: lastLink('vic1@example.com', 'reset'), password: 'the victims own pw' })).status).toBe(200);
    expect((await new Browser().req('POST', '/api/login', { email: 'vic1@example.com', password: 'attacker password 1' })).status).toBe(401);
    expect((await attacker.req('POST', '/api/auth/verify', { token })).body.code).toBe('link_used');
    expect((await new Browser().req('POST', '/api/login', { email: 'vic1@example.com', password: 'the victims own pw' })).body.user.email_verified).toBe(true);
  });

  it('pre-hijack 2: a re-sign-up never replaces the password, and spends the older links', async () => {
    const victim = new Browser();
    await victim.req('POST', '/api/auth/signup', { email: 'vic2@example.com', password: 'the victims own pw' });
    const first = lastLink('vic2@example.com', 'verify')!;
    // Within a minute the attacker's sign-up sends nothing and changes nothing.
    await new Browser().req('POST', '/api/auth/signup', { email: 'vic2@example.com', password: 'attacker password 2' });
    expect(lastLink('vic2@example.com', 'verify')).toBe(first);
    await ageTokens('vic2@example.com');
    const attacker = new Browser();
    await attacker.req('POST', '/api/auth/signup', { email: 'vic2@example.com', password: 'attacker password 2' });
    const second = lastLink('vic2@example.com', 'verify')!;
    expect(second).not.toBe(first);
    // The victim's older link is dead; the newest (carrying the attacker's password) fails in the victim's browser.
    expect((await victim.req('POST', '/api/auth/verify', { token: first })).body.code).toBe('link_used');
    expect((await victim.req('POST', '/api/auth/verify', { token: second })).body.code).toBe('password_required');
    expect((await victim.req('POST', '/api/auth/verify', { token: second, password: 'the victims own pw' })).body.code).toBe('password_required');
    const a = await new Browser().req('POST', '/api/login', { email: 'vic2@example.com', password: 'attacker password 2' });
    expect(a.body.user.email_verified).toBe(false);
    // Nothing got stored as the account's password by any sign-up.
    const d = await tokensDb();
    expect(d.prepare('SELECT COUNT(*) FROM password_credentials WHERE user_id = (SELECT id FROM users WHERE email = ?)').pluck().get('vic2@example.com')).toBe(0);
    d.close();
  });

  it('a verify link opened on another device works after signing in there (or with the password typed)', async () => {
    await new Browser().req('POST', '/api/auth/signup', { email: 'phone@example.com', password: PW });
    const token = lastLink('phone@example.com', 'verify')!;
    const phone = new Browser();
    expect((await phone.req('POST', '/api/auth/verify', { token })).body.code).toBe('password_required');
    expect((await phone.req('POST', '/api/login', { email: 'phone@example.com', password: PW })).status).toBe(200);
    expect(phone.jar.has('cb_signup')).toBe(true);
    const v = await phone.req('POST', '/api/auth/verify', { token });
    expect(v.status).toBe(200);
    expect((await new Browser().req('POST', '/api/login', { email: 'phone@example.com', password: PW })).body.user.email_verified).toBe(true);

    await new Browser().req('POST', '/api/auth/signup', { email: 'typed@example.com', password: PW });
    expect((await new Browser().req('POST', '/api/auth/verify', { token: lastLink('typed@example.com', 'verify'), password: PW })).status).toBe(200);
  });

  it('resend keeps the pending password and only the newest link works', async () => {
    const b = new Browser();
    await b.req('POST', '/api/auth/signup', { email: 'resend@example.com', password: PW });
    const first = lastLink('resend@example.com', 'verify')!;
    await ageTokens('resend@example.com');
    await b.req('POST', '/api/auth/verify/resend', { email: 'resend@example.com' });
    const second = lastLink('resend@example.com', 'verify')!;
    expect(second).not.toBe(first);
    expect((await b.req('POST', '/api/auth/verify', { token: first })).body.code).toBe('link_used');
    expect((await b.req('POST', '/api/auth/verify', { token: second })).status).toBe(200);
    expect((await new Browser().req('POST', '/api/login', { email: 'resend@example.com', password: PW })).status).toBe(200);
  });

  it('emails: Unicode that lower-cases onto ASCII (the Kelvin sign) is refused, typed or from a provider', async () => {
    expect(normalizeEmail('\u212Aim@example.com')).toBeNull();
    expect(normalizeEmail('Kim@Example.com')).toBe('kim@example.com');
    expect(normalizeEmail('josé@example.com')).toBe('josé@example.com');
    expect((await new Browser().req('POST', '/api/auth/signup', { email: '\u212Aim@example.com', password: PW })).body.code).toBe('invalid_email');
    // A provider says "verified" for a Kelvin-sign address that would fold onto kim2@example.com: not an email we accept.
    await account('kim2@example.com');
    const b = new Browser();
    const start = await b.req('GET', '/auth/google', undefined, {});
    const to = new URL(start.headers.get('location')!);
    providers.codes.set('kelvin', { sub: 'g-kelvin', email: '\u212Aim2@example.com', verified: true, challenge: to.searchParams.get('code_challenge')! });
    const back = await b.req('GET', `/auth/google/callback?code=kelvin&state=${to.searchParams.get('state')}`, undefined, {});
    expect(back.headers.get('location')).toContain('error=provider_email_unverified');
  });

  it('reauth works without the (SameSite=Strict) session cookie on the callback, and only for the user who asked', async () => {
    const go = async (b: Browser, sub: string, email: string, intent?: string, dropSession = false) => {
      const start = await b.req('GET', `/auth/google${intent ? `?intent=${intent}` : ''}`, undefined, {});
      const to = new URL(start.headers.get('location')!);
      const code = `c-${Math.random()}`;
      providers.codes.set(code, { sub, email, verified: true, challenge: to.searchParams.get('code_challenge')! });
      const session = b.jar.get('cb_session');
      if (dropSession) b.jar.delete('cb_session'); // what a browser does on the provider's cross-site redirect back
      const back = await b.req('GET', `/auth/google/callback?code=${code}&state=${to.searchParams.get('state')}`, undefined, {});
      if (dropSession && session && !b.jar.has('cb_session')) b.jar.set('cb_session', session);
      return back.headers.get('location');
    };
    const uma = new Browser();
    expect(await go(uma, 'g-uma', 'uma@example.com')).toBe('http://localhost:7411/#/');
    await go(new Browser(), 'g-val', 'val@example.com');
    // Uma starts a reauth but signs in at Google as Val: refused.
    expect(await go(uma, 'g-val', 'val@example.com', 'reauth', true)).toBe('http://localhost:7411/#/account?error=reauth_mismatch');
    expect((await uma.req('POST', '/api/account/delete', {})).body.code).toBe('reauth_required');
    expect(await go(uma, 'g-uma', 'uma@example.com', 'reauth', true)).toBe('http://localhost:7411/#/account?reauth=ok');
    expect((await uma.req('POST', '/api/account/delete', {})).body).toEqual({ deleted: true });
  });

  it('Node hosted without RESEND_API_KEY: no log mailer unless MAILER=dev; sign-up, resend and forgot send nothing', async () => {
    const d = mkdtempSync(join(tmpdir(), 'cb-hosted-nomail-'));
    const t = new Tenancy(d);
    const log = vi.spyOn(console, 'log');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const env = { SESSION_SECRET: 's'.repeat(40), TOKEN_SIGNING_KEY: 'k'.repeat(40) };
      const { handler, store } = createNodeHosted(t, { publicUrl: 'http://localhost:7411', env });
      const call = (path: string, body?: unknown) => handler(new Request(`http://localhost:7411${path}`, {
        method: body ? 'POST' : 'GET', headers: { ...H, host: 'localhost:7411' }, body: body ? JSON.stringify(body) : undefined,
      }), { clientIp: '192.0.2.1', scheme: 'http' });
      expect((await (await call('/api/auth/config')).json() as any).providers.password).toBe(false);
      expect((await (await call('/api/auth/signup', { email: 'x@example.com', password: PW })).json() as any).code).toBe('password_signup_off');
      // An OAuth-made user asks for a reset: nothing is made or printed.
      const u = await store.createUser('oauth@example.com', true);
      expect((await call('/api/auth/forgot', { email: 'oauth@example.com' })).status).toBe(200);
      expect((await call('/api/auth/verify/resend', { email: 'oauth@example.com' })).status).toBe(200);
      await new Promise((r) => setTimeout(r, 20));
      expect(await store.emailTokensSince(u.id, 'reset', 0)).toBe(0);
      expect(log.mock.calls.some((c) => String(c[0]).includes('dev mail'))).toBe(false);
      // MAILER=dev said explicitly: the log mailer, and password sign-up is on.
      const dev = createNodeHosted(t, { publicUrl: 'http://localhost:7411', env: { ...env, MAILER: 'dev' } });
      expect(dev.accounts.providers().password).toBe(true);
    } finally {
      log.mockRestore(); warn.mockRestore(); t.close(); rmSync(d, { recursive: true, force: true });
    }
  });

  it('async migrations: two isolates applying the ALTER TABLE at once both succeed; pruning by time has an index', async () => {
    const Db = (await import('better-sqlite3')).default;
    const raw = new Db(':memory:');
    const db = asyncSql(raw as any);
    await Promise.all([runMigrationsAsync(db, 'accounts'), runMigrationsAsync(db, 'accounts')]);
    expect(raw.prepare("SELECT COUNT(*) FROM pragma_table_info('email_tokens') WHERE name = 'pending_credential'").pluck().get()).toBe(1);
    expect(raw.prepare("SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'auth_attempts_at'").pluck().get()).toBe(1);
    raw.close();
  });
});

describe('beta hardening (deep review, 29 Nov 2026)', () => {
  const accountsDb = async () => new ((await import('better-sqlite3')).default)(join(dir, 'accounts.sqlite'));
  /** Runs fn against a fresh server with these env vars and config overrides, then puts the shared one back. */
  async function withServer(env: Record<string, string>, cfg: Partial<HostedConfig>, fn: () => Promise<void>) {
    const old = { server, tenancy, dir, base, mailer };
    await start(env, cfg);
    try { await fn(); } finally {
      server.close(); tenancy.close(); rmSync(dir, { recursive: true, force: true });
      ({ server, tenancy, dir, base, mailer } = old);
    }
  }
  /** The account layer alone, on an in-memory directory (no HTTP server). */
  async function memAccounts(publicUrl: string, deps: Partial<AccountsDeps> = {}, store?: AccountStore) {
    const Db = (await import('better-sqlite3')).default;
    const sql = asyncSql(new Db(':memory:') as any);
    await runMigrationsAsync(sql, 'accounts');
    const st = store ?? new AccountStore(sql);
    if (store) (store as any).db = sql;
    const provisioned: string[] = [];
    const m = new MemoryMailer();
    const accounts = new Accounts(hostedConfigFromEnv({ SESSION_SECRET: 's'.repeat(40), TOKEN_SIGNING_KEY: 'k'.repeat(40), SIGNUPS_PER_HOUR: '1000' }, publicUrl, true), {
      store: st, mailer: m, brains: { async provision(id) { provisioned.push(id); }, async destroy() {}, async liveTokenHashes() { return []; } }, ...deps,
    });
    const call = (path: string, body: unknown, cookie = '') => accounts.handle(new Request(`${publicUrl}${path}`, {
      method: 'POST', headers: { ...H, cookie }, body: JSON.stringify(body),
    }), { clientIp: '192.0.2.10', scheme: publicUrl.startsWith('https') ? 'https' : 'http' });
    return { accounts, store: st, call, provisioned, mailer: m };
  }

  it('finding 1: no PBKDF2 call ever asks for more than 100,000 iterations (the production Workers limit)', async () => {
    const subtle = crypto.subtle;
    const real = subtle.deriveBits.bind(subtle);
    const asked: number[] = [];
    const spy = vi.spyOn(subtle, 'deriveBits').mockImplementation(async (alg: any, key: CryptoKey, len?: number | null) => {
      asked.push(alg.iterations);
      // What a production Worker does past the limit.
      if (alg.iterations > 100_000) throw new DOMException('iteration counts above 100000 are not supported', 'NotSupportedError');
      return real(alg, key, len);
    });
    try {
      const rec = await hashPassword(PW);
      expect(await verifyPassword(PW, rec)).toBe(true);
      expect(await verifyPassword(PW, DUMMY_RECORD)).toBe(false);
      const b = await account('pbkdf2@example.com'); // sign-up and verify over HTTP
      expect((await new Browser().req('POST', '/api/login', { email: 'pbkdf2@example.com', password: PW })).status).toBe(200);
      expect((await new Browser().req('POST', '/api/login', { email: 'pbkdf2@example.com', password: 'wrong password!' })).status).toBe(401);
      expect((await new Browser().req('POST', '/api/login', { email: 'nobody-pbkdf2@example.com', password: PW })).status).toBe(401);
      expect((await b.req('POST', '/api/account/password', { current_password: PW, new_password: 'another long password' })).status).toBe(200);
      expect(asked.length).toBeGreaterThanOrEqual(6 * 8);
      expect(Math.max(...asked)).toBeLessThanOrEqual(100_000);
    } finally { spy.mockRestore(); }
  });

  it('finding 1: a first-format (single-call) password still signs in, and is rehashed to the chained format', async () => {
    await account('legacy-pw@example.com');
    const salt = Buffer.alloc(16, 9);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 50_000 },
      await crypto.subtle.importKey('raw', new TextEncoder().encode('my legacy password'), 'PBKDF2', false, ['deriveBits']), 256);
    let d = await accountsDb();
    d.prepare('UPDATE password_credentials SET hash = ?, salt = ?, params = ? WHERE user_id = (SELECT id FROM users WHERE email = ?)')
      .run(Buffer.from(bits).toString('base64'), salt.toString('base64'), JSON.stringify({ alg: 'pbkdf2-sha256', iterations: 50_000, bits: 256 }), 'legacy-pw@example.com');
    d.close();
    expect((await new Browser().req('POST', '/api/login', { email: 'legacy-pw@example.com', password: 'my legacy password' })).status).toBe(200);
    d = await accountsDb();
    expect(d.prepare("SELECT hash FROM password_credentials WHERE user_id = (SELECT id FROM users WHERE email = 'legacy-pw@example.com')").pluck().get()).toMatch(/^pbkdf2c-sha256\$6x100000\$/);
    d.close();
    expect((await new Browser().req('POST', '/api/login', { email: 'legacy-pw@example.com', password: 'my legacy password' })).status).toBe(200);
  });

  it('finding 4: signing up twice within a minute from one browser keeps the verify link working there, with the newest password', async () => {
    const b = new Browser();
    expect((await b.req('POST', '/api/auth/signup', { email: 'twice@example.com', password: 'first long password' })).status).toBe(200);
    expect((await b.req('POST', '/api/auth/signup', { email: 'twice@example.com', password: 'second long password' })).status).toBe(200);
    expect(mailsTo('twice@example.com')).toHaveLength(1); // no second link within the minute
    const v = await b.req('POST', '/api/auth/verify', { token: lastLink('twice@example.com', 'verify') });
    expect(v.status).toBe(200);
    expect((await new Browser().req('POST', '/api/login', { email: 'twice@example.com', password: 'second long password' })).status).toBe(200);
    expect((await new Browser().req('POST', '/api/login', { email: 'twice@example.com', password: 'first long password' })).status).toBe(401);
  });

  it('finding 5: two first sign-ins at once: the loser uses the brain id the winner set (no 500)', async () => {
    class RacyStore extends AccountStore {
      raced = false;
      async setBrainId(userId: string, brainId: string) {
        if (!this.raced) { this.raced = true; await super.setBrainId(userId, brainId); } // the other request wins first
        return super.setBrainId(userId, brainId);
      }
    }
    const store = new RacyStore(null as any);
    const { call, provisioned } = await memAccounts('http://localhost:7411', {}, store);
    const u = await store.createUser('race@example.com', true);
    await store.setCredential(u.id, await hashPassword(PW));
    const r = await call('/api/login', { email: 'race@example.com', password: PW });
    expect(r.status).toBe(200);
    expect((await store.userById(u.id))!.brain_id).toBe(u.id);
    expect(provisioned).toEqual([u.id]);
  });

  it('finding 6: global hourly caps on sign-ups and on verify emails (SIGNUPS_PER_HOUR), a calm 429', async () => {
    const env = { SESSION_SECRET: 's'.repeat(40), TOKEN_SIGNING_KEY: 'k'.repeat(40) };
    expect(hostedConfigFromEnv(env, 'https://x.example', true)).toMatchObject({ signupsPerHour: 60, hashesPerSecond: 8, turnstile: undefined });
    expect(hostedConfigFromEnv({ ...env, SIGNUPS_PER_HOUR: '3', HASHES_PER_SECOND: '2' }, 'https://x.example', true)).toMatchObject({ signupsPerHour: 3, hashesPerSecond: 2 });
    await withServer({}, { signupsPerHour: 3 }, async () => {
      for (let i = 0; i < 3; i++) expect((await new Browser().req('POST', '/api/auth/signup', { email: `wave${i}@example.com`, password: PW })).status).toBe(200);
      const over = await new Browser().req('POST', '/api/auth/signup', { email: 'wave3@example.com', password: PW });
      expect([over.status, over.body.code]).toEqual([429, 'busy']);
      expect(over.body.retry_after).toBeGreaterThan(0);
      expect(over.body.error).toMatch(/try again/i);
      // The verify-email cap: 3 links went out this hour, so a resend sends nothing (and answers the same).
      const d = await accountsDb();
      d.prepare("UPDATE email_tokens SET created_at = ? WHERE user_id = (SELECT id FROM users WHERE email = 'wave0@example.com')").run(new Date(Date.now() - 120_000).toISOString());
      d.close();
      expect((await new Browser().req('POST', '/api/auth/verify/resend', { email: 'wave0@example.com' })).status).toBe(200);
      expect(mailsTo('wave0@example.com')).toHaveLength(1);
    });
  });

  it('finding 6: IPv6 addresses share sign-up and sign-in budgets per /48', async () => {
    expect(ipBudgetKey('2001:db8:1:2::1')).toBe('2001:db8:1::/48');
    expect(ipBudgetKey('2001:0db8:0001:ffff:0:0:0:9')).toBe('2001:db8:1::/48');
    expect(ipBudgetKey('2001:db8:2::1')).toBe('2001:db8:2::/48');
    expect(ipBudgetKey('203.0.113.7')).toBe('203.0.113.7');
    let last = 0;
    for (let i = 0; i < 11; i++) {
      last = (await new Browser(`2001:db8:77:${(i + 1).toString(16)}::1`).req('POST', '/api/auth/signup', { email: `v6-${i}@example.com`, password: PW })).status;
    }
    expect(last).toBe(429); // 10 an hour per /48, though every request came from another /64
    expect((await new Browser('2001:db8:78:1::1').req('POST', '/api/auth/signup', { email: 'v6-other@example.com', password: PW })).status).toBe(200);
  });

  it('finding 6: Turnstile is off by default; with both keys sign-up needs a passing token and the CSP allows it', async () => {
    const off = await new Browser().req('GET', '/api/auth/config');
    expect(off.body.turnstile).toBeNull();
    expect(off.headers.get('content-security-policy')).not.toContain('challenges.cloudflare.com');
    await withServer({ TURNSTILE_SITE_KEY: '0x-site-key', TURNSTILE_SECRET: 'ts-secret' }, {}, async () => {
      const cfg = await new Browser().req('GET', '/api/auth/config');
      expect(cfg.body.turnstile).toEqual({ site_key: '0x-site-key' });
      for (const path of ['/api/auth/config', '/']) {
        const r = await fetch(`${base}${path}`);
        await r.arrayBuffer();
        expect(r.headers.get('content-security-policy'), path).toContain("script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com");
      }
      const none = await new Browser().req('POST', '/api/auth/signup', { email: 'ts@example.com', password: PW });
      expect([none.status, none.body.code]).toEqual([403, 'challenge_failed']);
      const bad = await new Browser().req('POST', '/api/auth/signup', { email: 'ts@example.com', password: PW, turnstile_token: 'bad-token' });
      expect(bad.body.code).toBe('challenge_failed');
      const ip = '198.51.100.250';
      const good = await new Browser(ip).req('POST', '/api/auth/signup', { email: 'ts@example.com', password: PW, turnstile_token: 'good-token' });
      expect(good.status).toBe(200);
      expect(providers.turnstile.at(-1)).toMatchObject({ secret: 'ts-secret', response: 'good-token', remoteip: ip });
    });
  });

  it('finding 7: past the per-second hash budget, 429 busy with retry_after before any database write', async () => {
    await withServer({}, { hashesPerSecond: 1 }, async () => {
      const count = async () => { const d = await accountsDb(); const n = d.prepare('SELECT COUNT(*) FROM auth_attempts').pluck().get(); d.close(); return n; };
      const b = new Browser();
      for (let i = 0; i < 2; i++) expect((await b.req('POST', '/api/login', { email: 'flood@example.com', password: 'wrong password!' })).status).toBe(401); // the burst
      const before = await count();
      const r = await b.req('POST', '/api/login', { email: 'flood@example.com', password: 'wrong password!' });
      expect([r.status, r.body.code]).toEqual([429, 'busy']);
      expect(r.body.retry_after).toBeGreaterThanOrEqual(1);
      expect(r.headers.get('retry-after')).toBeTruthy();
      expect(await count()).toBe(before);
      expect((await b.req('POST', '/api/auth/signup', { email: 'flood2@example.com', password: PW })).body.code).toBe('busy');
    });
  });

  it('finding 7: a device that signed in before is not locked out by failures from elsewhere (it still counts per IP)', async () => {
    const mine = await account('known@example.com', new Browser('198.51.100.200'));
    expect(mine.jar.has('cb_device')).toBe(true);
    for (let i = 0; i < 6; i++) await new Browser().req('POST', '/api/login', { email: 'known@example.com', password: 'wrong password!' });
    expect((await new Browser().req('POST', '/api/login', { email: 'known@example.com', password: PW })).status).toBe(429);
    expect((await mine.req('POST', '/api/login', { email: 'known@example.com', password: PW })).status).toBe(200);
    // Its own address still has the per-IP budget.
    for (let i = 0; i < 10; i++) await mine.req('POST', '/api/login', { email: 'known@example.com', password: 'wrong password!' });
    expect((await mine.req('POST', '/api/login', { email: 'known@example.com', password: PW })).status).toBe(429);
    // A device cookie for another account doesn't help.
    const other = new Browser();
    other.jar.set('cb_device', mine.jar.get('cb_device')!);
    for (let i = 0; i < 6; i++) await new Browser().req('POST', '/api/login', { email: 'known2@example.com', password: 'wrong password!' });
    expect((await other.req('POST', '/api/login', { email: 'known2@example.com', password: 'wrong password!' })).status).toBe(429);
  });

  it('a sign-in with a pending (unverified) password gets no known-device cookie', async () => {
    const squatter = new Browser();
    expect((await squatter.req('POST', '/api/auth/signup', { email: 'squat@example.com', password: PW })).status).toBe(200);
    const fresh = new Browser();
    const r = await fresh.req('POST', '/api/login', { email: 'squat@example.com', password: PW });
    expect(r.status).toBe(200);
    expect(r.body.user.email_verified).toBe(false);
    expect(fresh.jar.has('cb_device')).toBe(false);
  });

  it('finding 8: an unsigned cb_me_ token passes the front only if it was recorded at the founder\'s claim', async () => {
    const { store, accounts } = await memAccounts('https://app.example.com');
    const founder = await store.createUser('founder@example.com', true);
    await store.setBrainId(founder.id, 'me');
    const recorded = newToken('me');
    const { sha256 } = await import('../src/tokens.js');
    await store.addLegacyTokens('me', [sha256(recorded)]);
    expect(await accounts.sessions.agentBrain(recorded)).toBe('me');
    expect(await accounts.sessions.agentBrain(newToken('me'))).toBeNull(); // made up: refused before any brain
    expect(await accounts.sessions.agentBrain(`cb_me_${'0'.repeat(64)}`)).toBeNull();
    await store.deleteUser(founder.id); // the founder deletes their account: the list goes with it
    expect(await store.legacyTokenBrain(sha256(recorded))).toBeUndefined();
  });

  it('finding 10: pruneUnverified goes by the last link sent, so a pending user who just asked for a new one is kept', async () => {
    let now = Date.parse('2026-12-01T00:00:00Z');
    const Db = (await import('better-sqlite3')).default;
    const sql = asyncSql(new Db(':memory:') as any);
    await runMigrationsAsync(sql, 'accounts');
    const store = new AccountStore(sql, () => now);
    const fresh = await store.createUser('pending@example.com', false);
    const stale = await store.createUser('stale@example.com', false);
    await store.addEmailToken('t1', 'verify', fresh.id, 1000);
    await store.addEmailToken('t2', 'verify', stale.id, 1000);
    now += 6 * 86_400_000;
    await store.addEmailToken('t3', 'verify', fresh.id, 1000); // a resend on day 6
    now += 3 * 86_400_000; // day 9: both were created over 7 days ago
    await store.pruneUnverified();
    expect(await store.userById(fresh.id)).toBeTruthy();
    expect(await store.userById(stale.id)).toBeUndefined();
    now += 5 * 86_400_000; // day 14: the resend is over 7 days old too
    await store.pruneUnverified();
    expect(await store.userById(fresh.id)).toBeUndefined();
    expect(await sql.get('SELECT COUNT(*) AS n FROM email_tokens')).toEqual({ n: 0 });
  });

  it('finding 11: over https the session, signup and device cookies are __Host- (Secure, Path=/, no Domain)', async () => {
    const { call } = await memAccounts('https://app.example.com', { defer: () => {} });
    const up = await call('/api/auth/signup', { email: 'host@example.com', password: PW });
    const signup = up.headers.getSetCookie();
    expect(signup).toHaveLength(1);
    expect(signup[0]).toMatch(/^__Host-cb_signup=[\w-]{43}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=604800; Secure$/);
    const http = await memAccounts('http://localhost:7411', { defer: () => {} });
    expect((await http.call('/api/auth/signup', { email: 'host@example.com', password: PW })).headers.getSetCookie()[0]).toMatch(/^cb_signup=[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=604800$/);
    const { call: c2, store } = await memAccounts('https://app.example.com');
    const u = await store.createUser('host2@example.com', true);
    await store.setCredential(u.id, await hashPassword(PW));
    const cookies = (await c2('/api/login', { email: 'host2@example.com', password: PW })).headers.getSetCookie();
    expect(cookies.map((c) => c.split('=')[0])).toEqual(['__Host-cb_session', '__Host-cb_device']);
    for (const c of cookies) {
      expect(c).toMatch(/; Path=\/;/);
      expect(c).toMatch(/; Secure$/);
      expect(c).not.toMatch(/Domain=/i);
    }
  });

  it('finding 9: the founder\'s brain "me" has no beta caps', async () => {
    // The shared server's founder claimed "me" in an earlier test.
    expect(tenancy.openBrain('me').limits).toBeUndefined();
    const f = new Browser();
    expect((await f.req('POST', '/api/login', { email: 'founder@example.com', password: PW })).status).toBe(200);
    expect((await f.req('GET', '/api/me')).body.limits).toBeNull();
    const d = await accountsDb();
    const someone = d.prepare("SELECT brain_id FROM users WHERE email = 'bob@example.com'").pluck().get() as string;
    d.close();
    expect(tenancy.openBrain(someone).limits).toEqual(HOSTED_LIMITS);
  });
});
