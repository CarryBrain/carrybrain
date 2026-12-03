// The HTTP surface, shared by both runtimes: /mcp (MCP over Streamable HTTP), /agent/* (file sync), /api/* (REST for
// the web UI) and /healthz. Web-standard: a Request goes in, a Response comes out.
//   Node:    server.ts turns node:http requests into Requests and also serves app/web/ from disk.
//   Workers: worker/index.ts routes each request to the user's Durable Object, which runs this same handler;
//            app/web/ is served by Workers Static Assets.

import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { AGENT_KINDS, HttpError, type AgentKind, type AgentRow, type Brain, type Scope } from './brain.js';
import { hostedAuth, LoginLimiter, memorySessionStore, selfHostAuth, type SessionStore, type UiAuth } from './auth.js';
import type { Mode } from './config.js';
import { buildMcpServer } from './mcp.js';
import { buildSnippets, HOUSE_RULE, PUBLISHED_CLI, helperRule, snippetClientFor } from './snippets.js';
import type { RestoreService } from './restore.js';
import { READ_PROMPT } from './briefclose.js';
import { DeviceFlow, cleanLabel, isDevicePath } from './device.js';
import { DRAFT_MAX_BYTES, capBrief, cleanHookClient, createDraft, deleteDraft, getDraft, hookReads, latestDraft, recordHookRead } from './importdrafts.js';

export const MAX_BODY = 1_000_000;
/** /mcp: a JSON-RPC batch of more than this many messages is refused (each message costs the brain a request). */
export const MAX_MCP_BATCH = 10;
/** /agent/brief: at most this many skill hashes in skills_have. */
const MAX_SKILLS_HAVE = 500;

/** A new agent. canMint: the carrybrain login key (device sign-in); parentId: a key that login key made (install). */
export interface AgentInput { name: string; kind: AgentKind; scope?: Scope; canMint?: boolean; parentId?: number }

/** At most this many live keys made by one login key (carrybrain install makes one per agent). */
export const MAX_KEYS_PER_LOGIN = 20;

/** What the handler needs from the tenant layer. Node: Tenancy (index.sqlite + one file per user). Workers: one DO. */
export interface TenancyLike {
  openBrain(userId: string): Brain;
  createAgent(userId: string, input: AgentInput): { agent: AgentRow; token: string };
  /**
   * Writes the revocation's security tombstone first (src/restore.ts); fails, changing nothing, if that fails. A
   * carrybrain login key's children (parent_id) are revoked with it, each with its own tombstone.
   */
  revokeAgent(userId: string, agentId: number): AgentRow | Promise<AgentRow>;
  /** Rename or scope change. A scope change writes its security tombstone first, like revokeAgent. */
  updateAgent(userId: string, agentId: number, patch: { name?: string; scope?: Scope }): AgentRow | Promise<AgentRow>;
  authenticate(token: string | undefined | null): { userId: string; brain: Brain; agent: AgentRow } | null;
}

export interface AppConfig {
  mode: Mode;
  /** Base for every MCP URL and snippet, in both modes. */
  publicUrl: string;
  adminPassword: string | undefined;
  /**
   * True when the server listens on a loopback address only (Node with HOST=127.0.0.1). Only then may the web UI run
   * without ADMIN_PASSWORD. Always false on Workers.
   */
  loopback: boolean;
}

export interface AppDeps {
  tenancy: TenancyLike;
  /** HMAC key for session cookies (self-host). */
  sessionSecret: string;
  /** The sign-in limiter. Node: one per process. Workers: the one in the user's Durable Object. */
  loginLimiter?: LoginLimiter;
  /** The session epoch (sign-out ends every session). Node: index.sqlite. Workers: the Durable Object. */
  sessions?: SessionStore;
  /** How the CLI is run, for the file-sync snippet. Unset: PUBLISHED_CLI (snippets.ts). */
  cliCommand?: string;
  /**
   * Hosted only: who is signed in. The hosted front (src/hosted/front.ts) checks the session cookie against the user
   * directory before the request gets here and passes the result on; see trustedSessionAuth(). Unset: the phase-1 stub.
   */
  uiAuth?: UiAuth;
  /** "Restore a day" (src/restore.ts). Node: NodeBackups (src/backup.ts). Workers: PitrRestore (worker/restore.ts). Unset: 501. */
  restore?: RestoreService;
  /**
   * The CLI's device sign-in (src/device.ts, spec 6.19). Self-host: the whole flow runs here (its store next to the
   * single brain, minting into it). Hosted: only the browser side (/api/device/*); the front answers /agent/device/*.
   * Unset: those routes are 404.
   */
  device?: DeviceFlow;
}

export type Scheme = 'http' | 'https';

/**
 * Per request, from the runtime: the client address for sign-in limits (already resolved through TRUST_PROXY /
 * CF-Connecting-IP), and the scheme the client used when the runtime knows it (Workers: always; Node: TRUST_PROXY).
 */
export interface RequestInfo { clientIp: string; scheme?: Scheme }

export type AppHandler = (req: Request, info: RequestInfo) => Promise<Response>;

export const mcpUrl = (cfg: { publicUrl: string }) => `${cfg.publicUrl}/mcp`;

/** Refuses settings that would expose an unprotected UI. Throws with a message for the operator. */
export function checkAppConfig(cfg: AppConfig): void {
  if (cfg.mode === 'self-host' && !cfg.adminPassword && !cfg.loopback) {
    throw new Error('Set ADMIN_PASSWORD before listening on a non-local address (HOST).');
  }
  if (cfg.mode === 'self-host' && !cfg.loopback && cfg.adminPassword!.length < 12) {
    throw new Error(`ADMIN_PASSWORD is too short for a non-local address: use at least 12 characters.`);
  }
}

// ---------------------------------------------------------------- transport security (both runtimes, every response)

export const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; font-src 'self'; connect-src 'self'; " +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
export const HSTS = 'max-age=31536000; includeSubDomains';

/** Headers for every response, static files included. HSTS only when PUBLIC_URL is https and the request wasn't plain http. */
export function securityHeaders(publicUrl: string, scheme?: Scheme): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Security-Policy': CSP, 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  };
  if (publicUrl.startsWith('https://') && scheme !== 'http') h['Strict-Transport-Security'] = HSTS;
  return h;
}

/** A copy of the response with these headers set (responses from fetch or Static Assets have immutable headers). */
export function withHeaders(res: Response, headers: Record<string, string>): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  return out;
}

/**
 * Plain http while PUBLIC_URL is https: GET/HEAD get a 301 to the same path on PUBLIC_URL, anything else a 403,
 * before any credential (cookie, password, token) is looked at. null when the request may go on.
 * The redirect always goes to PUBLIC_URL's host, never the Host header.
 */
export function requireHttps(method: string, pathAndQuery: string, publicUrl: string, scheme?: Scheme): Response | null {
  if (scheme !== 'http' || !publicUrl.startsWith('https://')) return null;
  if (method === 'GET' || method === 'HEAD') {
    return new Response(null, { status: 301, headers: { Location: publicUrl.replace(/\/+$/, '') + pathAndQuery, 'Cache-Control': 'no-store' } });
  }
  return json(403, { error: `Use ${publicUrl.replace(/\/+$/, '')}: plain http is refused.` });
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}, type = 'application/json; charset=utf-8'): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status, headers: { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers },
  });
}

/** Reads a JSON body, at most max bytes (MAX_BODY; scan drafts allow more). An empty body is {}. */
export async function readJson(req: Request, max = MAX_BODY): Promise<any> {
  return (await readJsonSized(req, max)).body;
}

/** readJson, plus the body's size in bytes. */
export async function readJsonSized(req: Request, max = MAX_BODY): Promise<{ body: any; bytes: number }> {
  if (!req.body) return { body: {}, bytes: 0 };
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > max) throw new HttpError(413, 'Body too large');
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { void reader.cancel(); throw new HttpError(413, 'Body too large'); }
    chunks.push(value);
  }
  const buf = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  const raw = new TextDecoder().decode(buf);
  if (!raw) return { body: {}, bytes: 0 };
  try { return { body: JSON.parse(raw), bytes: size }; } catch { throw new HttpError(400, 'Invalid JSON'); }
}

/** POST /agent/import-drafts may carry a scan of up to DRAFT_MAX_BYTES; every other route MAX_BODY. */
const bodyLimit = (pathname: string) => (pathname === '/agent/import-drafts' ? DRAFT_MAX_BYTES : MAX_BODY);

/** True when the Content-Type's media type (before any parameters) is exactly application/json. */
export function isJsonContentType(header: string | null | undefined): boolean {
  return (header ?? '').split(';')[0].trim().toLowerCase() === 'application/json';
}

const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];
/** "localhost", "127.0.0.1" or "[::1]", with or without a port. */
export function isLoopbackHostHeader(host: string | null | undefined): boolean {
  const h = (host ?? '').trim().toLowerCase();
  return LOOPBACK_HOSTNAMES.some((n) => h === n || (h.startsWith(`${n}:`) && /^\d+$/.test(h.slice(n.length + 1))));
}

/** Requests that only read. Every other method on /api needs the X-CarryBrain header. */
const SAFE_METHODS = ['GET', 'HEAD'];
export const API_HEADER = 'x-carrybrain';

export function bearer(req: Request, url: URL): string | null {
  const h = req.headers.get('authorization');
  if (h?.toLowerCase().startsWith('bearer ')) return h.slice(7).trim();
  return url.searchParams.get('token');
}

/** The routes this handler answers. Everything else is static files (the web UI). Hosted adds /auth/* (OAuth). */
export function isAppPath(pathname: string, mode: Mode = 'self-host'): boolean {
  return pathname === '/mcp' || pathname === '/healthz' || pathname.startsWith('/api/') || pathname.startsWith('/agent/') ||
    (mode === 'hosted' && pathname.startsWith('/auth/'));
}

export function createHandler(cfg: AppConfig, deps: AppDeps): AppHandler {
  checkAppConfig(cfg);
  const { tenancy } = deps;
  const auth: UiAuth = cfg.mode === 'hosted' ? (deps.uiAuth ?? hostedAuth()) : selfHostAuth(cfg, deps.sessionSecret, deps.sessions ?? memorySessionStore());
  const passwordless = cfg.mode === 'self-host' && !cfg.adminPassword; // loopback only (checked above)
  const publicOrigin = new URL(cfg.publicUrl).origin;
  const loginLimiter = deps.loginLimiter ?? new LoginLimiter();
  const cli = deps.cliCommand ?? PUBLISHED_CLI;

  /**
   * Browser-facing checks for every /api request (CSRF and DNS rebinding). /mcp and /agent/* use bearer tokens
   * and skip these. No CORS headers are ever sent, so a cross-origin preflight is never approved.
   */
  function guardApi(req: Request, method: string) {
    const host = req.headers.get('host');
    if (passwordless && !isLoopbackHostHeader(host)) {
      throw new HttpError(403, 'Without ADMIN_PASSWORD the web UI answers only at localhost, 127.0.0.1 or [::1].');
    }
    const origin = req.headers.get('origin');
    if (origin !== null) {
      const allowed = origin === publicOrigin || (isLoopbackHostHeader(host) && (origin === `http://${host}` || origin === `https://${host}`));
      if (!allowed) throw new HttpError(403, 'Cross-origin request refused.');
    }
    if (!SAFE_METHODS.includes(method)) {
      if (req.headers.get(API_HEADER) !== '1') throw new HttpError(403, 'Missing X-CarryBrain header.');
      if (method !== 'DELETE' && !isJsonContentType(req.headers.get('content-type'))) {
        throw new HttpError(415, 'Send JSON (Content-Type: application/json).');
      }
    }
  }

  /**
   * /mcp and /agent/*: agents send no Origin. A browser page does, so a foreign Origin is refused (MCP spec:
   * DNS-rebinding protection).
   */
  function guardAgentOrigin(req: Request) {
    const origin = req.headers.get('origin');
    if (origin !== null && origin !== publicOrigin) throw new HttpError(403, 'Cross-origin request refused.');
  }

  return async (req, info) => {
    const url = new URL(req.url);
    const headers = securityHeaders(cfg.publicUrl, info.scheme);
    const insecure = requireHttps(req.method, url.pathname + url.search, cfg.publicUrl, info.scheme);
    if (insecure) return withHeaders(insecure, headers);
    return withHeaders(await route(req, url, info), headers);
  };

  async function route(req: Request, url: URL, info: RequestInfo): Promise<Response> {
    try {
      if (Number(req.headers.get('content-length') ?? 0) > bodyLimit(url.pathname)) throw new HttpError(413, 'Body too large');
      if (url.pathname === '/mcp' || url.pathname.startsWith('/agent/')) guardAgentOrigin(req);
      // The CLI's device sign-in: no token yet (spec 6.19).
      if (isDevicePath(url.pathname)) {
        const r = deps.device ? await deps.device.handleAgent(req, url.pathname, info.clientIp, (q, max) => readJson(q, max)) : null;
        return r ?? json(404, { error: 'Not found' });
      }
      if (url.pathname === '/mcp') return await handleMcp(req, url);
      if (url.pathname === '/healthz') return json(200, { ok: true, mode: cfg.mode });
      if (url.pathname.startsWith('/api/')) return await handleApi(req, url, info);
      if (url.pathname.startsWith('/agent/')) return await handleAgentApi(req, url);
      return json(404, { error: 'Not found' });
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) }, e.headers);
      console.error(e);
      return json(500, { error: 'Internal error' });
    }
  }

  async function handleMcp(req: Request, url: URL): Promise<Response> {
    if (req.method !== 'POST') {
      // Stateless server: no standalone SSE stream and no sessions to delete.
      return json(405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }, { Allow: 'POST' }, 'application/json');
    }
    const who = tenancy.authenticate(bearer(req, url));
    if (!who) {
      return json(401, { jsonrpc: '2.0', error: { code: -32001, message: 'Missing or invalid CarryBrain token.' }, id: null },
        { 'WWW-Authenticate': 'Bearer realm="carrybrain"' }, 'application/json');
    }
    const body = await readJson(req);
    if (Array.isArray(body) && body.length > MAX_MCP_BATCH) {
      return json(400, { jsonrpc: '2.0', error: { code: -32600, message: `At most ${MAX_MCP_BATCH} messages per JSON-RPC batch.` }, id: null }, {}, 'application/json');
    }
    // The per-agent request budget (hosted), reads included: each message of a batch counts.
    const cost = Array.isArray(body) ? Math.max(1, body.length) : 1;
    if (!who.brain.allowRequest(who.agent.id, cost)) {
      const wait = who.brain.retryAfter(who.agent.id, cost);
      return json(429, { jsonrpc: '2.0', error: { code: -32000, message: `Too many requests from this agent. Try again in ${wait} seconds.` }, id: null },
        { 'Retry-After': String(wait) }, 'application/json');
    }
    const server = buildMcpServer(who.brain, who.agent);
    // Stateless, one server per request, and plain JSON responses (no SSE stream to keep open): the response is
    // complete when handleRequest returns, so both runtimes can close everything right away.
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      return await transport.handleRequest(req, { parsedBody: body });
    } finally {
      void transport.close();
      void server.close();
    }
  }

  /**
   * Small REST surface for agent tokens (used by `carrybrain sync`). Same bearer token as /mcp.
   *   GET  /agent/brief?topic=a&project=p  facts (and the project's open handoff) for AGENTS.md / CLAUDE.md, with an ETag
   *   POST /agent/pull {items:[...]}       lines typed into the synced block: saved like save with items, through the configured judge, stored as source_kind agent (via file_sync)
   *   POST /agent/skills {items:[...]}     carrybrain import-skills: SKILL.md files, through the skill checks; clean live, flagged held (via file_import)
   *   GET  /agent/brief?format=text&project=p[&via=hook&client=c]  carrybrain brief --hook: the get_brief text (spec 6.21)
   *   POST /agent/import-drafts {files:[...]}  carrybrain scan: a draft for the owner's preview, never facts (spec 6.22)
   */
  async function handleAgentApi(req: Request, url: URL): Promise<Response> {
    const who = tenancy.authenticate(bearer(req, url));
    if (!who) return json(401, { error: 'Missing or invalid CarryBrain token.' }, { 'WWW-Authenticate': 'Bearer realm="carrybrain"' }, 'application/json');
    const { brain, agent } = who;
    const path = url.pathname.slice(6); // strip "/agent"
    const method = req.method;
    if (!brain.allowRequest(agent.id)) {
      const wait = brain.retryAfter(agent.id);
      throw new HttpError(429, `Too many requests from this agent. Try again in ${wait} seconds.`, { 'Retry-After': String(wait) });
    }
    if (path === '/brief' && method === 'GET' && url.searchParams.get('format') === 'text') {
      // The session-start hook (spec 6.21): the same text and side effects as MCP get_brief (the project's handoff is
      // shown and marked picked up, the one-time first-connection request), capped under the hooks' 10,000 limit.
      const project = url.searchParams.get('project')?.trim() || undefined;
      const text = capBrief(brain.brief(agent, undefined, project).text);
      if (url.searchParams.get('via') === 'hook') recordHookRead(brain, agent, cleanHookClient(url.searchParams.get('client')));
      return new Response(text, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    if (path === '/import-drafts' && method === 'POST') {
      // carrybrain scan (spec 6.22). Stored apart from facts; the owner opens it, previews it and saves it through
      // the normal import. Read-only tokens are refused (403), and so is anything over the limits.
      if (!isJsonContentType(req.headers.get('content-type'))) throw new HttpError(415, 'Send JSON (Content-Type: application/json).');
      brain.requireWrite(agent);
      const { body, bytes } = await readJsonSized(req, DRAFT_MAX_BYTES);
      const d = createDraft(brain, agent, body, bytes);
      return json(201, { ...d, url: `${cfg.publicUrl.replace(/\/+$/, '')}/#/more/import/scan/${d.id}` });
    }
    if (path === '/brief' && method === 'GET') {
      const topics = url.searchParams.getAll('topic').flatMap((t) => t.split(',')).map((t) => t.trim()).filter(Boolean);
      const project = url.searchParams.get('project') ?? undefined;
      // skills_have: hashes of the skills the client already has (carrybrain sync --watch); those come without steps.
      const have = new Set((url.searchParams.get('skills_have') ?? '').split(',').map((h) => h.trim()).filter((h) => /^[\w-]{8,64}$/.test(h)).slice(0, MAX_SKILLS_HAVE));
      // The ETag is the brain's version (a couple of rows): an unchanged poll never reads the facts.
      brain.expireDue();
      const etag = brain.syncEtag(topics, project, have);
      if (req.headers.get('if-none-match') === etag) {
        return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'no-store' } });
      }
      const out = brain.syncFacts(topics, project, have);
      brain.logRead(agent, 'sync', { count: out.facts.length });
      return json(200, { agent: { id: agent.id, name: agent.name, scope: agent.scope }, topics, project: project ?? null, ...out }, { ETag: out.etag });
    }
    if (path === '/pull' && method === 'POST') {
      if (!isJsonContentType(req.headers.get('content-type'))) throw new HttpError(415, 'Send JSON (Content-Type: application/json).');
      const body = await readJson(req);
      if (!Array.isArray(body.items)) throw new HttpError(400, 'items must be an array.');
      const items = body.items.map((i: any) => ({
        text: String(i?.text ?? ''), topic: i?.topic === undefined ? undefined : String(i.topic),
        source_excerpt: i?.source_excerpt === undefined ? undefined : String(i.source_excerpt),
        // A line typed under "## Decisions" or "## Lessons" (spec 6.23). Same checks as an MCP save with these fields:
        // an unknown kind is a plain fact, a project that isn't a repo name is refused, the why gets the instruction checks.
        ...(i?.kind === 'decision' || i?.kind === 'lesson' ? { kind: i.kind } : {}),
        ...(i?.why === undefined ? {} : { why: String(i.why) }),
        ...(i?.project === undefined ? {} : { project: String(i.project) }),
      }));
      // File sync. Any agent token can call this, so the lines get every check a normal save gets and are stored as
      // source_kind 'agent' (event via: 'file_sync'). userTyped only skips the judge's "not a lasting fact" refusal.
      return json(200, { results: await brain.saveMany(agent, items, { userTyped: true }) });
    }
    if (path === '/skills' && method === 'POST') {
      // carrybrain import-skills: SKILL.md files sent with an agent token. The token can't prove the owner ran the
      // command (any agent with a write token can call this), so they follow an agent's skill rules: clean ones go
      // live, flagged ones and changes to the owner's or another agent's skills wait for the owner's OK. Stored as
      // source_kind 'agent' with via 'file_import', after the secret, marker and skill judge checks (see src/skills.ts). The owner's own import is POST /api/import, from a signed-in session.
      if (!isJsonContentType(req.headers.get('content-type'))) throw new HttpError(415, 'Send JSON (Content-Type: application/json).');
      const body = await readJson(req);
      if (!Array.isArray(body.items)) throw new HttpError(400, 'items must be an array.');
      const items = body.items.map((i: any) => ({ name: String(i?.name ?? ''), description: String(i?.description ?? ''), body: String(i?.body ?? '') }));
      return json(200, { results: await brain.skills.saveMany(agent, items, { via: 'file_import' }) });
    }
    if (path === '/agents' && method === 'GET') {
      // carrybrain install: which of the keys this login made are still live (so a revoked one is made again), without
      // touching those keys (a check with each key would look like that agent reading the brain).
      if (!agent.can_mint || agent.parent_id) throw new HttpError(403, "This key can't add agents.", {}, 'not_mint');
      return json(200, { agents: brain.childAgents(agent.id).map((c) => ({ id: c.id, name: c.name, kind: c.kind, scope: c.scope })) });
    }
    if (path === '/agents' && method === 'POST') {
      // carrybrain install: one key per agent, made with the login key (can_mint, from the device sign-in only), so
      // each agent shows on the Connect page and can be revoked on its own. The new key can do no more than the login
      // key (a read-only login makes read-only keys), can't make keys itself, and is revoked with the login key.
      if (!isJsonContentType(req.headers.get('content-type'))) throw new HttpError(415, 'Send JSON (Content-Type: application/json).');
      if (!agent.can_mint || agent.parent_id) {
        throw new HttpError(403, "This key can't add agents. Run carrybrain login (it opens a link to approve) to give each agent its own key.", {}, 'not_mint');
      }
      const body = await readJson(req);
      const kind = (AGENT_KINDS as readonly string[]).includes(body.kind) ? body.kind as AgentKind : 'other';
      const scope: Scope = body.scope === undefined ? agent.scope : body.scope;
      if (scope !== 'read' && scope !== 'write') throw new HttpError(400, 'scope must be read or write');
      if (scope === 'write' && agent.scope !== 'write') throw new HttpError(403, 'This login is read-only, so it can only add read-only agents.', {}, 'read_only');
      if (brain.childAgents(agent.id).length >= MAX_KEYS_PER_LOGIN) {
        throw new HttpError(403, `This login already made ${MAX_KEYS_PER_LOGIN} agent keys. Revoke some on the Connect page first.`, {}, 'limit_agents');
      }
      const name = cleanLabel(body.name, 80) || kind; // shown on the Connect page: one printable line
      const made = tenancy.createAgent(who.userId, { name, kind, scope, parentId: agent.id });
      return json(201, { token: made.token, agent: brain.publicAgent(made.agent) });
    }
    if (path === '/agents/self' && method === 'DELETE') {
      // carrybrain login on a computer that was signed in before: the old login key revokes itself and the keys it made.
      if (!agent.can_mint || agent.parent_id) throw new HttpError(403, "Only a carrybrain login key can revoke itself here.", {}, 'not_mint');
      const children = brain.childAgents(agent.id).length;
      const revoked = await tenancy.revokeAgent(who.userId, agent.id); // the tenant layer revokes its children too
      return json(200, { agent: brain.publicAgent(revoked), revoked_keys: children });
    }
    const child = path.match(/^\/agents\/(\d+)$/);
    if (child && method === 'DELETE') {
      // carrybrain uninstall: the login key revokes a key it made (and only those).
      const target = brain.getAgent(Number(child[1]));
      if (!target || target.parent_id !== agent.id) throw new HttpError(404, 'Agent not found');
      return json(200, { agent: brain.publicAgent(await tenancy.revokeAgent(who.userId, target.id)) });
    }
    throw new HttpError(404, `No route: ${method} /agent${path}`);
  }

  async function handleApi(req: Request, url: URL, info: RequestInfo): Promise<Response> {
    const path = url.pathname.slice(4); // strip "/api"
    const method = req.method;
    guardApi(req, method);

    // Session routes work without a session.
    if (path === '/session' && method === 'GET') {
      const user = auth.getSessionUser(req);
      return json(200, { authenticated: !!user, password_required: auth.passwordRequired, mode: cfg.mode });
    }
    if (path === '/login' && method === 'POST') {
      const ip = info.clientIp;
      // Read the body first. From the limit check to fail()/succeed() everything below is synchronous, so in a
      // single thread (Node, or the Durable Object) no other request can run between the check and the charge.
      const body = await readJson(req);
      const wait = loginLimiter.retryAfter(ip);
      if (wait > 0) {
        throw new HttpError(429, `Too many sign-in attempts. Try again in ${wait} seconds.`, { 'Retry-After': String(wait) });
      }
      let out: { user: string; cookie?: string };
      try {
        out = auth.login(body);
      } catch (e) {
        if (e instanceof HttpError && e.status === 401) loginLimiter.fail(ip);
        throw e;
      }
      loginLimiter.succeed(ip);
      return json(200, { authenticated: true, user: out.user }, out.cookie ? { 'Set-Cookie': out.cookie } : {});
    }
    if (path === '/logout' && method === 'POST') {
      const cookie = auth.logout(req);
      return json(200, { authenticated: false }, cookie ? { 'Set-Cookie': cookie } : {});
    }

    const userId = auth.getSessionUser(req);
    if (!userId) throw new HttpError(401, 'Sign in first.');
    const res = await handleSignedIn(req, url, path, method, userId, info);
    const renewed = auth.renewCookie(req); // sliding expiry
    if (renewed) res.headers.append('Set-Cookie', renewed);
    return res;
  }

  async function handleSignedIn(req: Request, url: URL, path: string, method: string, userId: string, info: RequestInfo): Promise<Response> {
    const brain = tenancy.openBrain(userId);
    const body = method === 'GET' || method === 'DELETE' ? {} : await readJson(req);
    const id = (m: RegExpMatchArray) => Number(m[1]);
    let m: RegExpMatchArray | null;

    // "Connect this computer as an agent?" (the CLI's device sign-in, spec 6.19). The code is bound to this brain here.
    if (path.startsWith('/device/')) {
      const r = deps.device ? await deps.device.handleApi(path, method, body, userId, info.clientIp, () => brain.checkAgentRoom()) : null;
      if (r) return r;
      throw new HttpError(404, `No route: ${method} /api${path}`);
    }

    // Brain
    if (path === '/brain' && method === 'GET') {
      const q = url.searchParams;
      return json(200, brain.listBrain({
        topic: q.get('topic') ?? undefined, q: q.get('q') ?? undefined, status: q.get('status') ?? undefined,
        agent_id: q.get('agent_id') ? Number(q.get('agent_id')) : undefined,
        limit: q.get('limit') ? Number(q.get('limit')) : undefined, offset: q.get('offset') ? Number(q.get('offset')) : undefined,
        kind: q.get('kind') ?? undefined, lean: q.get('lean') === '1',
      }));
    }
    // Round 16 (spec 7.8): the Brain page's document (the brief as agents read it, and its size) and its map.
    if (path === '/brain/document' && method === 'GET') return json(200, brain.briefDocument());
    if (path === '/brain/map' && method === 'GET') return json(200, brain.brainMap());
    if ((m = path.match(/^\/facts\/(\d+)$/))) {
      if (method === 'GET') return json(200, brain.factDetail(id(m)));
      if (method === 'PATCH') return json(200, brain.editFact(id(m), pick(body, ['text', 'topic', 'pinned', 'status', 'type', 'why', 'project'])));
    }
    if ((m = path.match(/^\/facts\/(\d+)\/restore$/)) && method === 'POST') return json(200, brain.restore(id(m)));
    if ((m = path.match(/^\/facts\/(\d+)\/split$/)) && method === 'POST') return json(200, brain.splitFact(id(m), body.parts));

    // A new agent's first-day handover (spec 7.4): one banner and one review, until the owner marks it seen.
    if (path === '/handover' && method === 'GET') return json(200, brain.handover());
    if (path === '/handover/seen' && method === 'POST') return json(200, brain.markHandoverSeen(Number(body.agent_id), body.through));

    // The current focus (spec 6.23): the owner sets or clears it; agents' changes that wait are approved or dismissed.
    if (path === '/focus') {
      if (method === 'GET') return json(200, brain.focusState());
      if (method === 'PUT') return json(200, brain.setFocusByUser(body.text));
      if (method === 'DELETE') return json(200, brain.clearFocusByUser());
    }
    if ((m = path.match(/^\/focus\/(\d+)$/)) && method === 'POST') return json(200, brain.focusAction(id(m), String(body.action ?? '')));

    // The portrait (spec 7.8): the owner writes or clears it; agents' changes that wait are approved or dismissed.
    if (path === '/portrait') {
      if (method === 'GET') return json(200, brain.portraitState());
      if (method === 'PUT') return json(200, brain.setPortraitByUser(body.text));
      if (method === 'DELETE') return json(200, brain.clearPortraitByUser());
    }
    if ((m = path.match(/^\/portrait\/(\d+)$/)) && method === 'POST') return json(200, brain.portraitAction(id(m), String(body.action ?? '')));

    // Review ("needs a look")
    if (path === '/review' && method === 'GET') return json(200, brain.reviewList());
    // Round 14: approve or dismiss several at once, one event and one Undo.
    if (path === '/review/bulk' && method === 'POST') return json(200, brain.reviewBulk(body.action, body.items));
    if ((m = path.match(/^\/review\/(\d+)$/)) && method === 'POST') {
      return json(200, brain.review(id(m), body.action, pick(body, ['text', 'topic', 'keep_both'])));
    }

    // Agents
    if (path === '/agents' && method === 'GET') {
      return json(200, {
        agents: brain.listAgents({ todaySince: url.searchParams.get('today_since') ?? undefined }), mcp_url: mcpUrl(cfg),
        // Spec 6.21: which clients read the brief through a session-start hook ("Reads every session").
        hooks: hookReads(brain), public_url: cfg.publicUrl.replace(/\/+$/, ''), read_prompt: READ_PROMPT, house_rule: HOUSE_RULE, helper_rule: helperRule('Researcher'),
      });
    }

    // The Brain page's Live card (spec 7.2): recent reads and saves, from the events log.
    if (path === '/history' && method === 'GET') {
      const q = url.searchParams;
      return json(200, brain.history({ before: Number(q.get('before')) || undefined, agent: q.get('agent') ?? undefined, q: q.get('q') ?? undefined, tzOffset: Number(q.get('tz_offset') ?? '') }));
    }
    // Topics (round 18): move every fact of one topic to another; the one look-alike merge worth suggesting.
    if (path === '/topics/move' && method === 'POST') return json(200, brain.moveTopic(body.from, body.to));
    if (path === '/topics/suggestion' && method === 'GET') return json(200, brain.topicSuggestion());
    if (path === '/topics/suggestion/dismiss' && method === 'POST') return json(200, brain.dismissTopicSuggestion(body.key));
    if (path === '/activity' && method === 'GET') return json(200, brain.activity({ limit: Number(url.searchParams.get('limit') ?? '') || undefined }));

    // Handoffs (the In progress card)
    if (path === '/handoffs' && method === 'GET') return json(200, brain.listHandoffs());
    if ((m = path.match(/^\/handoffs\/(\d+)$/)) && method === 'POST') return json(200, brain.handoffAction(id(m), String(body.action ?? '')));
    if (path === '/agents' && method === 'POST') {
      const kind = (body.kind ?? 'other') as AgentKind;
      if (!AGENT_KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${AGENT_KINDS.join(', ')}`);
      const { agent, token } = tenancy.createAgent(userId, { name: String(body.name ?? kind), kind, scope: (body.scope ?? 'write') as Scope });
      return json(201, agentCreated(brain, agent, token));
    }
    if ((m = path.match(/^\/agents\/(\d+)$/))) {
      if (method === 'PATCH') return json(200, { agent: brain.publicAgent(await tenancy.updateAgent(userId, id(m), pick(body, ['name', 'scope']))) });
      // A carrybrain login key takes the keys it made for each agent with it (in the tenant layer, on every path).
      if (method === 'DELETE') return json(200, { agent: brain.publicAgent(await tenancy.revokeAgent(userId, id(m))) });
    }

    // Skills (spec 6.14)
    if (path === '/skills' && method === 'GET') return json(200, brain.skills.uiList());
    if (path === '/skills' && method === 'POST') return json(201, brain.skills.create(pick(body, ['name', 'description', 'body'])));
    if ((m = path.match(/^\/skills\/(\d+)$/))) {
      if (method === 'GET') return json(200, brain.skills.detail(id(m)));
      if (method === 'PATCH') return json(200, brain.skills.edit(id(m), pick(body, ['name', 'description', 'body'])));
      if (method === 'POST') return json(200, brain.skills.action(id(m), String(body.action ?? '')));
    }

    // Routines (spec 6.15)
    if (path === '/routines' && method === 'GET') return json(200, brain.routines.uiList());
    if (path === '/routines/move' && method === 'POST') {
      if (!Array.isArray(body.ids)) throw new HttpError(400, 'ids must be an array of routine ids.');
      return json(200, brain.routines.move(body.ids, Number(body.agent_id)));
    }
    if ((m = path.match(/^\/routines\/(\d+)$/)) && method === 'POST') {
      if (body.action === 'move') return json(200, brain.routines.move([id(m)], Number(body.agent_id)));
      return json(200, brain.routines.action(id(m), String(body.action ?? '')));
    }

    // Import (spec 6.10): the owner moves memory in from a paste or files. Preview writes nothing; apply is one
    // event, so one Undo takes the whole import back.
    if (path === '/import/preview' && method === 'POST') return json(200, await brain.importPreview(body));
    if (path === '/import' && method === 'POST') return json(200, await brain.importApply(body));
    // Scan drafts (spec 6.22): what carrybrain scan found, opened and then removed by the owner. The list is only the
    // newest one's id and size (the Brain page's first run links to it), never what is in it.
    if (path === '/import-drafts' && method === 'GET') return json(200, latestDraft(brain));
    if ((m = path.match(/^\/import-drafts\/([^/]+)$/))) {
      if (method === 'GET') return json(200, getDraft(brain, m[1]));
      if (method === 'DELETE') return json(200, deleteDraft(brain, m[1]));
    }

    // Restore a day (spec 10, 11; src/restore.ts). Owner session only, never an agent token.
    if (path === '/restore-points' && method === 'GET') return json(200, await mustRestore().listRestorePoints(userId));
    if (path === '/restore' && method === 'POST') return json(200, await mustRestore().restoreTo(userId, body.point));
    if (path === '/restore/undo' && method === 'POST') return json(200, await mustRestore().undoRestore(userId));

    // Undo, export, settings
    if ((m = path.match(/^\/undo\/(\d+)$/)) && method === 'POST') return json(200, brain.undo(id(m)));
    if (path === '/export' && method === 'GET') {
      const format = url.searchParams.get('format') ?? 'md';
      const stamp = new Date().toISOString().slice(0, 10);
      if (format === 'json') {
        return json(200, brain.exportJson(), { 'Content-Disposition': `attachment; filename="carrybrain-${stamp}.json"` });
      }
      if (format === 'md') {
        return json(200, brain.exportMarkdown(), { 'Content-Disposition': `attachment; filename="carrybrain-${stamp}.md"` }, 'text/markdown; charset=utf-8');
      }
      throw new HttpError(400, 'format must be md or json');
    }
    if (path === '/settings' && method === 'GET') return json(200, brain.getSettings());
    if (path === '/settings' && method === 'PATCH') {
      for (const [k, v] of Object.entries(body)) brain.setSetting(k, String(v));
      return json(200, brain.getSettings());
    }
    throw new HttpError(404, `No route: ${method} /api${path}`);
  }

  function mustRestore(): RestoreService {
    if (!deps.restore) throw new HttpError(501, 'Restore is not available on this server.');
    return deps.restore;
  }

  function agentCreated(brain: Brain, agent: AgentRow, token: string) {
    const url = mcpUrl(cfg);
    return {
      agent: brain.publicAgent(agent),
      token, // shown once; only its hash is stored
      mcp_url: url,
      url_with_token: `${url}?token=${token}`,
      recommended_snippet: snippetClientFor(agent.kind),
      snippets: buildSnippets(url, token, cli),
      house_rule: HOUSE_RULE,
    };
  }
}

function pick<T extends Record<string, unknown>>(obj: T, keys: string[]): any {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (obj && obj[k] !== undefined) out[k] = obj[k];
  return out;
}
