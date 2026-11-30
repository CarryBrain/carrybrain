// Node HTTP server: the shared handler in app.ts (/mcp, /agent/*, /api/*, /healthz), plus app/web/ served from disk.
// This file only adapts node:http to web-standard Request/Response; the routes and checks live in app.ts.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize as normPath, sep } from 'node:path';
import { clientIp, requestScheme, type SessionStore } from './auth.js';
import type { Config } from './config.js';
import { createHandler, isAppPath, MAX_BODY, requireHttps, securityHeaders, type AppHandler, type Scheme } from './app.js';
import { APP_ROOT } from './db.js';
import { PUBLISHED_CLI } from './snippets.js';
import type { Tenancy } from './tenancy.js';
import { NodeBackups } from './backup.js';
import { createNodeHosted, type NodeHostedOptions } from './hosted/node.js';
import { turnstileFromEnv } from './hosted/accounts.js';
import { turnstileCsp } from './hosted/front.js';
import { DeviceFlow, tenancyMint } from './device.js';
import { asyncSql } from './sql.js';

export { isJsonContentType, isLoopbackHostHeader, API_HEADER } from './app.js';

const WEB_DIR = join(APP_ROOT, 'web');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8',
};
/** After a response, at most this much of an unread request body is read and dropped (so the client sees the answer); past it the socket closes. */
const DRAIN_LIMIT = 8 * MAX_BODY;

/** The session HMAC key, created once and kept in index.sqlite. */
function sessionSecret(tenancy: Tenancy): string {
  let secret = tenancy.getMeta('session_secret');
  if (!secret) { secret = randomBytes(32).toString('hex'); tenancy.setMeta('session_secret', secret); }
  return secret;
}

/** The session epoch, kept in index.sqlite next to the secret. */
function sessionStore(tenancy: Tenancy): SessionStore {
  return {
    epoch: () => Number(tenancy.getMeta('session_epoch') ?? 0),
    bump: () => tenancy.setMeta('session_epoch', String(Number(tenancy.getMeta('session_epoch') ?? 0) + 1)),
  };
}

export interface AppOptions {
  /** Snapshots and restore (src/backup.ts). Default: a NodeBackups on the same DATA_DIR. */
  backups?: NodeBackups;
  /** Take the day's snapshot before the first request after 03:00 local (carrybrain serve turns this on). */
  autoSnapshot?: boolean;
  /** Hosted mode only (CARRYBRAIN_MODE=hosted): test overrides for the account layer (src/hosted/node.ts). */
  hosted?: Omit<NodeHostedOptions, 'publicUrl' | 'cliCommand' | 'restore'>;
}

export function createApp(cfg: Config, tenancy: Tenancy, opts: AppOptions = {}): Server {
  const backups = opts.backups ?? new NodeBackups(tenancy);
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(cfg.host);
  if (cfg.mode === 'self-host' && !cfg.adminPassword && !loopback) {
    throw new Error('Set ADMIN_PASSWORD before listening on a non-local address (HOST).');
  }
  if (cfg.mode === 'self-host' && !loopback && cfg.adminPassword!.length < 12) {
    throw new Error(`ADMIN_PASSWORD is too short for a non-local address (HOST=${cfg.host}): use at least 12 characters.`);
  }
  // Hosted: accounts, signed tokens and one brain per user (src/hosted/). Self-host: exactly as before.
  const handler = cfg.mode === 'hosted'
    ? createNodeHosted(tenancy, { ...opts.hosted, publicUrl: cfg.publicUrl, cliCommand: PUBLISHED_CLI, restore: backups }).handler
    : createHandler(
      { mode: cfg.mode, publicUrl: cfg.publicUrl, adminPassword: cfg.adminPassword, loopback },
      {
        tenancy, sessionSecret: sessionSecret(tenancy), sessions: sessionStore(tenancy), cliCommand: PUBLISHED_CLI, restore: backups,
        // The CLI's device sign-in: codes in index.sqlite (never in the brain file), agents made in the brain "me".
        device: new DeviceFlow(asyncSql(tenancy.index), { key: sessionSecret(tenancy), publicUrl: cfg.publicUrl, mint: tenancyMint(tenancy) }),
      },
    );

  // Hosted with Turnstile on: the CSP lets sign-up load it (static files included).
  const turnstile = cfg.mode === 'hosted' && !!turnstileFromEnv({ ...(opts.hosted?.env ?? process.env) });
  return createServer(async (req, res) => {
    const scheme = requestScheme(req, cfg.trustProxy);
    const headers = turnstileCsp(securityHeaders(cfg.publicUrl, scheme), turnstile);
    try {
      let url: URL;
      try { url = new URL(req.url ?? '/', 'http://local'); } catch { return send(res, 400, { error: 'Bad request' }, headers); }
      if (isAppPath(url.pathname, cfg.mode)) {
        if (url.pathname !== '/healthz') {
          // Fail closed: a restore that replaced a brain file but didn't put its agents' security state back yet is
          // finished first. Until that works, nothing is authenticated or served (agents and the UI retry).
          try { backups.finishPending(); } catch (e) {
            console.error('carrybrain: finishing a restore failed; answering 503 until it works', e);
            return send(res, 503, restoreUnavailable(url.pathname), { ...headers, 'Retry-After': '5' });
          }
        }
        if (opts.autoSnapshot) await backups.maybeSnapshot(); // before the request changes anything
        return await serveApp(handler, req, res, cfg, scheme);
      }
      const insecure = requireHttps(req.method ?? 'GET', url.pathname + url.search, cfg.publicUrl, scheme);
      if (insecure) return send(res, insecure.status, insecure.status === 301 ? null : { error: 'Use https.' }, { ...headers, ...Object.fromEntries(insecure.headers) });
      return serveStatic(res, url.pathname, headers);
    } catch (e) {
      console.error(e);
      if (!res.headersSent) send(res, 500, { error: 'Internal error' }, headers);
      else res.destroy();
    }
  });
}

function restoreUnavailable(pathname: string): unknown {
  const message = 'The brain is finishing a restore. Try again in a moment.';
  return pathname === '/mcp' ? { jsonrpc: '2.0', error: { code: -32000, message }, id: null } : { error: message };
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string>) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body === null ? undefined : JSON.stringify(body));
}

/**
 * The request body as a web stream. Cancelling it (the handler hit the size limit) pauses the request instead of
 * destroying the socket, so the 413 still reaches the client.
 */
function bodyStream(req: IncomingMessage): ReadableStream<Uint8Array> {
  let done = false;
  return new ReadableStream<Uint8Array>({
    start(c) {
      req.on('data', (chunk: Buffer) => {
        if (done) return;
        c.enqueue(new Uint8Array(chunk));
        if ((c.desiredSize ?? 0) <= 0) req.pause();
      });
      req.on('end', () => { if (!done) { done = true; c.close(); } });
      req.on('error', (e) => { if (!done) { done = true; c.error(e); } });
    },
    pull() { req.resume(); },
    cancel() { done = true; req.pause(); },
  });
}

/** After the response: drop the rest of an unread body so the client reads the answer, up to DRAIN_LIMIT. */
function drain(req: IncomingMessage) {
  if (req.complete) return;
  let seen = 0;
  req.removeAllListeners('data');
  req.on('data', (chunk: Buffer) => { seen += chunk.length; if (seen > DRAIN_LIMIT) req.socket.destroy(); });
  req.resume();
}

/** node:http -> Request -> the shared handler -> Response -> node:http. */
async function serveApp(handler: AppHandler, req: IncomingMessage, res: ServerResponse, cfg: Config, scheme: Scheme | undefined) {
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
  const method = req.method ?? 'GET';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  // The URL's host is a placeholder: the handler reads the real Host header, which may not be a valid URL host.
  const request = new Request(new URL(req.url ?? '/', 'http://local'), {
    method, headers,
    ...(hasBody ? { body: bodyStream(req), duplex: 'half' } : {}),
  } as RequestInit);
  const response = await handler(request, { clientIp: clientIp(req, cfg.trustProxy), scheme });
  const out: Record<string, string | string[]> = {};
  response.headers.forEach((v, k) => { if (k !== 'set-cookie') out[k] = v; });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) out['set-cookie'] = cookies;
  res.writeHead(response.status, out);
  if (response.body && method !== 'HEAD') {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
  }
  res.end();
  drain(req);
}

/** app/web/ from disk. Only real files are served; / is index.html. Anything else is a 404 (the UI uses hash routes). */
function serveStatic(res: ServerResponse, pathname: string, headers: Record<string, string>) {
  let rel: string;
  try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, { error: 'Bad path' }, headers); }
  if (rel.includes('\0')) return send(res, 400, { error: 'Bad path' }, headers);
  if (rel === '/') rel = '/index.html';
  const file = join(WEB_DIR, normPath(rel));
  if (!file.startsWith(WEB_DIR + sep) || !existsSync(file) || !statSync(file).isFile()) return send(res, 404, { error: 'Not found' }, headers);
  res.writeHead(200, { ...headers, 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
}
