// QA hardening on the Node server: https redirect and HSTS, security headers, sessions (sign-out epoch, password
// change, 14 days with sliding renewal), 404/400 for static paths, 413 for big bodies, Origin on /mcp and /agent/*,
// file modes, and save without source_kind. The Workers build has the same checks in worker/test/worker.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/server.js';
import { Tenancy } from '../src/tenancy.js';
import { CSP, MAX_BODY } from '../src/app.js';
import type { Config } from '../src/config.js';

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

/** Raw request, so tests control every header. body may be a list of chunks (sent chunked, no Content-Length). */
function raw(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string | string[]) {
  return new Promise<Res>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (Array.isArray(body)) { for (const c of body) req.write(c); req.end(); } else req.end(body);
  });
}

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function startApp(over: Partial<Config> = {}, dataDir?: string) {
  const d = dataDir ?? mkdtempSync(join(tmpdir(), 'cb-hard-'));
  if (!dataDir) dirs.push(d);
  const t = new Tenancy(d);
  const cfg: Config = { mode: 'self-host', dataDir: d, port: 0, host: '127.0.0.1', publicUrl: 'https://brain.example.com', adminPassword: 'correct horse battery', ...over };
  const s = createApp(cfg, t);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  return { port, dir: d, tenancy: t, stop: () => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); t.close(); }) };
}

const JSON_H = { 'Content-Type': 'application/json', 'X-CarryBrain': '1' };
const login = async (port: number, password = 'correct horse battery') => {
  const r = await raw(port, 'POST', '/api/login', JSON_H, JSON.stringify({ password }));
  expect(r.status).toBe(200);
  return { cookie: String((r.headers['set-cookie'] as string[])[0]).split(';')[0], setCookie: (r.headers['set-cookie'] as string[])[0] };
};
const brainStatus = async (port: number, cookie: string) => (await raw(port, 'GET', '/api/brain', { cookie })).status;

describe('https on a TLS-terminating proxy (TRUST_PROXY)', () => {
  it('GET/HEAD over http redirect to PUBLIC_URL; other methods are refused before credentials are read', async () => {
    const app = await startApp({ trustProxy: { kind: 'proxy', hops: 1 } });
    const http = { 'X-Forwarded-Proto': 'http' };
    try {
      const get = await raw(app.port, 'GET', '/api/brain?x=1', http);
      expect(get.status).toBe(301);
      expect(get.headers.location).toBe('https://brain.example.com/api/brain?x=1');
      const page = await raw(app.port, 'GET', '//evil.example/', { ...http, Host: 'evil.example' });
      expect(page.status).toBe(301);
      expect(String(page.headers.location).startsWith('https://brain.example.com/')).toBe(true); // never another host
      expect((await raw(app.port, 'HEAD', '/', http)).status).toBe(301);
      const post = await raw(app.port, 'POST', '/api/login', { ...http, ...JSON_H }, JSON.stringify({ password: 'correct horse battery' }));
      expect(post.status).toBe(403);
      expect(post.headers['set-cookie']).toBeUndefined();
      expect((await raw(app.port, 'POST', '/mcp', { ...http, 'Content-Type': 'application/json' }, '{}')).status).toBe(403);
      // Over https (as the proxy says): served, with HSTS.
      const ok = await raw(app.port, 'GET', '/api/session', { 'X-Forwarded-Proto': 'https' });
      expect(ok.status).toBe(200);
      expect(ok.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
      expect(get.headers['strict-transport-security']).toBeUndefined();
    } finally { await app.stop(); }
  });

  it('without TRUST_PROXY, X-Forwarded-Proto is ignored (nothing to trust it)', async () => {
    const app = await startApp();
    try {
      expect((await raw(app.port, 'GET', '/api/session', { 'X-Forwarded-Proto': 'http' })).status).toBe(200);
    } finally { await app.stop(); }
  });
});

describe('security headers and static paths', () => {
  it('every response carries CSP, X-Frame-Options, Referrer-Policy, nosniff and HSTS (https PUBLIC_URL)', async () => {
    const app = await startApp();
    try {
      for (const path of ['/', '/styles.css', '/fonts/fonts.css', '/nope.js', '/api/session', '/api/brain', '/healthz', '/%E0%A4%A']) {
        const r = await raw(app.port, 'GET', path);
        expect(r.headers['content-security-policy'], path).toBe(CSP);
        expect(r.headers['x-frame-options'], path).toBe('DENY');
        expect(r.headers['referrer-policy'], path).toBe('no-referrer');
        expect(r.headers['x-content-type-options'], path).toBe('nosniff');
        expect(r.headers['strict-transport-security'], path).toBe('max-age=31536000; includeSubDomains');
      }
    } finally { await app.stop(); }
  });

  it('no HSTS when PUBLIC_URL is plain http', async () => {
    const app = await startApp({ publicUrl: 'http://localhost:7411' });
    try {
      const r = await raw(app.port, 'GET', '/');
      expect(r.headers['strict-transport-security']).toBeUndefined();
      expect(r.headers['content-security-policy']).toBe(CSP);
    } finally { await app.stop(); }
  });

  it('only / and real files are served; unknown paths are 404 and a malformed path is 400', async () => {
    const app = await startApp();
    try {
      expect((await raw(app.port, 'GET', '/')).body).toContain('<title>CarryBrain');
      expect((await raw(app.port, 'GET', '/index.html')).status).toBe(200);
      expect((await raw(app.port, 'GET', '/fonts/dm-sans-latin-400-normal.woff2')).headers['content-type']).toBe('font/woff2');
      for (const path of ['/nope.js', '/.env', '/connect/some-page', '/fonts', '/../package.json', '/%2e%2e/package.json']) {
        const r = await raw(app.port, 'GET', path);
        expect(r.status, path).toBe(404);
        expect(r.body).not.toContain('<title>CarryBrain');
      }
      expect((await raw(app.port, 'GET', '/%E0%A4%A')).status).toBe(400);
    } finally { await app.stop(); }
  });

  it('the UI makes no third-party requests (no Google Fonts)', async () => {
    const app = await startApp();
    try {
      const html = (await raw(app.port, 'GET', '/')).body;
      expect(html).not.toMatch(/https?:\/\//);
      expect(html).toContain('/fonts/fonts.css');
    } finally { await app.stop(); }
  });
});

describe('sessions', () => {
  it('sign-out ends every session; a request without a session cannot sign the owner out', async () => {
    const app = await startApp();
    try {
      const a = (await login(app.port)).cookie;
      const b = (await login(app.port)).cookie;
      expect((await raw(app.port, 'POST', '/api/logout', JSON_H, '{}')).status).toBe(200);
      expect(await brainStatus(app.port, b)).toBe(200);
      const out = await raw(app.port, 'POST', '/api/logout', { ...JSON_H, cookie: a }, '{}');
      expect(String(out.headers['set-cookie'])).toContain('Max-Age=0');
      expect(await brainStatus(app.port, a)).toBe(401);
      expect(await brainStatus(app.port, b)).toBe(401);
      expect(await brainStatus(app.port, (await login(app.port)).cookie)).toBe(200);
    } finally { await app.stop(); }
  });

  it('changing ADMIN_PASSWORD ends old sessions; the epoch survives a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cb-hard-pw-'));
    dirs.push(dir);
    let app = await startApp({}, dir);
    const before = (await login(app.port)).cookie;
    await raw(app.port, 'POST', '/api/logout', { ...JSON_H, cookie: (await login(app.port)).cookie }, '{}');
    const after = (await login(app.port)).cookie;
    await app.stop();

    app = await startApp({}, dir); // same password: the newer session still works, the signed-out one doesn't
    expect(await brainStatus(app.port, after)).toBe(200);
    expect(await brainStatus(app.port, before)).toBe(401);
    await app.stop();

    app = await startApp({ adminPassword: 'a brand new password' }, dir);
    try {
      expect(await brainStatus(app.port, after)).toBe(401);
    } finally { await app.stop(); }
  });

  it('lasts 14 days, renewed on use (sliding), and expires', async () => {
    const app = await startApp();
    try {
      const { cookie, setCookie } = await login(app.port);
      expect(setCookie).toContain(`Max-Age=${14 * 86400}`);
      expect((await raw(app.port, 'GET', '/api/brain', { cookie })).headers['set-cookie']).toBeUndefined(); // fresh: no renewal
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + 2 * 86_400_000);
      const renewed = await raw(app.port, 'GET', '/api/brain', { cookie });
      expect(renewed.status).toBe(200);
      const fresh = String((renewed.headers['set-cookie'] as string[])[0]).split(';')[0];
      expect(fresh).not.toBe(cookie);
      vi.spyOn(Date, 'now').mockReturnValue(now + 15 * 86_400_000);
      expect(await brainStatus(app.port, cookie)).toBe(401); // the old one ran out
      expect(await brainStatus(app.port, fresh)).toBe(200); // the renewed one runs to day 16
    } finally { await app.stop(); }
  });
});

describe('request bodies and origins', () => {
  it('413 for a body over the limit: by Content-Length, and while streaming (chunked)', async () => {
    const app = await startApp();
    try {
      const big = await raw(app.port, 'POST', '/api/login', JSON_H, JSON.stringify({ password: 'x'.repeat(MAX_BODY) }));
      expect(big.status).toBe(413);
      expect(JSON.parse(big.body).error).toBe('Body too large');
      const chunks = Array.from({ length: 15 }, () => 'x'.repeat(100_000));
      const streamed = await raw(app.port, 'POST', '/api/login', JSON_H, chunks);
      expect(streamed.status).toBe(413);
      // The server still answers afterwards.
      expect((await raw(app.port, 'GET', '/healthz')).status).toBe(200);
    } finally { await app.stop(); }
  });

  it('/mcp and /agent/* refuse a foreign Origin; agents without Origin, and save without source_kind, work', async () => {
    const app = await startApp();
    try {
      const { token } = app.tenancy.createAgent('me', { name: 'Bot', kind: 'other' });
      const auth = { Authorization: `Bearer ${token}` };
      expect((await raw(app.port, 'GET', '/agent/brief', { ...auth, Origin: 'https://evil.example' })).status).toBe(403);
      expect((await raw(app.port, 'POST', '/mcp', { ...auth, Origin: 'http://localhost:6274', 'Content-Type': 'application/json' }, '{}')).status).toBe(403);
      expect((await raw(app.port, 'GET', '/agent/brief', { ...auth, Origin: 'https://brain.example.com' })).status).toBe(200);
      expect((await raw(app.port, 'GET', '/agent/brief', auth)).status).toBe(200);

      const client = new Client({ name: 'test', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${app.port}/mcp`), { requestInit: { headers: auth } }));
      const r = await client.callTool({ name: 'save', arguments: { text: 'Standups are at 9:30', topic: 'team' } });
      await client.close();
      const saved = JSON.parse((r.content as any)[0].text);
      expect(saved.status).toBe('saved');
      expect(app.tenancy.openBrain('me').getFact(saved.id)!.source_kind).toBe('agent');
    } finally { await app.stop(); }
  });
});

describe('data files are owner-only', () => {
  it('the data dir is 700 and index.sqlite, brain files and their -wal/-shm are 600', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cb-hard-mode-'));
    dirs.push(dir);
    const t = new Tenancy(dir);
    t.createAgent('me', { name: 'Bot', kind: 'other' }); // opens the brain and writes
    const mode = (p: string) => statSync(p).mode & 0o777;
    try {
      expect(mode(dir)).toBe(0o700);
      expect(mode(join(dir, 'brains'))).toBe(0o700);
      for (const f of ['index.sqlite', 'brains/me.sqlite']) {
        for (const p of [f, `${f}-wal`, `${f}-shm`].map((x) => join(dir, x))) if (existsSync(p)) expect(mode(p), p).toBe(0o600);
        expect(existsSync(join(dir, `${f}-wal`))).toBe(true);
      }
    } finally { t.close(); }
  });
});
