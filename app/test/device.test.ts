// The CLI's link sign-in (spec 6.19, src/device.ts) and per-agent keys (spec 6.21): the happy path, deny, expiry,
// reuse, slow_down, brute-force limits, CSRF, read-only and write scopes, cross-brain (hosted), the agent caps, the
// CLI's login loop, install making one key per agent, and the OpenBot hook. Temp folders only, never the real HOME.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../src/server.js';
import { Tenancy } from '../src/tenancy.js';
import type { Config } from '../src/config.js';
import { DEVICE_LIMITS, DEVICE_TTL_MS, DeviceFlow, USER_CODE_ALPHABET, cleanLabel, formatUserCode, isLocalAddress, newUserCode, normalizeUserCode } from '../src/device.js';
import { asyncSql } from '../src/sql.js';
import { openDb } from '../src/db.js';
import { runLogin } from '../src/login.js';
import { readUserConfig, writeLogin } from '../src/sync.js';
import { defaultCtx, runHookBrief, runInstall, runUninstall, type Ctx } from '../src/install.js';
import { MemoryMailer } from '../src/hosted/mailer.js';
import { HOSTED_LIMITS } from '../src/brain.js';
import { HttpError } from '../src/errors.js';

const PW = 'device-test-password';
const H = { 'Content-Type': 'application/json', 'X-CarryBrain': '1' };

let ipN = 0;
const freshIp = () => `203.0.113.${++ipN % 250}`;

/** A client of one server: the CLI side (no cookies) or a browser (cookies, the CSRF header). */
class Client {
  jar = new Map<string, string>();
  constructor(readonly base: string, readonly ip = freshIp()) {}
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = H) {
    const res = await fetch(`${this.base}${path}`, {
      method, redirect: 'manual',
      headers: { ...headers, cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '), 'X-Forwarded-For': this.ip },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); this.jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() as any : await res.text() };
  }
  start(extra: Record<string, unknown> = {}) { return this.req('POST', '/agent/device/code', { client_name: 'CLI on test-laptop', hostname: 'test-laptop', ...extra }, { 'Content-Type': 'application/json' }); }
  poll(code: string) { return this.req('POST', '/agent/device/token', { device_code: code }, { 'Content-Type': 'application/json' }); }
}

// ---------------------------------------------------------------- self-host (Node)

describe('device sign-in, self-host', () => {
  let dir: string;
  let t: Tenancy;
  let server: Server;
  let base: string;
  let owner: Client;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cb-device-'));
    t = new Tenancy(dir);
    const cfg: Config = { mode: 'self-host', dataDir: dir, port: 0, host: '127.0.0.1', publicUrl: 'http://localhost:7415', adminPassword: PW, trustProxy: { kind: 'proxy', hops: 1 } };
    server = createApp(cfg, t);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    owner = new Client(base);
    expect((await owner.req('POST', '/api/login', { password: PW })).status).toBe(200);
  });
  afterAll(() => { server.close(); t.close(); rmSync(dir, { recursive: true, force: true }); });
  // Each test starts with a clean attempt log, so the limits of one test don't spill into the next.
  beforeEach(() => { t.index.prepare('DELETE FROM device_attempts').run(); owner = Object.assign(new Client(base), { jar: owner.jar }); });

  it('happy path: code, lookup, approve, one token, and the code is gone', async () => {
    const cli = new Client(base);
    const s = await cli.start();
    expect(s.status).toBe(200);
    expect(s.body.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(s.body.device_code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.body.verification_uri).toBe('http://localhost:7415/#/device');
    expect(s.body).toMatchObject({ expires_in: 600, interval: 5 });
    // Nothing secret at rest: both codes are hashed.
    const row = t.index.prepare('SELECT * FROM device_codes').all() as any[];
    expect(JSON.stringify(row)).not.toContain(s.body.device_code);
    expect(JSON.stringify(row)).not.toContain(s.body.user_code.replace('-', ''));

    const pending = await cli.poll(s.body.device_code);
    expect(pending.status).toBe(400);
    expect(pending.body.error).toBe('authorization_pending');
    expect(pending.body.access_token).toBeUndefined();

    const look = await owner.req('POST', '/api/device/lookup', { user_code: s.body.user_code.toLowerCase().replace('-', ' ') });
    expect(look.status).toBe(200);
    expect(look.body).toMatchObject({ user_code: s.body.user_code, client_name: 'CLI on test-laptop', hostname: 'test-laptop', client_ip: cli.ip, scope: 'write' });
    expect(look.body.same_ip).toBe(false);
    const ok = await owner.req('POST', '/api/device/approve', { user_code: s.body.user_code, name: 'My laptop' });
    expect(ok.body).toEqual({ status: 'approved', name: 'My laptop', scope: 'write' });

    // The code works once: approving or looking it up again fails.
    expect((await owner.req('POST', '/api/device/lookup', { user_code: s.body.user_code })).status).toBe(404);

    // Within the interval of the last poll, an approved code still hands over at once.
    const got = await cli.poll(s.body.device_code);
    expect(got.status).toBe(200);
    expect(got.body.access_token).toMatch(/^cb_me_/);
    expect(got.body.agent).toMatchObject({ name: 'My laptop', scope: 'write' });
    const agent = t.openBrain('me').getAgent(got.body.agent.id)!;
    expect(agent).toMatchObject({ kind: 'other', can_mint: 1, parent_id: null });
    expect(t.authenticate(got.body.access_token)?.agent.id).toBe(agent.id);

    // Handed over exactly once; the record is deleted.
    expect((await cli.poll(s.body.device_code)).body.error).toBe('invalid_grant');
    expect(t.index.prepare('SELECT COUNT(*) FROM device_codes').pluck().get()).toBe(0);
  });

  it('deny: the CLI gets access_denied once, then nothing; no agent is made', async () => {
    const before = t.openBrain('me').db.prepare('SELECT COUNT(*) FROM agents').pluck().get();
    const cli = new Client(base);
    const s = await cli.start();
    expect((await owner.req('POST', '/api/device/deny', { user_code: s.body.user_code })).body).toEqual({ status: 'denied' });
    expect((await owner.req('POST', '/api/device/approve', { user_code: s.body.user_code })).status).toBe(404);
    expect((await cli.poll(s.body.device_code)).body.error).toBe('access_denied');
    expect((await cli.poll(s.body.device_code)).body.error).toBe('invalid_grant');
    expect(t.openBrain('me').db.prepare('SELECT COUNT(*) FROM agents').pluck().get()).toBe(before);
  });

  it('read-only approval: a read-only key that can only make read-only keys', async () => {
    const cli = new Client(base);
    const s = await cli.start();
    await owner.req('POST', '/api/device/approve', { user_code: s.body.user_code, scope: 'read' });
    const got = await cli.poll(s.body.device_code);
    expect(got.body.agent.scope).toBe('read');
    const key = got.body.access_token;
    const auth = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
    expect((await cli.req('POST', '/agent/pull', { items: [{ text: 'We use Postgres 16', topic: 'stack' }] }, auth)).status).toBe(403);
    expect((await cli.req('POST', '/agent/agents', { name: 'Codex on x', kind: 'codex', scope: 'write' }, auth)).body.code).toBe('read_only');
    const child = await cli.req('POST', '/agent/agents', { name: 'Codex on x', kind: 'codex' }, auth);
    expect(child.status).toBe(201);
    expect(child.body.agent).toMatchObject({ scope: 'read', kind: 'codex' });
  });

  it('write approval: one key per agent, children can not make keys, revoking the login revokes them', async () => {
    const cli = new Client(base);
    const s = await cli.start();
    await owner.req('POST', '/api/device/approve', { user_code: s.body.user_code });
    const login = (await cli.poll(s.body.device_code)).body;
    const auth = (k: string) => ({ Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' });
    const a = await cli.req('POST', '/agent/agents', { name: 'Claude Code on test-laptop', kind: 'claude_code' }, auth(login.access_token));
    expect(a.status).toBe(201);
    expect(a.body.agent).toMatchObject({ kind: 'claude_code', scope: 'write', parent_id: login.agent.id, can_mint: 0 });
    // The child works for MCP-style reads, and can't make keys itself.
    expect((await cli.req('GET', '/agent/brief?topic=__check__', undefined, { Authorization: `Bearer ${a.body.token}` })).status).toBe(200);
    expect((await cli.req('POST', '/agent/agents', { name: 'x', kind: 'codex' }, auth(a.body.token))).body.code).toBe('not_mint');
    // A key made on the Connect page can't make keys either.
    const ui = await owner.req('POST', '/api/agents', { name: 'By hand', kind: 'codex' });
    expect((await cli.req('POST', '/agent/agents', { name: 'x', kind: 'codex' }, auth(ui.body.token))).body.code).toBe('not_mint');
    // The login key revokes only its own children.
    expect((await cli.req('DELETE', `/agent/agents/${ui.body.agent.id}`, undefined, auth(login.access_token))).status).toBe(404);
    const b = await cli.req('POST', '/agent/agents', { name: 'Codex on test-laptop', kind: 'codex' }, auth(login.access_token));
    expect((await cli.req('DELETE', `/agent/agents/${b.body.agent.id}`, undefined, auth(login.access_token))).status).toBe(200);
    expect(t.authenticate(b.body.token)).toBeNull();
    // Revoking the login key on the Connect page takes the keys it made with it.
    expect((await owner.req('DELETE', `/api/agents/${login.agent.id}`)).status).toBe(200);
    expect(t.authenticate(login.access_token)).toBeNull();
    expect(t.authenticate(a.body.token)).toBeNull();
    expect(t.authenticate(ui.body.token)).not.toBeNull();
  });

  it('revoking the login key on any path takes its keys along (the server CLI too), each with a tombstone', async () => {
    const cli = new Client(base);
    const s = await cli.start();
    await owner.req('POST', '/api/device/approve', { user_code: s.body.user_code });
    const login = (await cli.poll(s.body.device_code)).body;
    const auth = { Authorization: `Bearer ${login.access_token}`, 'Content-Type': 'application/json' };
    const a = (await cli.req('POST', '/agent/agents', { name: 'Codex on x', kind: 'codex' }, auth)).body;
    const b = (await cli.req('POST', '/agent/agents', { name: 'Cursor on x', kind: 'cursor' }, auth)).body;
    // What `carrybrain agent revoke <id>` runs: the tenant layer, not the HTTP route.
    t.revokeAgent('me', login.agent.id);
    expect(t.authenticate(login.access_token)).toBeNull();
    expect(t.authenticate(a.token)).toBeNull();
    expect(t.authenticate(b.token)).toBeNull();
    const kinds = t.index.prepare('SELECT kind FROM security_tombstones WHERE token_hash IN (SELECT token_hash FROM tokens WHERE agent_id IN (?, ?))').pluck().all(a.agent.id, b.agent.id);
    expect(kinds).toEqual(['revoked', 'revoked']);
  });

  it('the CLI side takes small bodies only, and key names from the login key are one printable line', async () => {
    const cli = new Client(base);
    const big = await cli.req('POST', '/agent/device/code', JSON.stringify({ hostname: 'x'.repeat(10_000) }), { 'Content-Type': 'application/json' });
    expect(big.status).toBe(413);
    const s = await cli.start();
    await owner.req('POST', '/api/device/approve', { user_code: s.body.user_code });
    const login = (await cli.poll(s.body.device_code)).body;
    const made = await cli.req('POST', '/agent/agents', { name: 'Codex\u202e\u200bon\nx', kind: 'codex' }, { Authorization: `Bearer ${login.access_token}`, 'Content-Type': 'application/json' });
    expect(made.body.agent.name).toBe('Codexon x');
  });

  it('CSRF: approve needs the session, X-CarryBrain, JSON and this origin', async () => {
    const s = await new Client(base).start();
    const code = s.body.user_code;
    expect((await new Client(base).req('POST', '/api/device/approve', { user_code: code })).status).toBe(401);
    expect((await owner.req('POST', '/api/device/approve', { user_code: code }, { 'Content-Type': 'application/json' })).status).toBe(403);
    expect((await owner.req('POST', '/api/device/approve', { user_code: code }, { 'Content-Type': 'text/plain', 'X-CarryBrain': '1' })).status).toBe(415);
    expect((await owner.req('POST', '/api/device/approve', { user_code: code }, { ...H, Origin: 'https://evil.example' })).status).toBe(403);
    // The CLI side refuses a browser page from elsewhere, and anything but a JSON POST.
    expect((await new Client(base).req('POST', '/agent/device/code', {}, { 'Content-Type': 'application/json', Origin: 'https://evil.example' })).status).toBe(403);
    expect((await new Client(base).req('POST', '/agent/device/code', '{}', { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect((await new Client(base).req('GET', '/agent/device/code', undefined, {})).status).toBe(405);
    // Still pending: none of those approved it.
    expect((await owner.req('POST', '/api/device/lookup', { user_code: code })).status).toBe(200);
  });

  it('brute force: 10 wrong codes per account and per address, then 429 even for the right one', async () => {
    const s = await new Client(base).start();
    const wrong = () => { let c: string; do { c = newUserCode(); } while (formatUserCode(c) === s.body.user_code); return formatUserCode(c); };
    for (let i = 0; i < DEVICE_LIMITS.lookupFailsPerAccount; i++) {
      expect((await owner.req('POST', '/api/device/lookup', { user_code: wrong() })).status).toBe(404);
    }
    const blocked = await owner.req('POST', '/api/device/lookup', { user_code: s.body.user_code });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    // Another address doesn't help: the account's budget is spent (and approving counts the same).
    const elsewhere = Object.assign(new Client(base), { jar: owner.jar });
    expect((await elsewhere.req('POST', '/api/device/approve', { user_code: s.body.user_code })).status).toBe(429);
    // A malformed code is not a guess.
    t.index.prepare('DELETE FROM device_attempts').run();
    expect((await owner.req('POST', '/api/device/lookup', { user_code: 'AEIOU' })).body.code).toBe('code_format');
    expect(t.index.prepare('SELECT COUNT(*) FROM device_attempts').pluck().get()).toBe(0);
  });

  it('starting codes and polling unknown codes are limited per address; fast polls get slow_down', async () => {
    const cli = new Client(base);
    for (let i = 0; i < DEVICE_LIMITS.startsPerIp; i++) expect((await cli.start()).status).toBe(200);
    const over = await cli.start();
    expect(over.status).toBe(429);
    expect(over.body.error).toBe('rate_limited');

    const poller = new Client(base);
    for (let i = 0; i < DEVICE_LIMITS.pollFailsPerIp; i++) expect((await poller.poll('x'.repeat(43))).body.error).toBe('invalid_grant');
    expect((await poller.poll('x'.repeat(43))).status).toBe(429);

    const fresh = new Client(base);
    const s = await fresh.start();
    expect((await fresh.poll(s.body.device_code)).body.error).toBe('authorization_pending');
    const fast = await fresh.poll(s.body.device_code);
    expect(fast.body).toMatchObject({ error: 'slow_down', interval: 10 });
  });

  it('agent kinds stay valid and the store is outside the brain file', () => {
    expect(t.openBrain('me').db.prepare(`SELECT name FROM sqlite_master WHERE name = 'device_codes'`).pluck().get()).toBeUndefined();
    expect(t.index.prepare(`SELECT name FROM sqlite_master WHERE name = 'device_codes'`).pluck().get()).toBe('device_codes');
  });
});

// ---------------------------------------------------------------- DeviceFlow on its own (time, codes, mint)

describe('DeviceFlow', () => {
  let now = 1_800_000_000_000;
  const flow = (mint = async (brainId: string, i: { name: string; scope: 'read' | 'write' }) => ({ token: `cb_${brainId}_${'a'.repeat(43)}`, agent: { id: 1, name: i.name, scope: i.scope } })) => {
    const db = asyncSql(openDb(join(mkdtempSync(join(tmpdir(), 'cb-device-flow-')), 'index.sqlite'), 'index'));
    return new DeviceFlow(db, { key: 'k'.repeat(40), publicUrl: 'https://brain.example/', now: () => now, mint });
  };
  const body = async (r: Response) => ({ status: r.status, ...(await r.json() as any) });

  it('codes: 8 letters from 20 (no vowels), formatted with a dash; normalizing accepts spaces and case', () => {
    expect(USER_CODE_ALPHABET).toHaveLength(20);
    expect(USER_CODE_ALPHABET).not.toMatch(/[AEIOUY01]/);
    const c = newUserCode();
    expect(c).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{8}$/);
    expect(normalizeUserCode(` ${formatUserCode(c).toLowerCase()} `)).toBe(c);
    expect(normalizeUserCode('ABCD-EFGH')).toBeNull(); // vowels are never in a code
    expect(normalizeUserCode('BCDF')).toBeNull();
  });

  it('expiry: after 10 minutes the CLI gets expired_token and the page can no longer find the code', async () => {
    const f = flow();
    const s = await body(await f.start({}, '198.51.100.7'));
    now += DEVICE_TTL_MS + 1000;
    await expect(f.lookup('me', { user_code: s.user_code }, '198.51.100.8')).rejects.toMatchObject({ status: 404 });
    expect((await body(await f.poll({ device_code: s.device_code }, '198.51.100.7'))).error).toBe('expired_token');
    expect((await body(await f.poll({ device_code: s.device_code }, '198.51.100.7'))).error).toBe('invalid_grant');
  });

  it('per-address guesses are counted across accounts (IPv6 per /48)', async () => {
    const f = flow();
    await f.start({}, '198.51.100.9');
    for (let i = 0; i < DEVICE_LIMITS.lookupFailsPerIp; i++) {
      await expect(f.lookup(`u-${i}`, { user_code: formatUserCode(newUserCode()) }, `2001:db8:aa:${i}::1`)).rejects.toMatchObject({ status: 404 });
    }
    await expect(f.lookup('u-new', { user_code: formatUserCode(newUserCode()) }, '2001:db8:aa:ffff::2')).rejects.toMatchObject({ status: 429 });
    await expect(f.lookup('u-new', { user_code: formatUserCode(newUserCode()) }, '2001:db8:bb::1')).rejects.toMatchObject({ status: 404 });
  });

  it('approvals: at most 10 an hour per account; the brain check runs before approving', async () => {
    const f = flow();
    const codes: string[] = [];
    for (let i = 0; i < 11; i++) codes.push((await body(await f.start({}, `198.51.${i}.1`))).user_code);
    for (let i = 0; i < 10; i++) await f.decide('me', 'approve', { user_code: codes[i] }, '198.51.100.1');
    await expect(f.decide('me', 'approve', { user_code: codes[10] }, '198.51.100.1')).rejects.toMatchObject({ status: 429 });
    const g = flow();
    const c = (await body(await g.start({}, '198.51.100.2'))).user_code;
    await expect(g.decide('me', 'approve', { user_code: c }, '198.51.100.3', () => { throw new HttpError(403, 'full', {}, 'limit_agents'); })).rejects.toMatchObject({ code: 'limit_agents' });
    // Refused before it was bound: still pending.
    expect((await g.lookup('me', { user_code: c }, '198.51.100.3')).client_name).toBe('CLI on unknown computer');
  });

  it('a mint that refuses (a deleted account, the agent cap) reaches the CLI as an error, never a token', async () => {
    const f = flow(async () => { throw new HttpError(403, 'You have 20 connected agents.', {}, 'limit_agents'); });
    const s = await body(await f.start({ hostname: 'x\u001b[31mevil' }, '198.51.100.4'));
    const info = await f.lookup('me', { user_code: s.user_code }, '198.51.100.4');
    expect(info.hostname).toBe('x[31mevil'); // control characters dropped
    expect(info.same_ip).toBe(true);
    await f.decide('me', 'approve', { user_code: s.user_code }, '198.51.100.4');
    const r = await body(await f.poll({ device_code: s.device_code }, '198.51.100.4'));
    expect(r).toMatchObject({ status: 403, error: 'limit_agents' });
    expect(r.access_token).toBeUndefined();
  });

  it('labels drop bidi marks, invisible and tag characters; "the same address" is never claimed for a local one', async () => {
    expect(cleanLabel('ab\u061cc\u2066d\u200ee\ufefff\u00adg\u2060h\u{e0041}i', 64)).toBe('abcdefghi');
    for (const ip of ['127.0.0.1', '::1', '10.1.2.3', '172.20.0.1', '192.168.1.9', '169.254.1.1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', 'unknown']) expect(isLocalAddress(ip)).toBe(true);
    for (const ip of ['198.51.100.4', '172.32.0.1', '2001:db8::1', '8.8.8.8']) expect(isLocalAddress(ip)).toBe(false);
    // Behind a proxy without TRUST_PROXY, the CLI and the owner both look like 127.0.0.1.
    const f = flow();
    const s = await body(await f.start({}, '127.0.0.1'));
    expect((await f.lookup('me', { user_code: s.user_code }, '127.0.0.1')).same_ip).toBeNull();
    const p = await body(await f.start({}, '198.51.100.30'));
    expect((await f.lookup('me', { user_code: p.user_code }, '10.0.0.2')).same_ip).toBeNull();
    expect((await f.lookup('me', { user_code: p.user_code }, '198.51.100.31')).same_ip).toBe(false);
  });

  it('two polls racing for one approved code: exactly one gets the token', async () => {
    let made = 0;
    const f = flow(async (b, i) => { made++; return { token: `cb_${b}_${'b'.repeat(43)}`, agent: { id: 2, name: i.name, scope: i.scope } }; });
    const s = await body(await f.start({}, '198.51.100.5'));
    await f.decide('me', 'approve', { user_code: s.user_code }, '198.51.100.5');
    const [a, b] = await Promise.all([f.poll({ device_code: s.device_code }, '198.51.100.5'), f.poll({ device_code: s.device_code }, '198.51.100.5')]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect(made).toBe(1);
  });
});

// ---------------------------------------------------------------- hosted (Node): cross-brain and caps

describe('device sign-in, hosted', () => {
  let dir: string;
  let t: Tenancy;
  let server: Server;
  let base: string;
  let mailer: MemoryMailer;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cb-device-hosted-'));
    t = new Tenancy(dir);
    mailer = new MemoryMailer();
    const cfg: Config = { mode: 'hosted', dataDir: dir, port: 0, host: '127.0.0.1', publicUrl: 'http://localhost:7416', adminPassword: undefined, trustProxy: { kind: 'proxy', hops: 1 } };
    server = createApp(cfg, t, { hosted: { env: { SESSION_SECRET: 's'.repeat(40), TOKEN_SIGNING_KEY: 'k'.repeat(40), RESEND_API_KEY: 're_test' }, mailer, config: { maxUsers: 100, signupsPerHour: 100_000, hashesPerSecond: 100_000 } } });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => { server.close(); t.close(); rmSync(dir, { recursive: true, force: true }); });

  async function account(email: string) {
    const b = new Client(base);
    expect((await b.req('POST', '/api/auth/signup', { email, password: PW })).status).toBe(200);
    const m = [...mailer.sent].reverse().find((x) => x.to === email)!;
    const token = /\/#\/verify\/([A-Za-z0-9_-]+)/.exec(m.text)![1];
    expect((await b.req('POST', '/api/auth/verify', { token })).status).toBe(200);
    const me = await b.req('GET', '/api/me');
    return { b, brain: me.body.id as string };
  }

  it('the code binds to the approver\'s brain only; another account can\'t see or take it', async () => {
    const ada = await account('ada@example.com');
    const bob = await account('bob@example.com');
    const cli = new Client(base);
    const s = await cli.start();
    expect(s.status).toBe(200);
    expect(s.body.verification_uri).toBe('http://localhost:7416/#/device');
    // Signed out: no lookup at all.
    expect((await new Client(base).req('POST', '/api/device/lookup', { user_code: s.body.user_code })).status).toBe(401);
    expect((await ada.b.req('POST', '/api/device/approve', { user_code: s.body.user_code })).body.status).toBe('approved');
    expect((await bob.b.req('POST', '/api/device/lookup', { user_code: s.body.user_code })).status).toBe(404);
    const got = await cli.poll(s.body.device_code);
    expect(got.status).toBe(200);
    const brainId = /^cb_([a-z0-9-]+)_/.exec(got.body.access_token)![1];
    const adaAgents = (await ada.b.req('GET', '/api/agents')).body.agents.map((a: any) => a.id);
    expect(adaAgents).toContain(got.body.agent.id);
    const bobAgents = (await bob.b.req('GET', '/api/agents')).body.agents;
    expect(bobAgents.some((a: any) => a.name === 'CLI on test-laptop')).toBe(false);
    // A signed token for Ada's brain that reads Ada's brief.
    expect((await cli.req('GET', '/agent/brief?topic=__check__', undefined, { Authorization: `Bearer ${got.body.access_token}` })).status).toBe(200);
    expect(brainId).not.toBe('me');
    // The codes live in the user directory, not in any brain or the index.
    expect(t.openBrain(brainId).db.prepare(`SELECT name FROM sqlite_master WHERE name = 'device_codes'`).pluck().get()).toBeUndefined();
    // The login key makes keys in Ada's brain only.
    const child = await cli.req('POST', '/agent/agents', { name: 'Codex on test-laptop', kind: 'codex' }, { Authorization: `Bearer ${got.body.access_token}`, 'Content-Type': 'application/json' });
    expect(child.body.token).toMatch(new RegExp(`^cb_${brainId}_[0-9a-f]{64}_[0-9a-f]{32}$`));
  });

  it('deleting the account drops the codes it approved: none makes a key later', async () => {
    const dan = await account('dan@example.com');
    const cli = new Client(base);
    const s = await cli.start();
    expect((await dan.b.req('POST', '/api/device/approve', { user_code: s.body.user_code })).body.status).toBe('approved');
    expect((await dan.b.req('POST', '/api/account/delete', { password: PW })).status).toBe(200);
    const r = await cli.poll(s.body.device_code);
    expect(r.body.access_token).toBeUndefined();
    expect(r.body.error).toBe('invalid_grant');
  });

  it('the agent cap: a full brain is told on the approve page, and the CLI gets no token', async () => {
    const cara = await account('cara@example.com');
    const brain = t.openBrain(cara.brain);
    for (let i = 0; i < HOSTED_LIMITS.agents; i++) t.createAgent(cara.brain, { name: `A${i}`, kind: 'other' });
    expect(brain.db.prepare('SELECT COUNT(*) FROM agents WHERE revoked_at IS NULL').pluck().get()).toBe(HOSTED_LIMITS.agents);
    const cli = new Client(base);
    const s = await cli.start();
    const r = await cara.b.req('POST', '/api/device/approve', { user_code: s.body.user_code });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('limit_agents');
    expect((await cli.poll(s.body.device_code)).body.error).toBe('authorization_pending');
  });
});

// ---------------------------------------------------------------- the CLI: carrybrain login, install, uninstall, OpenBot

describe('carrybrain login and install (link sign-in, one key per agent)', () => {
  let dir: string;
  let t: Tenancy;
  let server: Server;
  let base: string;
  let owner: Client;
  let home: string;
  let lines: string[];
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cb-device-cli-'));
    t = new Tenancy(dir);
    const cfg: Config = { mode: 'self-host', dataDir: dir, port: 0, host: '127.0.0.1', publicUrl: 'http://localhost:7417', adminPassword: PW };
    server = createApp(cfg, t);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    owner = new Client(base);
    await owner.req('POST', '/api/login', { password: PW });
  });
  afterAll(() => { server.close(); t.close(); rmSync(dir, { recursive: true, force: true }); });
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cb-device-home-'));
    lines = [];
    t.index.prepare('DELETE FROM device_attempts').run();
  });
  const cfgPath = () => join(home, '.config', 'carrybrain', 'config.json');
  const ctxFor = (extra: Partial<Ctx> = {}) => defaultCtx({
    home, cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' }, configPath: cfgPath(), self: 'carrybrain', log: (l) => lines.push(l), ...extra,
  });

  /** runLogin against the real server; "the browser" approves (or denies) on the first wait. */
  async function login(decision: 'approve' | 'deny' | 'read' = 'approve') {
    let opened = '';
    let code = '';
    const code_ = await runLogin({
      url: base, configPath: cfgPath(), hostname: 'test-laptop', env: {}, log: (l) => { lines.push(l); const m = /code: (\S+)/.exec(l); if (m) code = m[1]; },
      openUrl: async (u) => { opened = u; return true; },
      sleep: async () => {
        if (!code) return;
        if (decision === 'deny') await owner.req('POST', '/api/device/deny', { user_code: code });
        else await owner.req('POST', '/api/device/approve', { user_code: code, ...(decision === 'read' ? { scope: 'read' } : {}) });
        code = '';
      },
    });
    return { code: code_, opened };
  }

  it('login: prints the code, opens <server>/#/device, saves the key (mode 600)', async () => {
    const r = await login();
    expect(r.code).toBe(0);
    expect(r.opened).toBe(`${base}/#/device`);
    expect(lines.join('\n')).toMatch(/First copy your one-time code: [BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}/);
    expect(lines.join('\n')).toContain('Signed in to');
    const cfg = readUserConfig(cfgPath());
    expect(cfg.default_url).toBe(base);
    expect(cfg.servers![base].token).toMatch(/^cb_me_/);
    expect(statSync(cfgPath()).mode & 0o777).toBe(0o600);
  });

  it('login: denied in the browser exits 1 and saves nothing', async () => {
    const r = await login('deny');
    expect(r.code).toBe(1);
    expect(lines.join('\n')).toContain('Denied in the browser');
    expect(readUserConfig(cfgPath()).servers).toBeUndefined();
  });

  it('login: honours slow_down and refuses a server that answers with something odd', async () => {
    const seen: number[] = [];
    let n = 0;
    const fake = (async (url: string) => {
      const ok = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });
      if (String(url).endsWith('/agent/device/code')) return ok(200, { device_code: 'd'.repeat(43), user_code: 'WDJB-MJHT', expires_in: 600, interval: 5, verification_uri: 'https://evil.example/' });
      n++;
      if (n === 1) return ok(400, { error: 'slow_down', interval: 10 });
      if (n === 2) return ok(400, { error: 'authorization_pending' });
      return ok(200, { access_token: `cb_me_${'z'.repeat(43)}`, agent: { name: 'CLI', scope: 'write' } });
    }) as unknown as typeof fetch;
    let opened = '';
    const code = await runLogin({ url: 'https://brain.example', fetch: fake, configPath: cfgPath(), env: {}, log: (l) => lines.push(l), sleep: async (ms) => { seen.push(ms); }, openUrl: async (u) => { opened = u; return true; } });
    expect(code).toBe(0);
    expect(seen).toEqual([5000, 10000, 10000]);
    expect(opened).toBe('https://brain.example/#/device'); // built here, never the answer's verification_uri
    const bad = (async () => new Response(JSON.stringify({ device_code: 'short', user_code: 'AAAA-AAAA' }), { status: 200 })) as unknown as typeof fetch;
    await expect(runLogin({ url: 'https://brain.example', fetch: bad, configPath: cfgPath(), env: {}, log: () => {} })).rejects.toThrow(/not a sign-in code/);
    await expect(runLogin({ url: 'http://brain.example', configPath: cfgPath(), env: {}, log: () => {} })).rejects.toThrow(/use https/);
  });

  it('install after a link login: each agent gets its own key; a second run makes none; uninstall revokes it', async () => {
    expect((await login()).code).toBe(0);
    for (const d of ['.codex', '.cursor']) mkdirSync(join(home, d));
    expect(await runInstall(ctxFor(), ['codex', 'cursor'], { dry: false, hostname: 'test-laptop' })).toBe(0);
    const cfg = readUserConfig(cfgPath()).servers![base];
    const codexKey = cfg.agents!.codex!;
    expect(codexKey).toMatchObject({ minted: true });
    expect(cfg.agents!.cursor!.token).not.toBe(codexKey.token);
    const brain = t.openBrain('me');
    expect(brain.getAgent(codexKey.agent_id!)).toMatchObject({ name: 'Codex on test-laptop', kind: 'codex', revoked_at: null });
    expect(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).toContain(cfg.agents!.cursor!.token!);
    expect(readFileSync(join(home, '.config', 'carrybrain', 'mcp-token'), 'utf8').trim()).toBe(codexKey.token);
    expect(lines.join('\n')).toContain('its own key "Codex on test-laptop"');

    const count = () => brain.db.prepare('SELECT COUNT(*) FROM agents').pluck().get();
    const before = count();
    lines = [];
    expect(await runInstall(ctxFor(), ['codex', 'cursor'], { dry: false, hostname: 'test-laptop' })).toBe(0);
    expect(count()).toBe(before);
    expect(lines.join('\n')).toContain('Already installed');
    // Checked through the login key: the agents' own keys were never used, so they don't look like they read the brain.
    expect(brain.getAgent(codexKey.agent_id!)!.last_seen_at).toBeNull();

    expect(await runUninstall(ctxFor(), ['codex'], { dry: false })).toBe(0);
    expect(brain.getAgent(codexKey.agent_id!)!.revoked_at).not.toBeNull();
    expect(readUserConfig(cfgPath()).servers![base].agents!.codex).toBeUndefined();
    expect(readUserConfig(cfgPath()).servers![base].agents!.cursor).toBeDefined();
  });

  it('logging in again revokes the earlier login key and the keys it made; install then makes new ones', async () => {
    expect((await login()).code).toBe(0);
    mkdirSync(join(home, '.cursor'));
    await runInstall(ctxFor(), ['cursor'], { dry: false, hostname: 'h' });
    const first = readUserConfig(cfgPath()).servers![base];
    const oldLogin = first.token!;
    const oldKey = first.agents!.cursor!;
    expect((await login()).code).toBe(0);
    expect(lines.join('\n')).toContain('Revoked the earlier sign-in');
    expect(t.authenticate(oldLogin)).toBeNull();
    expect(t.authenticate(oldKey.token!)).toBeNull();
    await runInstall(ctxFor(), ['cursor'], { dry: false, hostname: 'h' });
    const next = readUserConfig(cfgPath()).servers![base].agents!.cursor!;
    expect(next.token).not.toBe(oldKey.token);
    expect(t.authenticate(next.token!)).not.toBeNull();
    // A Connect-page key can't revoke itself through this route.
    const ui = await owner.req('POST', '/api/agents', { name: 'x', kind: 'codex' });
    expect((await owner.req('DELETE', '/agent/agents/self', undefined, { Authorization: `Bearer ${ui.body.token}` })).status).toBe(403);
  });

  it('install with a revoked per-agent key makes a fresh one', async () => {
    expect((await login()).code).toBe(0);
    mkdirSync(join(home, '.cursor'));
    await runInstall(ctxFor(), ['cursor'], { dry: false, hostname: 'h' });
    const first = readUserConfig(cfgPath()).servers![base].agents!.cursor!;
    await owner.req('DELETE', `/api/agents/${first.agent_id}`);
    await runInstall(ctxFor(), ['cursor'], { dry: false, hostname: 'h' });
    const second = readUserConfig(cfgPath()).servers![base].agents!.cursor!;
    expect(second.token).not.toBe(first.token);
    expect(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).toContain(second.token!);
  });

  it('install with a --token login: every agent shares it, and says how to get one key each', async () => {
    const ui = await owner.req('POST', '/api/agents', { name: 'This computer', kind: 'other' });
    writeLogin(base, ui.body.token, cfgPath());
    mkdirSync(join(home, '.cursor'));
    expect(await runInstall(ctxFor(), ['cursor'], { dry: false })).toBe(0);
    expect(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).toContain(ui.body.token);
    expect(lines.join('\n')).toContain('Every agent shares your login key');
  });

  it('install with no login offers the link sign-in first (and says how without a terminal)', async () => {
    mkdirSync(join(home, '.cursor'));
    const asked: string[] = [];
    let signedIn = 0;
    const code = await runInstall(ctxFor(), ['cursor'], {
      dry: false, hostname: 'h', confirm: async (q) => { asked.push(q); return true; },
      signIn: async () => { signedIn++; const r = await login(); return r.code; },
    });
    expect(code).toBe(0);
    expect(asked[0]).toMatch(/not signed in.*Sign in now with a link/);
    expect(signedIn).toBe(1);
    expect(readUserConfig(cfgPath()).servers![base].agents!.cursor!.minted).toBe(true);
    // No terminal (no confirm): the old answer, with the new command.
    rmSync(cfgPath());
    await expect(runInstall(ctxFor(), ['cursor'], { dry: false })).rejects.toThrow(/carrybrain login/);
  });

  it('install openbot: explains the Codex and Claude Code path, offers to connect them, prints the house rule', async () => {
    expect((await login()).code).toBe(0);
    mkdirSync(join(home, '.codex'));
    const asked: string[] = [];
    expect(await runInstall(ctxFor(), ['openbot'], { dry: false, hostname: 'h', confirm: async (q) => { asked.push(q); return true; } })).toBe(0);
    const out = lines.join('\n');
    expect(asked[0]).toMatch(/OpenBot's teammates use Codex and Claude Code's own setup/);
    expect(out).toMatch(/^Codex$/m);
    expect(out).toMatch(/^Claude Code$/m);
    expect(out).toContain('Codex teammates read ~/.codex');
    expect(out).toContain('Use my Claude Code setup');
    expect(out).toContain('Use CarryBrain (the connector). Start every task with get_brief.');
    expect(out).toContain('pass helper = "<your name or role>"');
    expect(out).not.toMatch(/chat/i);
    // Declined: nothing else is installed, the steps still print.
    lines = [];
    const h2 = mkdtempSync(join(tmpdir(), 'cb-device-home-'));
    writeLogin(base, readUserConfig(cfgPath()).servers![base].token!, join(h2, 'cfg.json'));
    const ctx2 = defaultCtx({ home: h2, cwd: h2, env: { HOME: h2, PATH: '/usr/bin:/bin' }, configPath: join(h2, 'cfg.json'), self: 'carrybrain', log: (l) => lines.push(l) });
    expect(await runInstall(ctx2, ['openbot'], { dry: false, confirm: async () => false })).toBe(0);
    expect(lines.join('\n')).not.toMatch(/^Codex$/m);
    expect(lines.join('\n')).toContain('paste this line into each OpenBot teammate');
  });

  it('the hook in a session OpenBot started reports "openbot"; a plain session reports its own agent', async () => {
    expect((await login()).code).toBe(0);
    const brain = t.openBrain('me');
    brain.db.prepare('DELETE FROM agent_hooks').run();
    const out = await runHookBrief({ agent: 'claude-code', input: { cwd: home }, configPath: cfgPath(), env: { OPENBOT_AGENT_PROCESS: '1' } });
    expect(JSON.parse(out).hookSpecificOutput.hookEventName).toBe('SessionStart'); // still Claude Code's format
    await runHookBrief({ agent: 'codex', input: { cwd: home }, configPath: cfgPath(), env: {} });
    expect(brain.db.prepare('SELECT client FROM agent_hooks ORDER BY client').pluck().all()).toEqual(['codex', 'openbot']);
  });
});
