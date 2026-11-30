// CarryBrain on Cloudflare Workers. Same core as the Node server (src/): Brain, rules, judge, MCP tools and the
// REST handlers in src/app.ts. What is Workers-specific lives here:
//   - The Worker runs for the app routes and the page (wrangler.jsonc: run_worker_first): it redirects plain http to
//     https, routes /mcp, /agent/*, /api/*, /auth/* and /healthz, and serves / from Static Assets with the security
//     headers from src/app.ts. Other static files (app/web/) skip the Worker and get the same headers from web/_headers.
//   - One BrainDO Durable Object per user (idFromName(userId)) holds that user's brain in its SQLite storage and
//     runs the shared handler. Tokens are cb_<userId>_<random>, so the Worker routes by the user id in the token
//     and the object checks the token's hash against its own agents table. No separate index store.
//   - "Restore a day" (worker/restore.ts): point-in-time recovery on the BrainDO, with the undo bookmark, the log of
//     restores and the daily counts in a second object per user, RestoreLogDO, which a restore doesn't rewind.
//   - Nightly snapshots (worker/backups.ts): each user's BrainDO dumps its raw tables to R2 (BACKUPS) from its own daily
//     alarm, brains/<user>/<YYYY-MM-DD>.json.gz (skipped while unchanged); a weekly cron only checks every brain has one. An operator-only route restores one (/api/admin/*, only while
//     the RESTORE_ADMIN_TOKEN secret is set).
//   - CARRYBRAIN_MODE=self-host: the single user "me". ADMIN_PASSWORD and SESSION_SECRET are Worker secrets. The
//     sign-in limiter lives in the "me" object and is written through to its storage. Tokens for other ids are refused.
//   - CARRYBRAIN_MODE=hosted: accounts (src/hosted/, worker/accounts.ts). The user directory is the D1 database
//     carrybrain-accounts (ACCOUNTS_DB). The front answers the account routes through AccountsDO, checks sessions and
//     signed agent tokens against D1 itself, and only then routes to the user's BrainDO (idFromName(brainId)), so no
//     request can create an object for an unknown user. The brain still checks the token's hash.

import { DurableObject } from 'cloudflare:workers';
import { createHandler, isAppPath, json, bearer, readJson, requireHttps, securityHeaders, withHeaders, type AgentInput, type AppHandler, type Scheme, type TenancyLike } from '../src/app.js';
import { Brain, type AgentKind, type AgentRow, type Scope } from '../src/brain.js';
import { LoginLimiter, trustedSessionAuth, type LimiterState, type LimiterStore, type SessionStore } from '../src/auth.js';
import { HOSTED_LIMITS } from '../src/brain.js';
import { Sessions, hostedConfigFromEnv, hostedConfigProblem, turnstileFromEnv } from '../src/hosted/accounts.js';
import { forBrain, hostedFront, turnstileCsp } from '../src/hosted/front.js';
import { ACCOUNTS_IP_HEADER, ACCOUNTS_SCHEME_HEADER, AccountsDO, accountsShard, directoryStore } from './accounts.js';
import { judgeFromEnv } from '../src/judge.js';
import { pruneDrafts } from '../src/importdrafts.js';
import { PUBLISHED_CLI } from '../src/snippets.js';
import { DeviceFlow, DEVICE_AGENT_KIND, isDevicePath, tenancyMint, type DeviceMint } from '../src/device.js';
import { asyncSql } from '../src/sql.js';
import { directoryDb } from './d1-sql.js';
import { runMigrations } from '../src/sql.js';
import { SELF_HOST_USER, TOKEN, USER_ID, newSignedToken, newToken, sha256, tokenUser } from '../src/tokens.js';
import { timingSafeEqual } from 'node:crypto';
import type { Mode } from '../src/config.js';
import { DoSqlDb } from './do-sql.js';
import { HttpError } from '../src/errors.js';
import {
  agentSecurity, checkCooldown, countBrain, resolveTombstones, revokedTokenHashes, scopeTombstone, undoUntil, utcSnapshotDay,
  type RestoreCounts, type RestoreInfo, type Tombstone, type TokenSecurity, type TombstoneKind,
} from '../src/restore.js';
import { PitrRestore, RESTARTING_WINDOW_MS, RestoreLogDO, applyPending, sessionEpoch, type LogEntry, type Pitr } from './restore.js';
import {
  BACKUP_REWRITE_DAYS, backupDay, backupKey, backupKeyForFile, backupPrefix, kickBackupAlarms, loadDumpChunked, nextBackupAt, openDump,
  preRestoreKey, selfHostDirectory, writeDumpStream, type BackupWritten, type DumpSource, type UserDirectory,
} from './backups.js';

export { RestoreLogDO, AccountsDO };

export interface Env {
  BRAIN: DurableObjectNamespace<BrainDO>;
  /** One per user: the log of restores, the undo bookmarks and the daily counts (worker/restore.ts). */
  RESTORE_LOG: DurableObjectNamespace<RestoreLogDO>;
  ASSETS: Fetcher;
  /** R2: the nightly brain snapshots, brains/<user>/<YYYY-MM-DD>.json.gz (worker/backups.ts). */
  BACKUPS: R2Bucket;
  /** var: the public address every MCP URL and snippet is built from. */
  PUBLIC_URL: string;
  /** var: self-host (default) or hosted. Hosted sign-in is a stub until phase 5. */
  CARRYBRAIN_MODE?: string;
  /** var: rules (default) or jev. */
  CARRYBRAIN_JUDGE?: string;
  CARRYBRAIN_JEV_MODEL?: string;
  /** secret: the web UI password, at least 12 characters. */
  ADMIN_PASSWORD?: string;
  /** secret: HMAC key for session cookies, at least 32 characters. */
  SESSION_SECRET?: string;
  /** secret, optional: TypeSafe key for the Jev judge. */
  TYPESAFE_API_KEY?: string;
  /**
   * secret, set only for one operator restore from R2 (npm run restore:r2 sets it and deletes it after). While it is
   * unset, or shorter than 32 characters, /api/admin/* doesn't exist (404).
   */
  RESTORE_ADMIN_TOKEN?: string;

  // ---- hosted mode (CARRYBRAIN_MODE=hosted), README "Hosted accounts"
  /** D1 carrybrain-accounts: the user directory. */
  ACCOUNTS_DB?: D1Database;
  /** Runs the account routes (worker/accounts.ts). */
  ACCOUNTS: DurableObjectNamespace<AccountsDO>;
  /** secret: HMAC key for agent tokens, at least 32 characters. */
  TOKEN_SIGNING_KEY?: string;
  /** secret: Emailit API key for verify and reset emails (used first). */
  EMAILIT_API_KEY?: string;
  /** secret: Resend API key, the alternative to Emailit. Neither set: password sign-up is off. */
  RESEND_API_KEY?: string;
  /** var: the sender, default "CarryBrain <hello@carrybrain.com>". */
  MAIL_FROM?: string;
  /** var: "dev" prints emails to the log instead (local only). */
  MAILER?: string;
  /** var: beta seats (default 500). */
  MAX_USERS?: string;
  /** var: this account takes over the self-host brain "me" when verified. */
  FOUNDER_EMAIL?: string;
  /** secrets: Google and GitHub sign-in. A provider whose pair is incomplete is off. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** var: global cap per hour on password sign-ups and on verify emails (default 60). */
  SIGNUPS_PER_HOUR?: string;
  /** var: password hashes per second per AccountsDO shard (default 8, burst twice that). */
  HASHES_PER_SECOND?: string;
  /** var + secret: Cloudflare Turnstile on sign-up. Off unless both are set. */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
}

/**
 * Who has a brain (worker/backups.ts). Self-host: only "me". Hosted: every provisioned brain in D1, and nothing else:
 * "me" only while an account holds brain_id 'me'. (Adding it for FOUNDER_EMAIL alone made a deleted founder brain come
 * back every night: the backup opens, and so re-creates, the object.)
 */
export const userDirectory = (env: Env): UserDirectory => {
  if (mode(env) !== 'hosted' || !env.ACCOUNTS_DB) return selfHostDirectory;
  return {
    async userIds() {
      return (await directoryStore(env)).brainIds();
    },
  };
};

/** Per isolate: brain id -> may agents reach it (30 s). Tests clear it. */
const brainCache = new Map<string, { ok: boolean; at: number }>();
export const clearBrainCache = () => brainCache.clear();

/** Headers the Worker sets for the object. Overwritten on every request, so a client can't supply them. */
const USER_HEADER = 'x-carrybrain-user';
const IP_HEADER = 'x-carrybrain-client-ip';
const SCHEME_HEADER = 'x-carrybrain-scheme';

/** The scheme the client used: the request URL, or Cloudflare's CF-Visitor ({"scheme":"http"}). */
function workerScheme(req: Request): Scheme {
  if (new URL(req.url).protocol === 'http:') return 'http';
  try { return JSON.parse(req.headers.get('cf-visitor') ?? '{}').scheme === 'http' ? 'http' : 'https'; } catch { return 'https'; }
}

const mode = (env: Env): Mode => (env.CARRYBRAIN_MODE === 'hosted' ? 'hosted' : 'self-host');

/** Problems with the Worker's settings, for a 503 that tells the operator what to set. */
function configProblem(env: Env): string | null {
  if (env.CARRYBRAIN_MODE && env.CARRYBRAIN_MODE !== 'self-host' && env.CARRYBRAIN_MODE !== 'hosted') return 'CARRYBRAIN_MODE must be self-host or hosted.';
  if (!env.PUBLIC_URL || !/^https?:\/\//.test(env.PUBLIC_URL)) return 'Set the PUBLIC_URL var (for example https://app.carrybrain.com).';
  if (mode(env) === 'hosted') {
    const p = hostedConfigProblem(env as unknown as Record<string, string | undefined>);
    if (p) return `${p} wrangler secret put ${p.includes('TOKEN') ? 'TOKEN_SIGNING_KEY' : 'SESSION_SECRET'}`;
    if (!env.ACCOUNTS_DB) return 'Bind the D1 database carrybrain-accounts as ACCOUNTS_DB (README "Hosted accounts").';
  }
  if (mode(env) === 'self-host') {
    if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 12) return 'Set the ADMIN_PASSWORD secret (at least 12 characters): wrangler secret put ADMIN_PASSWORD';
    if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) return 'Set the SESSION_SECRET secret (at least 32 characters): wrangler secret put SESSION_SECRET';
  }
  return null;
}

const unauthorized = (mcp: boolean) => json(401,
  mcp ? { jsonrpc: '2.0', error: { code: -32001, message: 'Missing or invalid CarryBrain token.' }, id: null } : { error: 'Missing or invalid CarryBrain token.' },
  { 'WWW-Authenticate': 'Bearer realm="carrybrain"' }, 'application/json');

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const scheme = workerScheme(req);
    const publicUrl = env.PUBLIC_URL ?? '';
    const headers = turnstileCsp(securityHeaders(publicUrl, scheme), mode(env) === 'hosted' && !!turnstileFromEnv(env as unknown as Record<string, string | undefined>));
    const insecure = requireHttps(req.method, url.pathname + url.search, publicUrl, scheme);
    if (insecure) return withHeaders(insecure, headers);
    return withHeaders(await route(req, url, env, scheme), headers);
  },

  /**
   * A weekly kick (wrangler.jsonc triggers): each brain backs itself up from its own daily alarm (BrainDO.alarm); this
   * only makes sure every brain has one (a brain that got no request since a deploy, say). One cheap RPC per brain.
   */
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const r = await kickBackupAlarms(env, userDirectory(env));
    console.log(`carrybrain: backup alarms checked for ${r.checked} brains (${r.failed.length} failed)`);
  },
} satisfies ExportedHandler<Env>;

async function route(req: Request, url: URL, env: Env, scheme: Scheme): Promise<Response> {
  // Not an app route: a static file, or a 404 (not_found_handling "none"; the UI uses hash routes).
  if (!isAppPath(url.pathname, mode(env))) return env.ASSETS.fetch(req);
  if (url.pathname === '/healthz') return json(200, { ok: true, mode: mode(env) });
  if (url.pathname.startsWith('/api/admin/')) return adminRoute(req, url, env);
  const problem = configProblem(env);
  if (problem) return json(503, { error: `CarryBrain is not configured: ${problem}` });
  if (mode(env) === 'hosted') return hostedRoute(req, url, env, scheme);

  let userId: string | null;
  if (isDevicePath(url.pathname)) {
    // The CLI's device sign-in has no token yet: self-host has one brain, and its object keeps the codes.
    userId = SELF_HOST_USER;
  } else if (url.pathname === '/mcp' || url.pathname.startsWith('/agent/')) {
    const isMcp = url.pathname === '/mcp';
    if (isMcp && req.method !== 'POST') {
      return json(405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }, { Allow: 'POST' }, 'application/json');
    }
    // Route by the user id inside the token. The object checks the token itself.
    userId = tokenUser(bearer(req, url));
    // Self-host has one user. Refusing other ids here also means a made-up token can't create new objects.
    // Hosted multi-user routing needs provisioned users and signed tokens (phase 5). Until then, refuse any token
    // outside the single self-host user, so no request can create a Durable Object for an unknown user id.
    if (!userId || userId !== SELF_HOST_USER) return unauthorized(isMcp);
  } else {
    // /api: the web UI. Self-host signs in as "me"; the object checks the session cookie.
    userId = SELF_HOST_USER;
  }

  const headers = new Headers(req.headers);
  headers.set(USER_HEADER, userId);
  // Cloudflare always sets CF-Connecting-IP to the address that connected to its edge; clients can't override it.
  headers.set(IP_HEADER, req.headers.get('cf-connecting-ip') ?? 'unknown');
  headers.set(SCHEME_HEADER, scheme);
  const stub = env.BRAIN.get(env.BRAIN.idFromName(userId));
  try {
    return await stub.fetch(new Request(req, { headers }));
  } catch (e) {
    return afterAbort(env, userId, url, req.method, e);
  }
}

/** Hosted: the account routes go to AccountsDO; everything else needs a checked session or signed token first. */
async function hostedRoute(req: Request, url: URL, env: Env, scheme: Scheme): Promise<Response> {
  if (url.pathname === '/mcp' && req.method !== 'POST') {
    return json(405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }, { Allow: 'POST' }, 'application/json');
  }
  const ip = req.headers.get('cf-connecting-ip') ?? 'unknown';
  const cfg = hostedConfigFromEnv(env as unknown as Record<string, string | undefined>, env.PUBLIC_URL, false);
  if (isDevicePath(url.pathname)) {
    // The CLI's device sign-in (src/device.ts): no token and no brain yet, so the front answers it from D1. An
    // approved code makes its agent in the approver's BrainDO, only while that account is enabled and verified.
    const store = await directoryStore(env);
    const mint: DeviceMint = async (brainId, input) => {
      const u = await store.userByBrainId(brainId);
      if (!u || u.disabled_at || !u.email_verified_at) throw new HttpError(403, "That account can't connect agents now.", {}, 'access_denied');
      const r = await env.BRAIN.get(env.BRAIN.idFromName(brainId)).mintDeviceAgent(brainId, input);
      if (!r.ok) throw new HttpError(r.status, r.error, {}, r.code);
      return { token: r.token, agent: r.agent };
    };
    const device = new DeviceFlow(store.db, { key: cfg.sessionSecret, publicUrl: cfg.publicUrl, mint });
    return (await device.handleAgent(req, url.pathname, ip, (q, max) => readJson(q, max)))!;
  }
  const sessions = new Sessions(cfg, await directoryStore(env), Date.now, brainCache);
  const d = await hostedFront(req, url, sessions);
  if (d.kind === 'refuse') return d.response;
  if (d.kind === 'pass') return json(404, { error: 'Not found' });
  if (d.kind === 'accounts') {
    const headers = new Headers(req.headers);
    headers.set(ACCOUNTS_IP_HEADER, ip);
    headers.set(ACCOUNTS_SCHEME_HEADER, scheme);
    return env.ACCOUNTS.get(env.ACCOUNTS.idFromName(accountsShard())).fetch(new Request(req, { headers }));
  }
  const stub = env.BRAIN.get(env.BRAIN.idFromName(d.brainId));
  let res: Response;
  try {
    res = await stub.fetch(forBrain(req, d, { [USER_HEADER]: d.brainId, [IP_HEADER]: ip, [SCHEME_HEADER]: scheme }));
  } catch (e) {
    return afterAbort(env, d.brainId, url, req.method, e);
  }
  if (!d.renew) return res;
  const out = new Response(res.body, res);
  out.headers.append('Set-Cookie', d.renew);
  return out;
}

/**
 * The brain object was cut off mid-request. A restore does that on purpose: it calls ctx.abort() so the object
 * restarts into the restored storage (worker/restore.ts). If the user's log shows a restore in the last minute, the
 * restore request gets 200 "restoring" (the client reloads) and anything else in flight a 503 to retry. Otherwise
 * it was a real failure.
 */
async function afterAbort(env: Env, userId: string, url: URL, method: string, e: unknown): Promise<Response> {
  let recent = false;
  try {
    const last = await env.RESTORE_LOG.get(env.RESTORE_LOG.idFromName(userId)).latest();
    recent = !!last && Date.now() - Date.parse(last.at) < RESTARTING_WINDOW_MS;
  } catch { /* the log is unreachable: treat as a failure */ }
  if (!recent) {
    console.error('carrybrain: brain object failed', e);
    return json(500, { error: 'Internal error' });
  }
  if (method === 'POST' && (url.pathname === '/api/restore' || url.pathname === '/api/restore/undo')) {
    return json(200, { status: 'restoring', reload: true });
  }
  return json(503, { error: 'The brain is restarting after a restore. Try again in a moment.' }, { 'Retry-After': '2' });
}

/**
 * The brain can't serve yet: its check-in with RestoreLogDO, or finishing a restore that check-in found, failed.
 * Agents (/mcp gets a JSON-RPC error) and the UI retry; BrainDO tries again on the next request.
 */
const RESTORE_CHECK_RETRY_S = 5;
/** The pre-restore copy's R2 write runs inside blockConcurrencyWhile (30 s limit), so it gets at most this long. */
const PRE_RESTORE_WRITE_MS = 10_000;

/** p, or a rejection after ms (the work itself is not cancelled; a late pre-restore copy is harmless). */
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s.`)), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
function restoreCheckUnavailable(pathname: string): Response {
  const message = 'The brain is finishing a restore. Try again in a moment.';
  return pathname === '/mcp'
    ? json(503, { jsonrpc: '2.0', error: { code: -32000, message }, id: null }, { 'Retry-After': String(RESTORE_CHECK_RETRY_S) }, 'application/json')
    : json(503, { error: message }, { 'Retry-After': String(RESTORE_CHECK_RETRY_S) });
}

/**
 * The operator's restore from an R2 snapshot (docs/backups.md; README "Backups and restore"). Point-in-time recovery
 * ("Restore a day" in the UI) comes first; this is the fallback when the object or its history is gone.
 *   GET  /api/admin/backups?user=me                 the files for that user, newest first, with their manifest metadata
 *   POST /api/admin/restore-r2 {user, file}         file: "YYYY-MM-DD" or a file name from the list
 * Only while the RESTORE_ADMIN_TOKEN secret is set (32+ characters), with it as the bearer token in the Authorization
 * header (never ?token=). Otherwise 404, as if the route didn't exist. Never an agent token or a web session.
 */
async function adminRoute(req: Request, url: URL, env: Env): Promise<Response> {
  const secret = env.RESTORE_ADMIN_TOKEN;
  if (!secret || secret.length < 32) return json(404, { error: 'Not found' });
  const given = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1] ?? '';
  if (!timingSafeEqual(Buffer.from(sha256(given), 'hex'), Buffer.from(sha256(secret), 'hex'))) {
    return json(401, { error: 'Wrong or missing admin token.' }, { 'WWW-Authenticate': 'Bearer realm="carrybrain-admin"' });
  }
  const known = new Set(await userDirectory(env).userIds());
  const pickUser = (u: unknown) => (typeof u === 'string' && USER_ID.test(u) && known.has(u) ? u : null);

  if (url.pathname === '/api/admin/backups' && req.method === 'GET') {
    const user = pickUser(url.searchParams.get('user') ?? SELF_HOST_USER);
    if (!user) return json(404, { error: 'No such user.' });
    const files: Array<{ file: string; key: string; size: number; uploaded: string; metadata: Record<string, string> }> = [];
    let cursor: string | undefined;
    do {
      const page = await env.BACKUPS.list({ prefix: backupPrefix(user), cursor, include: ['customMetadata'] });
      for (const o of page.objects) {
        files.push({ file: o.key.slice(backupPrefix(user).length), key: o.key, size: o.size, uploaded: o.uploaded.toISOString(), metadata: o.customMetadata ?? {} });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    files.sort((a, b) => (a.uploaded < b.uploaded ? 1 : -1));
    return json(200, { user, files });
  }

  if (url.pathname === '/api/admin/restore-r2' && req.method === 'POST') {
    let body: { user?: unknown; file?: unknown };
    try { body = await req.json(); } catch { return json(400, { error: 'Send JSON: {"user": "me", "file": "YYYY-MM-DD"}' }); }
    const user = pickUser(body.user ?? SELF_HOST_USER);
    if (!user) return json(404, { error: 'No such user.' });
    if (typeof body.file !== 'string' || !backupKeyForFile(user, body.file)) {
      return json(400, { error: 'file must be "YYYY-MM-DD" or a file name from GET /api/admin/backups.' });
    }
    const r = await env.BRAIN.get(env.BRAIN.idFromName(user)).restoreFromBackup(user, body.file);
    return json(r.ok ? 200 : r.status, r.ok ? r : { error: r.error });
  }
  return json(404, { error: 'Not found' });
}

/** What BrainDO.restoreFromBackup answers (over RPC, so errors come back as values, with their status). */
export type R2RestoreResult =
  | {
    ok: true; key: string; pre_restore_key: string; restore: RestoreInfo; counts: RestoreCounts;
    /** The post-restore steps (tombstones, sessions, event) ran. false: they run on the next request, which waits (503). */
    finished: boolean;
  }
  | { ok: false; status: number; error: string };

/** One user's brain. All of that user's requests run here, one at a time per object. */
export class BrainDO extends DurableObject<Env> {
  private readonly db: DoSqlDb;
  private handler?: AppHandler;
  private userId?: string;
  private brain?: Brain;
  private tenancy?: DoTenancy;
  /** The UTC day the counts were last sent to RestoreLogDO by this instance (undefined: not since it started). */
  private checkedInDay?: string;
  /** The check-in in flight: requests that arrive while it runs wait for the same one. */
  private checkInRun?: Promise<void>;
  /**
   * Bumped whenever what a check-in read may no longer match the database: when an R2 restore starts, and when its
   * load replaces the database (forgetState). A check-in that started under an older generation is stale: it never
   * sets checkedInDay, applies a pending entry or caches tombstones (it fails, so its waiters answer 503).
   */
  private generation = 0;
  /**
   * An R2 restore (restoreFromBackup): 'running' from its start until the load is done or has failed, 'loaded' from
   * a successful load until the post-restore check-in has worked. While set, requests get 503 + Retry-After.
   */
  private restorePhase: 'running' | 'loaded' | null = null;
  private abortPending = false;
  /** ensureAlarm() ran in this instance (the daily backup alarm is set). */
  private alarmChecked = false;
  /** Point-in-time recovery. Tests replace it: PITR does not run in local dev or vitest-pool-workers. */
  pitr: Pitr;
  /** Restarts the object (ctx.abort()), which applies a scheduled restore. Tests replace it. */
  abortHook: (reason: string) => void = (reason) => this.ctx.abort(reason);
  /** The clock for restore points. Tests replace it. */
  clock: () => Date = () => new Date();
  /** Hosted account delete ran (destroy()): the storage is gone, nothing is served. */
  private destroyed = false;
  /** This user's RestoreLogDO, for the check-in. Tests replace it (to make the check-in fail). */
  restoreLog: (userId: string) => DurableObjectStub<RestoreLogDO> = (userId) => this.env.RESTORE_LOG.get(this.env.RESTORE_LOG.idFromName(userId));

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new DoSqlDb(ctx.storage);
    this.pitr = ctx.storage;
    ctx.blockConcurrencyWhile(async () => {
      runMigrations(this.db, 'brain');
      runMigrations(this.db, 'durable_object');
    });
  }

  /** do_meta exists: false after destroy() deleted all storage in this instance (the tables are gone). */
  private hasTables(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'do_meta'`).pluck().get();
  }

  /** Binds this object to its user on first use; false if it belongs to another user. */
  private bindUser(userId: string): boolean {
    const bound = this.db.prepare(`SELECT value FROM do_meta WHERE key = 'user_id'`).pluck().get() as string | undefined;
    if (bound === undefined) this.db.prepare(`INSERT INTO do_meta (key, value) VALUES ('user_id', ?)`).run(userId);
    return bound === undefined || bound === userId;
  }

  /** The Brain and tenancy for this user (no secrets needed, so the cron and the admin restore can use it). */
  private openBrain(userId: string): Brain {
    if (!this.brain || this.userId !== userId) {
      this.handler = undefined;
      this.userId = userId;
      const { judge, note } = judgeFromEnv(this.env as unknown as Record<string, string | undefined>);
      if (note) console.log(`carrybrain: ${note}`);
      this.brain = new Brain(this.db, userId, judge);
      const hosted = mode(this.env) === 'hosted';
      // The founder's brain "me" has no beta caps.
      if (hosted && userId !== SELF_HOST_USER) this.brain.limits = HOSTED_LIMITS;
      const key = this.env.TOKEN_SIGNING_KEY ?? '';
      this.tenancy = new DoTenancy(userId, this.brain, () => this.restoreLog(userId), () => this.clock(),
        hosted ? (id) => newSignedToken(id, key) : newToken);
    }
    return this.brain;
  }

  /**
   * Forgets everything held in memory about the database (after a load from R2 replaced it): the brain, the handler
   * with its limiter and session store, and the check-in, so the next request checks in again before anything is
   * authenticated (fail closed) and that check-in applies the pending restore.
   */
  private forgetState(): void {
    this.brain = undefined;
    this.handler = undefined;
    this.tenancy = undefined;
    this.userId = undefined;
    this.checkedInDay = undefined;
    this.generation++;
    this.checkInRun = undefined; // a check-in in flight read the old database: it is stale, and nobody joins it
  }

  async fetch(req: Request): Promise<Response> {
    const userId = req.headers.get(USER_HEADER) ?? '';
    if (!USER_ID.test(userId)) return json(400, { error: 'Bad routing.' });
    if (this.destroyed) return json(410, { error: 'This brain was deleted.' });
    if (!this.bindUser(userId)) return json(500, { error: 'This object belongs to another user.' });
    const pathname = new URL(req.url).pathname;
    // An R2 restore is replacing the database: nothing is served until it has loaded and checked in.
    if (pathname !== '/healthz' && this.restorePhase === 'running') return restoreCheckUnavailable(pathname);

    if (!this.handler || this.userId !== userId) {
      const problem = configProblem(this.env);
      if (problem) return json(503, { error: `CarryBrain is not configured: ${problem}` });
      const brain = this.openBrain(userId);
      const log = () => this.env.RESTORE_LOG.get(this.env.RESTORE_LOG.idFromName(userId));
      const restore = new PitrRestore({
        pitr: () => this.pitr, log, brain: () => brain, now: () => this.clock(),
        exclusive: (fn) => this.ctx.blockConcurrencyWhile(fn),
        abortAfterResponse: () => { this.abortPending = true; },
      });
      this.handler = createHandler(
        { mode: mode(this.env), publicUrl: this.env.PUBLIC_URL.replace(/\/+$/, ''), adminPassword: this.env.ADMIN_PASSWORD, loopback: false },
        {
          tenancy: this.tenancy!, sessionSecret: this.env.SESSION_SECRET ?? '', sessions: this.sessionStore(), loginLimiter: this.loadLimiter(), cliCommand: PUBLISHED_CLI, restore,
          device: await this.deviceFlow(),
          // Hosted: the front checked the session against D1; this brain trusts its header, for this brain only.
          ...(mode(this.env) === 'hosted' ? { uiAuth: trustedSessionAuth(userId) } : {}),
        },
      );
    }
    // Fail closed: nothing is authenticated or served (agent tokens, sessions) until any restore this restart applied
    // has had its revocations, scopes and session epoch put back. /healthz never needs the brain.
    // After an R2 load (restorePhase 'loaded') this is the post-restore check-in: until it works, 503.
    if (pathname !== '/healthz' && (!(await this.checkIn(userId)) || this.restorePhase !== null)) return restoreCheckUnavailable(pathname);
    if (!this.alarmChecked) await this.ensureAlarm().catch((e) => console.error('carrybrain: could not set the backup alarm', e));
    const res = await this.handler(req, { clientIp: req.headers.get(IP_HEADER) ?? 'unknown', scheme: req.headers.get(SCHEME_HEADER) === 'http' ? 'http' : 'https' });
    if (this.abortPending) {
      // A restore was scheduled (worker/restore.ts). Restart now so it applies; the Worker front answers "restoring".
      this.abortPending = false;
      this.abortHook('carrybrain: restoring to a restore point');
    }
    return res;
  }

  /**
   * Before a request, when this instance starts and then once a UTC day: send the day's counts to RestoreLogDO (the
   * first ones that day win, so they are the brain as it was at 03:00 UTC), and finish any restore that this restart
   * applied (security tombstones, session epoch, its "restore" event), and load the tombstones into the
   * authentication cache. One RPC per start or day, not per request.
   * The first request after a start always runs it, before anything is authenticated: that is when a restore lands.
   * false: it failed. The caller answers 503, and the next request tries again.
   */
  private async checkIn(userId: string): Promise<boolean> {
    const day = utcSnapshotDay(this.clock());
    if (this.checkedInDay === day && this.restorePhase !== 'loaded') return true;
    if (!this.checkInRun) {
      // Only clears itself: forgetState may already have dropped it for a newer run.
      const run: Promise<void> = this.runCheckIn(userId, day).finally(() => { if (this.checkInRun === run) this.checkInRun = undefined; });
      this.checkInRun = run;
    }
    try {
      await this.checkInRun;
      return true;
    } catch (e) {
      console.error('carrybrain: restore log check-in failed; answering 503 until it works', e);
      return false;
    }
  }

  private async runCheckIn(userId: string, day: string): Promise<void> {
    if (!this.brain) throw new Error('The brain is not open.');
    const generation = this.generation;
    const stale = () => {
      if (generation !== this.generation) throw new Error('Stale check-in: an R2 restore changed the brain while it ran.');
    };
    const brain = this.brain;
    const tenancy = this.tenancy;
    const now = this.clock();
    const log = this.restoreLog(userId);
    // do_meta keeps the day this brain last sent its counts and a copy of the tombstone log, so a restart (every
    // cold start) neither counts the brain again nor fetches every tombstone. Pending restores are always asked for.
    // Both are in the brain's own storage, which a restore rewinds: then the day is older (the counts are sent again,
    // and the log keeps the first ones) and the copy is shorter, but the log is append-only, so it is still a prefix
    // of it and fetching what came after it gives the whole log. A log made again (deleted) has a new epoch: all of it.
    const sentDay = this.meta('checkin_day');
    let cache: { epoch: string; last: number; entries: Tombstone[] } | null = null;
    try { cache = JSON.parse(this.meta('tombstone_cache') ?? 'null'); } catch { cache = null; }
    const r = await log.checkIn(day, sentDay === day ? null : countBrain(this.db), now.toISOString(), agentSecurity(this.db),
      cache ? { epoch: cache.epoch, last: cache.last } : null);
    stale(); // what it read (the pending entries) is from before the restore: applying or caching it would fail open
    const incremental = r.epoch !== undefined && !!cache && r.epoch === cache.epoch && r.from === cache.last && r.from !== 0;
    const tombstones = incremental ? [...cache!.entries, ...r.tombstones] : r.tombstones;
    await applyPending(brain, log, r.pending, tombstones, now);
    stale();
    // The authentication cache: loaded here, so on every start (a restore restarts the object) and once a day.
    tenancy?.loadTombstones(tombstones);
    if (sentDay !== day) this.setMeta('checkin_day', day);
    if (r.epoch !== undefined && (!incremental || r.tombstones.length)) {
      this.setMeta('tombstone_cache', JSON.stringify({ epoch: r.epoch, last: r.last ?? 0, entries: tombstones }));
    }
    this.checkedInDay = day;
    if (this.restorePhase === 'loaded') this.restorePhase = null; // the post-restore check-in: the restore is done
  }

  private meta(key: string): string | undefined {
    return this.db.prepare('SELECT value FROM do_meta WHERE key = ?').pluck().get(key) as string | undefined;
  }
  private setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO do_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  /** The current PITR bookmark, or null where there is none. */
  private async bookmark(): Promise<string | null> {
    try { return await this.pitr.getCurrentBookmark(); } catch { return null; }
  }

  /**
   * RPC (hosted, worker/accounts.ts): the first verified sign-in makes the brain. Idempotent. After a destroy() in this
   * instance (the founder deleted their account, then signed up again and claimed "me"), the schema is made again and
   * the brain starts empty.
   */
  async provision(userId: string): Promise<boolean> {
    if (!USER_ID.test(userId)) throw new Error('Bad user id.');
    if (this.destroyed || !this.hasTables()) {
      runMigrations(this.db, 'brain');
      runMigrations(this.db, 'durable_object');
      this.forgetState();
      this.destroyed = false;
    }
    if (!this.bindUser(userId)) throw new Error('This object belongs to another user.');
    this.openBrain(userId);
    await this.ensureAlarm();
    return true;
  }

  /** RPC (the founder's claim of "me"): the sha256 of every live agent token, so the front accepts exactly those. */
  async liveTokenHashes(userId: string): Promise<string[]> {
    if (this.destroyed || !USER_ID.test(userId) || !this.hasTables() || !this.bindUser(userId)) return [];
    return (this.db.prepare('SELECT token_hash FROM agents WHERE revoked_at IS NULL').all() as Array<{ token_hash: string }>).map((r) => r.token_hash);
  }

  /**
   * The CLI's device sign-in (src/device.ts). Self-host: the codes live in this ("me") object's storage and agents are
   * made right here. Hosted: the codes live in D1 (the front answers the CLI); this brain only answers its owner's
   * /api/device/* (the approve page).
   */
  private async deviceFlow(): Promise<DeviceFlow | undefined> {
    const key = this.env.SESSION_SECRET ?? '';
    const publicUrl = this.env.PUBLIC_URL.replace(/\/+$/, '');
    if (!key) return undefined;
    if (mode(this.env) === 'hosted') {
      return this.env.ACCOUNTS_DB ? new DeviceFlow(await directoryDb(this.env.ACCOUNTS_DB), { key, publicUrl }) : undefined;
    }
    return new DeviceFlow(asyncSql(this.db), { key, publicUrl, mint: tenancyMint(this.tenancy!) });
  }

  /**
   * RPC (hosted, the front's device sign-in): makes the carrybrain login key for an approved code in this brain. Fails
   * closed while a restore is finishing. Errors come back as values (status, code), as for restoreFromBackup.
   */
  async mintDeviceAgent(brainId: string, input: { name: string; scope: Scope }): Promise<
    | { ok: true; token: string; agent: { id: number; name: string; scope: string } }
    | { ok: false; status: number; error: string; code?: string }> {
    if (this.destroyed || !USER_ID.test(brainId) || !this.hasTables() || !this.bindUser(brainId)) return { ok: false, status: 410, error: 'This brain is gone.', code: 'access_denied' };
    this.openBrain(brainId);
    if (!(await this.checkIn(brainId)) || this.restorePhase !== null) return { ok: false, status: 503, error: 'The brain is finishing a restore. Run carrybrain login again in a moment.', code: 'temporarily_unavailable' };
    try {
      const { agent, token } = this.tenancy!.createAgent(brainId, { name: input.name, kind: DEVICE_AGENT_KIND, scope: input.scope, canMint: true });
      return { ok: true, token, agent: { id: agent.id, name: agent.name, scope: agent.scope } };
    } catch (e) {
      if (e instanceof HttpError) return { ok: false, status: e.status, error: e.message, code: e.code };
      throw e;
    }
  }

  /**
   * RPC (hosted account delete): deletes all of this brain's storage. Point-in-time recovery history ages out within
   * 30 days, like the R2 files (spec 9: deleted within 30 days). This instance serves nothing after (410).
   * Idempotent, so a delete that failed at a later step (RestoreLogDO, R2, D1) can be retried: already destroyed in
   * this instance, or no tables left, counts as done.
   */
  async destroy(userId: string): Promise<boolean> {
    if (!USER_ID.test(userId)) throw new Error('Bad user id.');
    if (!this.destroyed && this.hasTables() && !this.bindUser(userId)) throw new Error('This object belongs to another user.');
    await this.ctx.storage.deleteAll();
    this.forgetState();
    this.destroyed = true;
    return true;
  }

  /**
   * The nightly backup (this object's own alarm, see alarm()): dumps every raw table to R2 as
   * brains/<userId>/<day>.json.gz, streamed and gzipped a page at a time (worker/backups.ts writeDumpStream), with
   * no request running meanwhile, so the file is one consistent state. A restore that this restart applied is finished
   * first (check-in), so the file never holds a half-restored brain.
   * Skipped (skipped: true) when the brain's version (migration 004) is the one the last backup had and that backup is
   * under BACKUP_REWRITE_DAYS old: an unchanged brain still gets a fresh file every week, so the 30-day lifecycle rule
   * never leaves it with none. force: write anyway.
   */
  async backup(userId: string, day: string, opts: { force?: boolean } = {}): Promise<BackupWritten> {
    if (!USER_ID.test(userId) || !this.bindUser(userId)) throw new Error('This object belongs to another user.');
    if (this.restorePhase !== null) throw new Error('The brain is being restored from R2; backup skipped.');
    const brain = this.openBrain(userId);
    if (!(await this.checkIn(userId))) throw new Error('The brain is finishing a restore; backup skipped.');
    const key = backupKey(userId, day);
    const version = String(brain.version());
    const lastAt = Date.parse(this.meta('backup_at') ?? '');
    const fresh = Number.isFinite(lastAt) && this.clock().getTime() - lastAt < BACKUP_REWRITE_DAYS * 86_400_000;
    if (!opts.force && this.meta('backup_version') === version && fresh) return { key, bytes: 0, tables: 0, rows: 0, skipped: true };
    const bookmark = await this.bookmark();
    const written = await this.ctx.blockConcurrencyWhile(() =>
      writeDumpStream(this.db, this.env.BACKUPS, key, { userId, day, createdAt: this.clock().toISOString(), bookmark }));
    this.setMeta('backup_version', version);
    this.setMeta('backup_at', this.clock().toISOString());
    return written;
  }

  /**
   * The daily alarm: this brain backs itself up (no cron fanning out to every user) and prunes its old read-only
   * events. Never throws, so the alarm is never dropped after retries: a failed backup tries again in an hour. A
   * deleted brain (no user, no tables) sets no new alarm.
   */
  async alarm(): Promise<void> {
    if (this.destroyed || !this.hasTables()) return;
    const userId = this.meta('user_id');
    if (!userId || !USER_ID.test(userId)) return;
    const now = this.clock().getTime();
    let next = nextBackupAt(userId, now);
    try {
      const w = await this.backup(userId, backupDay(now));
      console.log(`carrybrain: backup ${userId}: ${w.skipped ? 'unchanged, skipped' : `${w.rows} rows, ${w.bytes} bytes`}`);
    } catch (e) {
      console.error(`carrybrain: backup of ${userId} failed; trying again in an hour`, e);
      next = now + 3600_000;
    }
    try { this.brain?.pruneEvents(); } catch (e) { console.error('carrybrain: pruning events failed', e); }
    try { if (this.brain) pruneDrafts(this.brain); } catch (e) { console.error('carrybrain: pruning scan drafts failed', e); }
    await this.ctx.storage.setAlarm(next);
  }

  /** Sets the daily backup alarm if there is none (on the first request of each start, and on provision). */
  async ensureAlarm(): Promise<boolean> {
    if (this.destroyed || !this.hasTables()) return false;
    const userId = this.meta('user_id');
    if (!userId) return false;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(nextBackupAt(userId, this.clock().getTime()));
    this.alarmChecked = true;
    return true;
  }

  /**
   * RPC from the operator route (POST /api/admin/restore-r2). Replaces this brain with an R2 snapshot:
   *   1. checks the file (format, user, known migrations) before anything changes;
   *   2. then, in ONE exclusive section (blockConcurrencyWhile: no request runs in between, so no revoke, scope change
   *      or sign-out can land between what is recorded and what is loaded):
   *      a. the 2-minute limit;
   *      b. writes a dump of the brain as it is now to brains/<user>/pre-restore-<time>.json.gz (a second way back);
   *      c. logs the restore in RestoreLogDO, pending, with the PITR bookmark of now as its undo (the UI's "Undo
   *         restore") and the security state of now (revoked hashes, session epoch, agents);
   *      d. loads the file in one transaction;
   *   3. forgets the in-memory state and checks in: the same post-restore steps as a PITR restore (applyPending: every
   *      security tombstone, keepSessionsEnded, the "restore" event).
   * From the start until that check-in has worked, every request gets 503 + Retry-After (restorePhase).
   */
  async restoreFromBackup(userId: string, file: string): Promise<R2RestoreResult> {
    const fail = (status: number, error: string): R2RestoreResult => ({ ok: false, status, error });
    if (!USER_ID.test(userId) || !this.bindUser(userId)) return fail(409, 'This object belongs to another user.');
    const key = backupKeyForFile(userId, file);
    if (!key) return fail(400, 'Bad file name.');
    if (this.restorePhase !== null) return fail(409, 'A restore from R2 is already running or finishing. Try again in a moment.');
    this.restorePhase = 'running';
    // A check-in already in flight read the brain before the restore started: stale from now on.
    this.generation++;
    this.checkInRun = undefined;
    try {
      return await this.runRestoreFromBackup(userId, file, key, fail);
    } finally {
      // Not loaded (refused, or failed and rolled back): the brain is unchanged, so requests are served again.
      if (this.restorePhase === 'running') this.restorePhase = null;
    }
  }

  private async runRestoreFromBackup(userId: string, file: string, key: string, fail: (status: number, error: string) => R2RestoreResult): Promise<R2RestoreResult> {
    const brain = this.openBrain(userId);
    if (!(await this.checkIn(userId))) return fail(503, 'The brain is finishing an earlier restore. Try again in a moment.');
    const log = this.restoreLog(userId);

    // Reading the file needs no exclusive section: it doesn't depend on the brain. It is read a chunk at a time and
    // checked whole (manifest, tables, columns, row counts) before anything changes.
    let found: DumpSource | null;
    try { found = await openDump(this.env.BACKUPS, key, userId, this.db); } catch (e) { return fail(422, `Can't use ${key}: ${(e as Error).message}`); }
    if (!found) return fail(404, `No backup at ${key}.`);
    const dump = found;
    const day = /^\d{4}-\d{2}-\d{2}/.test(file) ? file.slice(0, 10) : null;

    type Out =
      | { ok: true; entry: LogEntry; preKey: string }
      | { ok: false; result: R2RestoreResult; failedEntry?: LogEntry; loadError?: Error };
    // Everything that reads or replaces the brain's security state, in one section. Errors are carried out as values:
    // a throw inside blockConcurrencyWhile would reset the object.
    const out = await this.ctx.blockConcurrencyWhile(async (): Promise<Out> => {
      let entry: LogEntry | undefined;
      try {
        const now = this.clock();
        const last = await log.latest();
        try { checkCooldown(last ? Date.parse(last.at) : null, now.getTime()); } catch (e) { return { ok: false, result: fail(429, (e as Error).message) }; }

        const undoBookmark = (await this.bookmark()) ?? '';
        // Bounded: blockConcurrencyWhile resets the object after 30 s.
        const pre = await withTimeout(writeDumpStream(this.db, this.env.BACKUPS, preRestoreKey(userId, now),
          { userId, day: now.toISOString().slice(0, 10), createdAt: now.toISOString(), bookmark: undoBookmark || null }), PRE_RESTORE_WRITE_MS, 'Writing the pre-restore copy to R2');

        entry = await log.record({
          kind: 'restore',
          // A nightly file names its day, so the UI's banner says "back to 20 Nov"; a pre-restore file is an "r2:" point.
          point: day ? `day:${day}` : `r2:${file}`,
          label: day ? `the backup of ${day}` : `the backup ${file}`,
          at: now.toISOString(), undo_bookmark: undoBookmark, undoes: null,
          revoked: revokedTokenHashes(brain.db), counts_before: countBrain(brain.db), session_epoch: sessionEpoch(brain.db), agents: agentSecurity(brain.db),
        });

        // The load runs a chunk at a time (worker/backups.ts loadDumpChunked), so a failure part-way is put right by
        // loading the pre-restore copy just written, the same way. Nothing is served meanwhile (this section).
        try {
          await loadDumpChunked(this.db, this.env.BACKUPS, dump);
        } catch (err) {
          let back = 'the brain is unchanged';
          try {
            const prev = await openDump(this.env.BACKUPS, pre.key, userId, this.db);
            if (!prev) throw new Error('the pre-restore copy is missing');
            await loadDumpChunked(this.db, this.env.BACKUPS, prev);
          } catch (again) {
            back = `and putting the brain back from ${pre.key} failed too (${(again as Error).message}); restore that file`;
          }
          this.forgetState();
          return { ok: false, result: fail(500, `The restore failed and was rolled back; ${back}: ${(err as Error).message}`), failedEntry: entry, loadError: err as Error };
        }
        this.forgetState(); // the database changed: nothing in memory is trusted
        this.restorePhase = 'loaded'; // still inside the section: no request sees the new brain before this is set
        return { ok: true, entry, preKey: pre.key };
      } catch (err) {
        // Before the load (the R2 write, the log): nothing changed. An entry already recorded never ran.
        return { ok: false, result: fail(503, `The restore did not start; the brain is unchanged: ${(err as Error).message}`), failedEntry: entry, loadError: err as Error };
      }
    });
    if (!out.ok) {
      if (out.failedEntry) await log.markFailed(out.failedEntry.id);
      if (out.loadError) console.error('carrybrain: restore from R2 failed; the brain is unchanged', out.loadError);
      return out.result;
    }
    const e = out.entry;
    this.openBrain(userId);
    const finished = await this.checkIn(userId);
    return {
      ok: true, key, pre_restore_key: out.preKey, finished, counts: countBrain(this.db),
      restore: { id: e.id, kind: e.kind, point: e.point, label: e.label, at: e.at, undo_until: undoUntil(e.at) },
    };
  }

  /** The session epoch, in this object's storage. Sign-out bumps it. */
  private sessionStore(): SessionStore {
    const db = this.db;
    const epoch = () => Number(db.prepare(`SELECT value FROM do_meta WHERE key = 'session_epoch'`).pluck().get() ?? 0);
    return {
      epoch,
      bump: () => { db.prepare(`INSERT INTO do_meta (key, value) VALUES ('session_epoch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(epoch() + 1)); },
    };
  }

  /** The sign-in limiter, restored from storage and written through to it on every change. */
  private loadLimiter(): LoginLimiter {
    const db = this.db;
    const store: LimiterStore = {
      saveIp(key, fails) {
        if (fails) db.prepare('INSERT INTO login_limiter_ip (key, fails) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET fails = excluded.fails').run(key, JSON.stringify(fails));
        else db.prepare('DELETE FROM login_limiter_ip WHERE key = ?').run(key);
      },
      saveGlobal(global, clean) {
        db.prepare(`INSERT INTO do_meta (key, value) VALUES ('limiter_global', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
          .run(JSON.stringify({ global, clean }));
      },
      saveKnown(ip, at) {
        if (at !== null) db.prepare('INSERT INTO login_limiter_known (ip, at) VALUES (?, ?) ON CONFLICT(ip) DO UPDATE SET at = excluded.at').run(ip, at);
        else db.prepare('DELETE FROM login_limiter_known WHERE ip = ?').run(ip);
      },
    };
    const g = db.prepare(`SELECT value FROM do_meta WHERE key = 'limiter_global'`).pluck().get() as string | undefined;
    const { global = [], clean = [] } = g ? JSON.parse(g) as { global?: number[]; clean?: number[] } : {};
    const state: LimiterState = {
      byIp: (db.prepare('SELECT key, fails FROM login_limiter_ip').all() as Array<{ key: string; fails: string }>).map((r) => [r.key, JSON.parse(r.fails) as number[]]),
      known: (db.prepare('SELECT ip, at FROM login_limiter_known').all() as Array<{ ip: string; at: number }>).map((r) => [r.ip, Number(r.at)]),
      global, clean,
    };
    return new LoginLimiter(Date.now, { store, state });
  }
}

/**
 * The tenant layer inside one object: exactly one user and one brain. Token check: the token must name this
 * user, its sha256 must belong to a live agent in this brain, and the security tombstones (cached from RestoreLogDO)
 * must not say it was revoked. Revocations and scope changes write their tombstone to RestoreLogDO before they answer.
 */
class DoTenancy implements TenancyLike {
  /** Resolved security tombstones by token hash: loaded at check-in, updated on each revoke and scope change here. */
  private security = new Map<string, TokenSecurity>();

  constructor(
    private readonly userId: string,
    private readonly brain: Brain,
    private readonly log: () => DurableObjectStub<RestoreLogDO>,
    private readonly clock: () => Date,
    private readonly tokenFactory: (userId: string) => string = newToken,
  ) {}

  /** Replaces the cache with what RestoreLogDO holds (the full log, oldest first). */
  loadTombstones(tombstones: Tombstone[]): void {
    this.security = resolveTombstones(tombstones);
  }

  /** Writes the tombstone to RestoreLogDO and waits for it. If that fails, the change fails: nothing is changed. */
  private async tombstone(hash: string, kind: TombstoneKind, at: string): Promise<void> {
    try { await this.log().addTombstone(hash, kind, at); } catch (e) {
      console.error('carrybrain: could not write the security tombstone; the change was not made', e);
      throw new HttpError(503, 'Could not record this change to agent access, so it was not made. Try again in a moment.', { 'Retry-After': '5' });
    }
    const t = this.security.get(hash) ?? { revoked: false, revoked_at: null, scope: null };
    if (kind === 'revoked') { if (!t.revoked) { t.revoked = true; t.revoked_at = at; } } else t.scope = kind === 'read_only' ? 'read' : 'write';
    this.security.set(hash, t);
  }

  openBrain(userId: string): Brain {
    if (userId !== this.userId) throw new Error('This object holds another user\'s brain.');
    return this.brain;
  }

  createAgent(userId: string, input: AgentInput): { agent: AgentRow; token: string } {
    const brain = this.openBrain(userId);
    const token = this.tokenFactory(userId);
    const agent = brain.insertAgent(input.name, input.kind, input.scope ?? 'write', sha256(token), { canMint: input.canMint, parentId: input.parentId });
    return { agent, token };
  }

  /** As Tenancy.revokeAgent: a carrybrain login key takes the keys it made with it, each with its own tombstone. */
  async revokeAgent(userId: string, agentId: number): Promise<AgentRow> {
    const brain = this.openBrain(userId);
    const before = brain.getAgent(agentId);
    if (!before) return brain.revokeAgent(agentId); // the brain's 404
    await this.tombstone(before.token_hash, 'revoked', before.revoked_at ?? this.clock().toISOString());
    const agent = brain.revokeAgent(agentId);
    for (const c of brain.childAgents(agentId)) await this.revokeAgent(userId, c.id);
    return agent;
  }

  async updateAgent(userId: string, agentId: number, patch: { name?: string; scope?: Scope }): Promise<AgentRow> {
    const brain = this.openBrain(userId);
    const before = brain.getAgent(agentId);
    if (!before) return brain.updateAgent(agentId, patch); // the brain's 404
    if (patch.scope !== undefined) {
      if (patch.scope !== 'read' && patch.scope !== 'write') throw new HttpError(400, 'scope must be read or write');
      await this.tombstone(before.token_hash, scopeTombstone(patch.scope), this.clock().toISOString());
    }
    return brain.updateAgent(agentId, patch);
  }

  authenticate(token: string | undefined | null): { userId: string; brain: Brain; agent: AgentRow } | null {
    if (!token) return null;
    const m = TOKEN.exec(token.trim());
    if (!m || m[1] !== this.userId) return null;
    const hash = sha256(token.trim());
    const agent = this.brain.agentByTokenHash(hash);
    if (!agent || agent.revoked_at) return null;
    // Defence in depth: a tombstoned token is refused even if the brain row looks fine.
    const t = this.security.get(hash);
    if (t?.revoked) return null;
    this.brain.touchAgent(agent.id);
    return { userId: this.userId, brain: this.brain, agent: t?.scope === 'read' && agent.scope !== 'read' ? { ...agent, scope: 'read' } : agent };
  }
}
