// Hosted accounts (CARRYBRAIN_MODE=hosted), shared by both runtimes: sign-up, email verification, sign-in, password
// reset, Google and GitHub sign-in, sessions, and the account routes. Web-standard: a Request in, a Response out.
//   Workers: worker/accounts.ts runs this inside AccountsDO (PBKDF2 needs more CPU than a Free-plan Worker request).
//            The Worker front resolves sessions and agent tokens with Sessions (below) straight on D1.
//   Node:    src/hosted/node.ts, on DATA_DIR/accounts.sqlite.
//
// Rules (README "Hosted accounts"):
//   - Never reveal whether an email has an account: sign-up, sign-in, resend and forgot all answer the same either way,
//     and an unknown email still costs one PBKDF2 check. What depends on the account runs after the answer (defer).
//   - A sign-up's password is "pending": it rides on its verify link and becomes the account's password only when that
//     link is used by whoever chose it (the browser that signed up, or someone who types it). Otherwise someone could
//     sign up with your email and, once you click the link, sign in with their password. A new sign-up never touches a
//     stored password, and spends the older verify links.
//   - A brain is provisioned on the first VERIFIED sign-in (the verify link, a reset link, or Google/GitHub with a
//     verified email). Until then a session works for /api/me and resend only: brain routes answer 403 email_unverified,
//     so unverified users can't create agents.
//   - Google/GitHub linking: an identity is linked to an existing account with the same (provider-verified) email. If
//     that account's email is not verified yet, Google/GitHub just proved the inbox: the account is taken over (its
//     pending sign-up password and links are dropped, its sessions end, it becomes verified), so someone who signed up
//     with your email and never verified it gets nothing, and you aren't locked out of your own address.
//   - Seats: only verified accounts take a beta seat; the cap is checked when an email gets verified. Sign-ups and
//     verify emails also have a global hourly cap (SIGNUPS_PER_HOUR), and optional Turnstile on sign-up.
//   - Every password hash first takes a slot from an in-memory token bucket (per AccountsDO shard on Workers, per
//     process on Node): past the rate, 429 before any D1 read. A device that signed in before carries a signed
//     "known device" cookie and skips the per-account backoff (it still counts per IP), so an attacker hammering your
//     email can't lock you out.
//   - The founder: the first account with FOUNDER_EMAIL to get verified takes brain_id "me", the brain that ran in
//     self-host mode, so switching the deployment to hosted keeps it (and its agent tokens: their sha256 is recorded in
//     legacy_tokens at that moment, and only those unsigned cb_me_ tokens pass the front). Brain "me" has no beta caps.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from '../errors.js';
import { json, readJson, isJsonContentType, isLoopbackHostHeader, type RequestInfo } from '../app.js';
import { backoffSeconds, limiterKey, SESSION_DAYS } from '../auth.js';
import { SELF_HOST_USER, SIGNED_TOKEN, sha256, tokenUser, verifySignedToken } from '../tokens.js';
import { HOSTED_LIMITS } from '../brain.js';
import { AccountStore, normalizeEmail, type UserRow } from './store.js';
import { DUMMY_RECORD, PASSWORD_MAX, PASSWORD_MIN, hashPassword, needsRehash, passwordProblem, verifyPassword, type PasswordRecord } from './password.js';
import { LINK_MINUTES, mails, type Mailer } from './mailer.js';
import { OAUTH_PROVIDERS, authorizeUrl, fetchProfile, pkceVerifier, randomState, type OAuthClient, type OAuthProvider } from './oauth.js';

export const DEFAULT_MAX_USERS = 500;
/** Global caps per hour: password sign-ups, and verify emails sent (SIGNUPS_PER_HOUR). */
export const DEFAULT_SIGNUPS_PER_HOUR = 60;
/** Password hashes per second per AccountsDO shard (or per Node process), with a burst of twice that (HASHES_PER_SECOND). */
export const DEFAULT_HASHES_PER_SECOND = 8;
const DEVICE_DAYS = 180;
const DAY_MS = 86_400_000;
const LINK_MS = LINK_MINUTES * 60_000;
const OAUTH_STATE_MS = 10 * 60_000;
const REAUTH_MS = 5 * 60_000;
const WINDOW_MS = 15 * 60_000;
const HOUR_MS = 3_600_000;
/** Backoff starts after this many failed sign-ins in 15 minutes: per IP (many users can share one) and per account. */
export const LOGIN_FREE_PER_IP = 10;
export const LOGIN_FREE_PER_ACCOUNT = 5;
/** Hard caps per IP per hour. */
export const SIGNUPS_PER_IP_HOUR = 10;
export const MAILS_PER_IP_HOUR = 10;
export const TOKEN_TRIES_PER_IP = 30; // per 15 minutes
/** Per user and kind: emails at least a minute apart, at most this many an hour. */
const MAILS_PER_USER_HOUR = 5;

// Cookie names: with an https PUBLIC_URL the session, signup and device cookies carry the __Host- prefix (Secure,
// Path=/, no Domain: no subdomain can set or shadow them). Plain http (local dev) can't use the prefix, so there they
// have the bare name.
const SESSION_COOKIE = 'cb_session';
const REAUTH_COOKIE = 'cb_reauth';
/**
 * Proof that this browser chose a pending sign-up password: an HMAC of that password record's salt. Holds up to
 * SIGNUP_PROOFS of them ("."-joined, newest first), so a second sign-up within the minute (no new link) doesn't
 * lose the proof for the link that is out.
 */
const SIGNUP_COOKIE = 'cb_signup';
const SIGNUP_COOKIE_DAYS = 7;
const SIGNUP_PROOFS = 4;
/** "This device signed in to this account before": exempts it from the per-account backoff. */
const DEVICE_COOKIE = 'cb_device';
const stateCookie = (p: OAuthProvider) => `cb_oauth_${p}`;

export interface HostedConfig {
  publicUrl: string;
  /** HMAC key for session, state and reauth cookies (SESSION_SECRET), 32+ characters. */
  sessionSecret: string;
  /** HMAC key for agent tokens (TOKEN_SIGNING_KEY), 32+ characters. */
  tokenSigningKey: string;
  maxUsers: number;
  /** FOUNDER_EMAIL: this account takes over the self-host brain "me" when it is verified. */
  founderEmail?: string;
  /** A provider is on only when both its client id and secret are set. */
  oauth: Partial<Record<OAuthProvider, OAuthClient>>;
  /** Password sign-up needs a way to send the verify email (EMAILIT_API_KEY or RESEND_API_KEY, or the dev mailer). */
  passwordSignup: boolean;
  /** Global hourly caps on password sign-ups and on verify emails (SIGNUPS_PER_HOUR). */
  signupsPerHour: number;
  /** Password hashes per second per shard (HASHES_PER_SECOND). */
  hashesPerSecond: number;
  /** Cloudflare Turnstile on sign-up: on only when both TURNSTILE_SITE_KEY and TURNSTILE_SECRET are set. */
  turnstile?: { siteKey: string; secret: string };
}

/** The Turnstile pair, or undefined (off). Shared by the config and the CSP (front.ts). */
export function turnstileFromEnv(env: Record<string, string | undefined>): HostedConfig['turnstile'] {
  return env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET ? { siteKey: env.TURNSTILE_SITE_KEY, secret: env.TURNSTILE_SECRET } : undefined;
}

/**
 * A token bucket in memory: `rate` per second, up to `burst` at once. take() is 0 when a slot was taken, else the
 * seconds until one is free. Guards the password hash (CPU) without touching the database.
 */
export class TokenBucket {
  private tokens: number;
  private at: number;
  constructor(readonly rate: number, readonly burst: number, private readonly now: () => number = Date.now) {
    this.tokens = burst;
    this.at = now();
  }

  take(): number {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.at) / 1000) * this.rate);
    this.at = t;
    if (this.tokens >= 1) { this.tokens -= 1; return 0; }
    return Math.max(1, Math.ceil((1 - this.tokens) / this.rate));
  }
}

/**
 * The address key for the hosted sign-up, email, link and sign-in budgets: IPv4 as is, IPv6 grouped per /48 (one
 * site's allocation, so rotating through a /64 or a /48 doesn't buy fresh budgets).
 */
export function ipBudgetKey(ip: string): string {
  const k = limiterKey(ip);
  const m = /^([0-9a-f]+):([0-9a-f]+):([0-9a-f]+):[0-9a-f]+::\/64$/.exec(k);
  return m ? `${m[1]}:${m[2]}:${m[3]}::/48` : k;
}

/** Makes and removes brains. Workers: BrainDO (+ RestoreLogDO, R2). Node: brain files. */
export interface BrainProvisioner {
  provision(brainId: string): Promise<void>;
  /** Deletes the brain's data, its restore log and its backups. Safe to call again after a partial failure. */
  destroy(brainId: string): Promise<void>;
  /** The sha256 of every live agent token in the brain (at the founder's claim of "me": its self-host tokens). */
  liveTokenHashes(brainId: string): Promise<string[]>;
}

export interface AccountsDeps {
  store: AccountStore;
  mailer: Mailer;
  brains: BrainProvisioner;
  fetch?: typeof fetch;
  now?: () => number;
  /** Runs work after the response (sending email), so its timing can't tell whether an account exists. */
  defer?: (p: Promise<unknown>) => void;
  /** The password-hash rate limit. It must outlive one request: AccountsDO and the Node server each keep one. */
  hashGate?: TokenBucket;
}

export function hostedConfigFromEnv(env: Record<string, string | undefined>, publicUrl: string, mailerReady: boolean): HostedConfig {
  const oauth: HostedConfig['oauth'] = {};
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) oauth.google = { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET };
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) oauth.github = { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET };
  const positive = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
  return {
    publicUrl: publicUrl.replace(/\/+$/, ''), sessionSecret: env.SESSION_SECRET ?? '', tokenSigningKey: env.TOKEN_SIGNING_KEY ?? '',
    maxUsers: Math.floor(positive(env.MAX_USERS, DEFAULT_MAX_USERS)),
    founderEmail: normalizeEmail(env.FOUNDER_EMAIL) ?? undefined, oauth, passwordSignup: mailerReady,
    signupsPerHour: Math.floor(positive(env.SIGNUPS_PER_HOUR, DEFAULT_SIGNUPS_PER_HOUR)),
    hashesPerSecond: positive(env.HASHES_PER_SECOND, DEFAULT_HASHES_PER_SECOND),
    turnstile: turnstileFromEnv(env),
  };
}

/** What hosted mode can't run without (a 503 that tells the operator what to set), or null. */
export function hostedConfigProblem(env: Record<string, string | undefined>): string | null {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) return 'Set the SESSION_SECRET secret (at least 32 characters).';
  if (!env.TOKEN_SIGNING_KEY || env.TOKEN_SIGNING_KEY.length < 32) return 'Set the TOKEN_SIGNING_KEY secret (at least 32 characters).';
  return null;
}

/** Account routes: answered by Accounts.handle, never by a brain. */
export function isAccountsPath(pathname: string): boolean {
  return pathname === '/api/session' || pathname === '/api/login' || pathname === '/api/logout' || pathname === '/api/me' ||
    pathname.startsWith('/api/auth/') || pathname.startsWith('/api/account/') || pathname.startsWith('/auth/');
}

// ---------------------------------------------------------------- cookies

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) { try { return decodeURIComponent(v.join('=')); } catch { return undefined; } }
  }
  return undefined;
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** HMAC over a purpose and parts, so a cookie of one kind can never pass as another. */
const mac = (secret: string, purpose: string, parts: Array<string | number>) =>
  createHmac('sha256', secret).update(`${purpose}|${parts.join('|')}`).digest('base64url');

export interface SessionInfo {
  user: UserRow;
  /** A fresh Set-Cookie when the session is due for renewal (sliding 14 days). */
  renew?: string;
}

/**
 * Session cookies and agent tokens against the directory. Cheap (an HMAC and one lookup), so the Worker front runs it
 * itself for every /api, /mcp and /agent request. Cookie: <userId>.<expiry>.<epoch>.<sig>, the self-host design with
 * the epoch stored per user (sign-out, a reset or a password change bumps it: every session of that user ends).
 */
export class Sessions {
  readonly secure: string;
  /** __Host-<name> over https, the bare name on plain http (local dev). */
  readonly cookieName: (base: string) => string;

  /**
   * cache: brain id -> "agents may reach it", and "legacy:<sha256>" -> a recorded self-host token (positive answers
   * only), kept cacheMs (the Worker keeps one per isolate, 30 s). A user disabled or deleted elsewhere is refused at the
   * front within that time; the brain itself refuses a deleted brain at once.
   */
  constructor(
    readonly cfg: Pick<HostedConfig, 'publicUrl' | 'sessionSecret' | 'tokenSigningKey'>, readonly store: AccountStore, private readonly now: () => number = Date.now,
    private readonly cache?: Map<string, { ok: boolean; at: number }>, private readonly cacheMs = 30_000,
  ) {
    const https = cfg.publicUrl.startsWith('https://');
    this.secure = https ? '; Secure' : '';
    this.cookieName = (base) => (https ? `__Host-${base}` : base);
  }

  issue(user: Pick<UserRow, 'id' | 'session_epoch'>): string {
    const exp = this.now() + SESSION_DAYS * DAY_MS;
    const sig = mac(this.cfg.sessionSecret, 'session', [user.id, exp, user.session_epoch]);
    return `${this.cookieName(SESSION_COOKIE)}=${user.id}.${exp}.${user.session_epoch}.${sig}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}${this.secure}`;
  }

  clear(): string { return `${this.cookieName(SESSION_COOKIE)}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${this.secure}`; }

  /** The signed-in, not disabled user, or null. */
  async resolve(req: Request): Promise<SessionInfo | null> {
    const raw = readCookie(req, this.cookieName(SESSION_COOKIE));
    if (!raw) return null;
    const [id, exp, epoch, sig, extra] = raw.split('.');
    if (!id || !exp || !epoch || !sig || extra !== undefined) return null;
    if (!safeEqual(sig, mac(this.cfg.sessionSecret, 'session', [id, Number(exp), Number(epoch)])) || Number(exp) < this.now()) return null;
    const user = await this.store.userById(id);
    if (!user || user.disabled_at || Number(user.session_epoch) !== Number(epoch)) return null;
    const due = Number(exp) - this.now() <= SESSION_DAYS * DAY_MS - DAY_MS;
    return { user, renew: due ? this.issue(user) : undefined };
  }

  /**
   * The brain an agent token may reach, or null: a valid signature (TOKEN_SIGNING_KEY) naming the brain of an existing,
   * verified, not disabled user. The founder's self-host tokens (cb_me_<random>, unsigned) keep working once an account
   * holds brain "me", but only the ones recorded in legacy_tokens when it was claimed: a made-up cb_me_ token is
   * refused here and never reaches the brain. The brain object then checks the token's hash itself.
   */
  async agentBrain(token: string | null | undefined): Promise<string | null> {
    if (!token) return null;
    const t = token.trim();
    let brainId = verifySignedToken(t, this.cfg.tokenSigningKey);
    if (!brainId && !SIGNED_TOKEN.test(t) && tokenUser(t) === SELF_HOST_USER && await this.legacyToken(sha256(t))) brainId = SELF_HOST_USER;
    if (!brainId) return null;
    return (await this.brainActive(brainId)) ? brainId : null;
  }

  /** A self-host token of brain "me" recorded at the founder's claim (positives cached like brainActive). */
  private async legacyToken(hash: string): Promise<boolean> {
    const key = `legacy:${hash}`;
    const hit = this.cache?.get(key);
    if (hit && this.now() - hit.at < this.cacheMs) return hit.ok;
    const ok = (await this.store.legacyTokenBrain(hash)) === SELF_HOST_USER;
    if (this.cache && ok) {
      if (this.cache.size > 10_000) this.cache.clear();
      this.cache.set(key, { ok, at: this.now() });
    }
    return ok;
  }

  /** An existing, verified, not disabled user owns this brain. */
  async brainActive(brainId: string): Promise<boolean> {
    const hit = this.cache?.get(brainId);
    if (hit && this.now() - hit.at < this.cacheMs) return hit.ok;
    const user = await this.store.userByBrainId(brainId);
    const ok = !!user && !user.disabled_at && !!user.email_verified_at;
    // Only "yes" is cached: a brain that just got its owner (the founder claiming "me") works at once.
    if (this.cache && ok) {
      if (this.cache.size > 10_000) this.cache.clear();
      this.cache.set(brainId, { ok, at: this.now() });
    }
    return ok;
  }
}

// ---------------------------------------------------------------- the account routes

const fail = (status: number, code: string, message: string, headers: Record<string, string> = {}) => new HttpError(status, message, headers, code);
const tooMany = (s: number) => fail(429, 'rate_limited', `Too many tries. Try again in ${s} seconds.`, { 'Retry-After': String(s) });
/** The server-wide limits (hashes per second, sign-ups per hour): calm words, not "too many tries". */
const busy = (s: number) => fail(429, 'busy', s >= 120
  ? `Lots of people are signing up right now. Try again in ${Math.ceil(s / 60)} minutes.`
  : `It's busy right now. Try again in ${s} seconds.`, { 'Retry-After': String(s) });

export class Accounts {
  readonly sessions: Sessions;
  private readonly store: AccountStore;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly defer: (p: Promise<unknown>) => void;
  private readonly origin: string;

  constructor(readonly cfg: HostedConfig, private readonly deps: AccountsDeps) {
    this.store = deps.store;
    this.now = deps.now ?? Date.now;
    this.fetchImpl = deps.fetch ?? ((...a) => fetch(...a));
    this.defer = deps.defer ?? ((p) => { void p; });
    this.sessions = new Sessions(cfg, deps.store, this.now);
    this.origin = new URL(cfg.publicUrl).origin;
  }

  providers() {
    return { password: this.cfg.passwordSignup, google: !!this.cfg.oauth.google, github: !!this.cfg.oauth.github };
  }

  async handle(req: Request, info: RequestInfo): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/auth/')) return await this.oauthRoute(req, url);
      this.guard(req);
      return await this.api(req, url, info);
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}), ...(e.status === 429 ? { retry_after: Number(e.headers['Retry-After']) } : {}) }, e.headers);
      console.error(e);
      return json(500, { error: 'Internal error' });
    }
  }

  /** The browser checks of every /api route (src/app.ts guardApi): Origin, X-CarryBrain, strict JSON. */
  private guard(req: Request) {
    const origin = req.headers.get('origin');
    const host = req.headers.get('host');
    if (origin !== null && origin !== this.origin && !(isLoopbackHostHeader(host) && (origin === `http://${host}` || origin === `https://${host}`))) {
      throw fail(403, 'cross_origin', 'Cross-origin request refused.');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.headers.get('x-carrybrain') !== '1') throw fail(403, 'missing_header', 'Missing X-CarryBrain header.');
      if (!isJsonContentType(req.headers.get('content-type'))) throw fail(415, 'not_json', 'Send JSON (Content-Type: application/json).');
    }
  }

  private async api(req: Request, url: URL, info: RequestInfo): Promise<Response> {
    const path = url.pathname;
    const m = req.method;
    const ip = info.clientIp;

    if (path === '/api/session' && m === 'GET') {
      const s = await this.sessions.resolve(req);
      return this.withRenew(json(200, {
        authenticated: !!s, mode: 'hosted', password_required: true, user: s ? this.publicUser(s.user) : null,
        providers: this.providers(), beta_full: await this.betaFull(),
      }), s);
    }
    if (path === '/api/auth/config' && m === 'GET') {
      return json(200, {
        mode: 'hosted', providers: this.providers(), beta_full: await this.betaFull(),
        password: { min: PASSWORD_MIN, max: PASSWORD_MAX }, link_minutes: LINK_MINUTES,
        turnstile: this.cfg.turnstile ? { site_key: this.cfg.turnstile.siteKey } : null,
      });
    }
    if (m !== 'POST' && !(m === 'GET' && path === '/api/me')) throw fail(404, 'not_found', `No route: ${m} ${path}`);
    const body = m === 'POST' ? await readJson(req) : {};

    if (path === '/api/auth/signup') return this.signup(req, body, ip);
    if (path === '/api/login') return this.login(req, body, ip);
    if (path === '/api/auth/verify') return this.verify(req, body, ip);
    if (path === '/api/auth/verify/resend') return this.resend(body, ip);
    if (path === '/api/auth/forgot') return this.forgot(body, ip);
    if (path === '/api/auth/reset') return this.reset(body, ip);
    if (path === '/api/logout') {
      const s = await this.sessions.resolve(req);
      if (s) { await this.store.bumpEpoch(s.user.id); await this.store.audit(s.user.id, 'logout'); }
      return json(200, { authenticated: false }, { 'Set-Cookie': this.sessions.clear() });
    }

    const s = await this.sessions.resolve(req);
    if (!s) throw fail(401, 'signed_out', 'Sign in first.');
    if (path === '/api/me') return this.withRenew(json(200, await this.me(s.user)), s);
    if (path === '/api/account/password') return this.changePassword(req, s.user, body, ip);
    if (path === '/api/account/delete') return this.deleteAccount(req, s.user, body, ip);
    throw fail(404, 'not_found', `No route: ${m} ${path}`);
  }

  private withRenew(res: Response, s: SessionInfo | null): Response {
    if (s?.renew) res.headers.append('Set-Cookie', s.renew);
    return res;
  }

  publicUser(u: UserRow) { return { id: u.id, email: u.email, email_verified: !!u.email_verified_at }; }

  private async me(u: UserRow) {
    const providers = await this.store.providers(u.id);
    return {
      ...this.publicUser(u), created_at: u.created_at, has_password: !!(await this.store.credential(u.id)),
      // The founder's brain "me" has no beta caps (worker/index.ts, src/hosted/node.ts).
      providers, brain_ready: !!u.brain_id && !!u.email_verified_at, limits: u.brain_id === SELF_HOST_USER ? null : HOSTED_LIMITS,
    };
  }

  // ---------------------------------------------------------------- limits

  private isFounder(email: string) { return !!this.cfg.founderEmail && email === this.cfg.founderEmail; }

  private async betaFull(): Promise<boolean> { return (await this.store.seatCount()) >= this.cfg.maxUsers; }

  /** A hard cap: at most `max` in the window. Charges one attempt. */
  private async cap(key: string, windowMs: number, max: number, err: (s: number) => HttpError = tooMany): Promise<void> {
    const t = this.now();
    const recent = await this.store.attempts(key, t - windowMs);
    if (recent.length >= max) throw err(Math.max(1, Math.ceil((recent[recent.length - max] + windowMs - t) / 1000)));
    await this.store.addAttempts([key], t);
  }

  /** One slot of the password-hash budget (in memory, no D1), or 429 busy. Call before any PBKDF2 work. */
  private hashSlot(): void {
    const wait = this.deps.hashGate?.take() ?? 0;
    if (wait > 0) throw busy(wait);
  }

  /** Sign-up's Turnstile check (only when TURNSTILE_SITE_KEY and TURNSTILE_SECRET are set). */
  private async turnstileOk(token: unknown, ip: string): Promise<boolean> {
    const ts = this.cfg.turnstile;
    if (!ts) return true;
    if (typeof token !== 'string' || !token || token.length > 4096) return false;
    try {
      const form = new URLSearchParams({ secret: ts.secret, response: token });
      if (ip && ip !== 'unknown') form.set('remoteip', ip);
      const res = await this.fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString(),
      });
      const out = await res.json() as { success?: unknown };
      return out?.success === true;
    } catch (e) {
      console.error('carrybrain: Turnstile check failed', (e as Error).message);
      return false;
    }
  }

  // ---------------------------------------------------------------- known devices

  // Bound to the account id as well as the email, so a deleted-and-recreated account doesn't inherit trust.
  // Only issued once the account is verified (never for a sign-in with a pending, unverified password).
  private deviceCookie(user: Pick<UserRow, 'id' | 'email'>): string {
    const who = sha256(`device|${user.id}|${user.email}`).slice(0, 32);
    const exp = this.now() + DEVICE_DAYS * DAY_MS;
    return `${this.sessions.cookieName(DEVICE_COOKIE)}=${who}.${exp}.${mac(this.cfg.sessionSecret, 'device', [who, exp])}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${DEVICE_DAYS * 86400}${this.sessions.secure}`;
  }

  /** This browser signed in to this email's account before (a signed cookie from that sign-in). */
  private knownDevice(req: Request, user: Pick<UserRow, 'id' | 'email' | 'email_verified_at'> | undefined): boolean {
    if (!user?.email_verified_at) return false;
    const [who, exp, sig, extra] = (readCookie(req, this.sessions.cookieName(DEVICE_COOKIE)) ?? '').split('.');
    if (!who || !exp || !sig || extra !== undefined || who !== sha256(`device|${user.id}|${user.email}`).slice(0, 32)) return false;
    return safeEqual(sig, mac(this.cfg.sessionSecret, 'device', [who, Number(exp)])) && Number(exp) > this.now();
  }

  /** A seat for an account about to be verified (only verified accounts take one). The founder always gets in. */
  private async seatFor(email: string): Promise<boolean> {
    return this.isFounder(email) || !(await this.betaFull());
  }

  /** May this user get another email of this kind now? (a minute apart, MAILS_PER_USER_HOUR an hour) */
  private async mailBudget(userId: string, purpose: 'verify' | 'reset'): Promise<boolean> {
    const t = this.now();
    if (await this.store.emailTokensSince(userId, purpose, t - 60_000)) return false;
    return (await this.store.emailTokensSince(userId, purpose, t - HOUR_MS)) < MAILS_PER_USER_HOUR;
  }

  private send(to: string, msg: { subject: string; text: string }) {
    this.defer(this.deps.mailer.send({ to, ...msg }).catch((e) => console.error('carrybrain: could not send email', e)));
  }

  /** Runs after the response: the work that differs between "has an account" and "hasn't", so timing can't tell. */
  private later(work: Promise<unknown>) {
    this.defer(work.catch((e) => console.error('carrybrain: account work after the response failed', e)));
  }

  /**
   * A new emailed link: random token, only its sha256 stored, 30 minutes. Nothing without a mailer. A verify link
   * carries the pending password (given, or the newest sign-up's) and is the only one that works: older ones are spent.
   * Verify links also count toward the global hourly cap. true: a link went out.
   */
  private async emailLink(user: UserRow, purpose: 'verify' | 'reset', pending?: PasswordRecord): Promise<boolean> {
    if (!this.cfg.passwordSignup) return false;
    if (!(await this.mailBudget(user.id, purpose))) return false;
    if (purpose === 'verify') {
      const t = this.now();
      if ((await this.store.attempts('verify-mail-all', t - HOUR_MS)).length >= this.cfg.signupsPerHour) {
        console.warn('carrybrain: the hourly cap on verify emails is reached (SIGNUPS_PER_HOUR); this one is not sent');
        return false;
      }
      await this.store.addAttempts(['verify-mail-all'], t);
    }
    const token = randomBytes(32).toString('base64url');
    if (purpose === 'verify') {
      pending ??= await this.store.latestPending(user.id);
      await this.store.spendEmailTokens(user.id, 'verify');
    }
    await this.store.addEmailToken(sha256(token), purpose, user.id, LINK_MS, purpose === 'verify' ? pending : undefined);
    const link = `${this.cfg.publicUrl}/#/${purpose}/${token}`;
    this.send(user.email, purpose === 'verify' ? mails.verify(link) : mails.reset(link));
    return true;
  }

  // ---------------------------------------------------------------- email + password

  private email(body: any): string {
    const e = normalizeEmail(body?.email);
    if (!e) throw fail(400, 'invalid_email', 'That doesn\'t look like an email address.');
    return e;
  }

  private checkPassword(pw: unknown, email?: string): string {
    const p = passwordProblem(pw, email);
    if (p) throw fail(400, p.code, p.message);
    return pw as string;
  }

  private async signup(req: Request, body: any, ip: string): Promise<Response> {
    if (!this.cfg.passwordSignup) throw fail(403, 'password_signup_off', 'Sign-up with a password is off on this server. Use Google or GitHub.');
    const email = this.email(body);
    const password = this.checkPassword(body?.password, email);
    if (!(await this.turnstileOk(body?.turnstile_token, ip))) throw fail(403, 'challenge_failed', 'The "are you human" check didn\'t pass. Try it again.');
    this.hashSlot();
    await this.cap(`signup-ip:${ipBudgetKey(ip)}`, HOUR_MS, SIGNUPS_PER_IP_HOUR);
    await this.cap('signup-all', HOUR_MS, this.cfg.signupsPerHour, busy);
    // Checked before the lookup, so the answer is the same whether or not the email has an account. (Only verified
    // accounts take a seat; verify checks again.)
    if (!this.isFounder(email) && await this.betaFull()) throw fail(403, 'beta_full', 'The beta is full right now. We\'ll open more seats soon.');
    await this.store.pruneUnverified();
    const rec = await hashPassword(password); // every path pays for one hash, so timing doesn't tell
    // Every path also gets the signup cookie (for this password), and the lookup and writes happen after the answer.
    this.later(this.signupWork(email, rec, this.signupProofs(req)));
    return json(200, { ok: true, status: 'check_email', email }, { 'Set-Cookie': this.signupCookie(req, rec) });
  }

  private async signupWork(email: string, rec: PasswordRecord, proofs: string[]): Promise<void> {
    let user = await this.store.userByEmail(email);
    if (!user) {
      try {
        user = await this.store.createUser(email, false);
        await this.store.audit(user.id, 'signup', { via: 'password' });
      } catch (e) {
        user = await this.store.userByEmail(email); // a parallel sign-up with the same email won: go on as below
        if (!user) throw e;
      }
    }
    if (!user.email_verified_at) {
      // Not verified yet: the password stays pending on the new link (older links die). No stored password changes.
      if (await this.emailLink(user, 'verify', rec)) return;
      // No new link (one went out less than a minute ago). If this browser chose the password on the link that is
      // out, its new choice replaces it there, so the link and the browser's newest password agree. Anyone else's
      // sign-up changes nothing.
      const latest = await this.store.latestPending(user.id);
      if (latest && proofs.some((p) => safeEqual(p, this.signupMac(latest)))) await this.store.replaceLatestPending(user.id, rec);
    } else if (await this.mailBudget(user.id, 'reset')) {
      await this.store.addEmailToken(sha256(randomBytes(32).toString('base64url')), 'reset', user.id, 0); // counts toward the budget only
      this.send(user.email, mails.alreadyRegistered(`${this.cfg.publicUrl}/#/signin`, `${this.cfg.publicUrl}/#/forgot`));
    }
  }

  private signupMac(rec: Pick<PasswordRecord, 'salt'>) { return mac(this.cfg.sessionSecret, 'signup', [rec.salt]); }

  /** The proofs this browser already holds (newest first). */
  private signupProofs(req: Request): string[] {
    return (readCookie(req, this.sessions.cookieName(SIGNUP_COOKIE)) ?? '').split('.').filter((p) => /^[\w-]{43}$/.test(p)).slice(0, SIGNUP_PROOFS);
  }

  /** The signup cookie with this password's proof added in front of the ones the browser has. */
  private signupCookie(req: Request, rec: Pick<PasswordRecord, 'salt'>): string {
    const mine = this.signupMac(rec);
    const value = [mine, ...this.signupProofs(req).filter((p) => p !== mine)].slice(0, SIGNUP_PROOFS).join('.');
    return `${this.sessions.cookieName(SIGNUP_COOKIE)}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SIGNUP_COOKIE_DAYS * 86400}${this.sessions.secure}`;
  }

  private signupCookieOk(req: Request, rec: Pick<PasswordRecord, 'salt'>): boolean {
    const want = this.signupMac(rec);
    return this.signupProofs(req).some((p) => safeEqual(p, want));
  }

  private async login(req: Request, body: any, ip: string): Promise<Response> {
    const email = this.email(body);
    const password = typeof body?.password === 'string' ? body.password.slice(0, PASSWORD_MAX * 4) : '';
    this.hashSlot();
    const ipKey = `login-ip:${ipBudgetKey(ip)}`;
    const acctKey = `login-acct:${sha256(email)}`; // by email, not user id: unknown emails are limited the same way
    // A device that signed in to this account before skips the per-account backoff (it still counts per IP), so
    // failures from elsewhere can't lock its owner out.
    const known = this.knownDevice(req, await this.store.userByEmail(email));
    const t = this.now();
    const wait = Math.max(
      backoffSeconds(await this.store.attempts(ipKey, t - WINDOW_MS), t, LOGIN_FREE_PER_IP),
      known ? 0 : backoffSeconds(await this.store.attempts(acctKey, t - WINDOW_MS), t, LOGIN_FREE_PER_ACCOUNT),
    );
    if (wait > 0) throw tooMany(wait);
    // Charged before the check (and cleared for the account on success), so parallel guesses can't slip past it.
    await this.store.addAttempts(known ? [ipKey] : [ipKey, acctKey], t);
    await this.store.pruneAttempts();
    const user = await this.store.userByEmail(email);
    let rec = user ? await this.store.credential(user.id) : undefined;
    // Not verified yet: the newest sign-up's pending password signs in (to /api/me and resend only, see front.ts).
    const pending = !rec && !!user && !user.email_verified_at ? await this.store.latestPending(user.id) : undefined;
    rec ??= pending;
    const ok = (await verifyPassword(password, rec ?? DUMMY_RECORD)) && !!rec;
    if (!ok || !user) {
      if (user) this.later(this.store.audit(user.id, 'login_failed')); // after the answer: a write only for real accounts
      throw fail(401, 'wrong_credentials', 'Wrong email or password.');
    }
    if (user.disabled_at) throw fail(403, 'account_disabled', 'This account is turned off. Write to hello@carrybrain.com.');
    await this.store.clearAttempts([acctKey]);
    if (!pending && needsRehash(rec!)) await this.store.setCredential(user.id, await hashPassword(password));
    await this.store.audit(user.id, 'login', { via: 'password' });
    if (user.email_verified_at) await this.provision(user);
    const fresh = (await this.store.userById(user.id))!;
    const res = json(200, { authenticated: true, user: this.publicUser(fresh) }, { 'Set-Cookie': this.sessions.issue(fresh) });
    if (user.email_verified_at) res.headers.append('Set-Cookie', this.deviceCookie(user));
    // This browser now proves it knows the pending password, so a verify link opened here works.
    if (pending) res.headers.append('Set-Cookie', this.signupCookie(req, pending));
    return res;
  }

  private token(body: any): string {
    const t = body?.token;
    if (typeof t !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(t)) throw fail(400, 'link_invalid', 'This link isn\'t valid. Ask for a new one.');
    return t;
  }

  private linkProblem(problem: 'link_invalid' | 'link_expired' | 'link_used'): HttpError {
    const msg = { link_invalid: 'This link isn\'t valid. Ask for a new one.', link_expired: 'This link has expired. Ask for a new one.', link_used: 'This link was already used. Ask for a new one, or sign in.' }[problem];
    return fail(400, problem, msg);
  }

  private async verify(req: Request, body: any, ip: string): Promise<Response> {
    const token = this.token(body);
    if (typeof body?.password === 'string' && body.password) this.hashSlot();
    await this.cap(`token-ip:${ipBudgetKey(ip)}`, WINDOW_MS, TOKEN_TRIES_PER_IP);
    // The link's pending password becomes the account's only for whoever chose it: the browser that signed up (or
    // signed in with it), or someone who types it. Checked before the link is spent.
    const peek = await this.store.emailToken(sha256(token), 'verify');
    const owner = peek?.usable ? await this.store.userById(peek.userId) : undefined;
    const pending = owner && !owner.email_verified_at ? peek?.pending : undefined;
    if (pending && !this.signupCookieOk(req, pending)) {
      const typed = typeof body?.password === 'string' ? body.password.slice(0, PASSWORD_MAX * 4) : '';
      if (!typed || !(await verifyPassword(typed, pending))) {
        throw fail(403, 'password_required', 'Sign in with the password you chose on this device, then open the link again.');
      }
    }
    // Verifying takes a beta seat: checked before the link is spent, so it still works once a seat opens.
    if (owner && !owner.email_verified_at && !(await this.seatFor(owner.email))) throw fail(403, 'beta_full', 'The beta is full right now. We\'ll open more seats soon. Your link stays good until it expires.');
    const used = await this.store.useEmailToken(sha256(token), 'verify');
    if ('problem' in used) throw this.linkProblem(used.problem);
    const user = await this.store.userById(used.userId);
    if (!user) throw this.linkProblem('link_invalid');
    if (user.disabled_at) throw fail(403, 'account_disabled', 'This account is turned off. Write to hello@carrybrain.com.');
    const first = !user.email_verified_at;
    if (first && pending) await this.store.setCredential(user.id, pending);
    await this.store.markVerified(user.id);
    await this.store.spendEmailTokens(user.id, 'verify'); // no other sign-up's link (or password) can follow
    // Sessions from before verification end: they were open to anyone who knew the password.
    if (first) await this.store.bumpEpoch(user.id);
    await this.store.audit(user.id, 'email_verified');
    await this.provision((await this.store.userById(user.id))!);
    const fresh = (await this.store.userById(user.id))!;
    const res = json(200, { authenticated: true, user: this.publicUser(fresh) }, { 'Set-Cookie': this.sessions.issue(fresh) });
    res.headers.append('Set-Cookie', this.deviceCookie(fresh));
    return res;
  }

  private async resend(body: any, ip: string): Promise<Response> {
    const email = this.email(body);
    await this.cap(`mail-ip:${ipBudgetKey(ip)}`, HOUR_MS, MAILS_PER_IP_HOUR);
    this.later((async () => {
      const user = await this.store.userByEmail(email);
      if (user && !user.email_verified_at && !user.disabled_at) await this.emailLink(user, 'verify');
    })());
    return json(200, { ok: true });
  }

  private async forgot(body: any, ip: string): Promise<Response> {
    const email = this.email(body);
    await this.cap(`mail-ip:${ipBudgetKey(ip)}`, HOUR_MS, MAILS_PER_IP_HOUR);
    this.later((async () => {
      const user = await this.store.userByEmail(email);
      if (user && !user.disabled_at) await this.emailLink(user, 'reset');
    })());
    return json(200, { ok: true });
  }

  private async reset(body: any, ip: string): Promise<Response> {
    const token = this.token(body);
    this.checkPassword(body?.password);
    this.hashSlot();
    await this.cap(`token-ip:${ipBudgetKey(ip)}`, WINDOW_MS, TOKEN_TRIES_PER_IP);
    const peek = await this.store.emailToken(sha256(token), 'reset');
    const owner = peek ? await this.store.userById(peek.userId) : undefined;
    if (owner) this.checkPassword(body.password, owner.email); // before the link is spent
    // A reset proves the inbox, so it verifies an unverified account: that takes a seat (checked before the link is spent).
    if (owner && !owner.email_verified_at && !(await this.seatFor(owner.email))) throw fail(403, 'beta_full', 'The beta is full right now. We\'ll open more seats soon.');
    const used = await this.store.useEmailToken(sha256(token), 'reset');
    if ('problem' in used) throw this.linkProblem(used.problem);
    const user = await this.store.userById(used.userId);
    if (!user) throw this.linkProblem('link_invalid');
    if (user.disabled_at) throw fail(403, 'account_disabled', 'This account is turned off. Write to hello@carrybrain.com.');
    await this.store.setCredential(user.id, await hashPassword(body.password));
    await this.store.markVerified(user.id); // the link proves the inbox
    await this.store.spendEmailTokens(user.id, 'reset');
    await this.store.spendEmailTokens(user.id, 'verify'); // and any sign-up's pending password with them
    await this.store.bumpEpoch(user.id); // every session ends
    await this.store.clearAttempts([`login-acct:${sha256(user.email)}`]);
    await this.store.audit(user.id, 'password_reset');
    await this.provision((await this.store.userById(user.id))!);
    const fresh = (await this.store.userById(user.id))!;
    const res = json(200, { authenticated: true, user: this.publicUser(fresh) }, { 'Set-Cookie': this.sessions.issue(fresh) });
    res.headers.append('Set-Cookie', this.deviceCookie(fresh));
    return res;
  }

  // ---------------------------------------------------------------- the brain

  /**
   * The user's brain exists (idempotent). First time: picks the brain id. The founder's verified account takes "me"
   * (the self-host brain) if no account holds it yet; everyone else gets their user id.
   */
  private async provision(user: UserRow): Promise<string> {
    let brainId = user.brain_id;
    let claimed = false;
    if (!brainId) {
      const wantsMe = this.isFounder(user.email) && !(await this.store.userByBrainId(SELF_HOST_USER));
      if (wantsMe && await this.store.setBrainId(user.id, SELF_HOST_USER)) {
        brainId = SELF_HOST_USER;
        claimed = true;
        await this.store.audit(user.id, 'founder_brain_claimed', { brain_id: SELF_HOST_USER });
      } else if (await this.store.setBrainId(user.id, user.id)) {
        brainId = user.id;
      } else {
        // Two first sign-ins at once: the other request set it first. Use what it set.
        brainId = (await this.store.userById(user.id))?.brain_id ?? null;
        if (!brainId) throw new Error('Could not set the brain id.');
      }
    }
    await this.deps.brains.provision(brainId);
    if (claimed) {
      // The self-host era's agent tokens (unsigned cb_me_): only these pass the front from now on (Sessions.agentBrain).
      try {
        await this.store.addLegacyTokens(SELF_HOST_USER, await this.deps.brains.liveTokenHashes(SELF_HOST_USER));
      } catch (e) {
        console.error('carrybrain: could not record the self-host agent tokens of brain "me"; they will be refused', e);
      }
    }
    return brainId;
  }

  // ---------------------------------------------------------------- account

  /** Proof for a sensitive change: the password, or (no password) a Google/GitHub sign-in in the last 5 minutes. */
  private async confirmIdentity(req: Request, user: UserRow, password: unknown, ip: string): Promise<boolean> {
    const rec = await this.store.credential(user.id);
    if (!rec) {
      if (!this.reauthValid(req, user.id)) throw fail(403, 'reauth_required', 'Sign in again with Google or GitHub first.');
      return false;
    }
    this.hashSlot();
    const key = `login-acct:${sha256(user.email)}`;
    const ipKey = `login-ip:${ipBudgetKey(ip)}`;
    const known = this.knownDevice(req, user); // as in login: failures from elsewhere can't lock this device out
    const t = this.now();
    const wait = Math.max(
      backoffSeconds(await this.store.attempts(ipKey, t - WINDOW_MS), t, LOGIN_FREE_PER_IP),
      known ? 0 : backoffSeconds(await this.store.attempts(key, t - WINDOW_MS), t, LOGIN_FREE_PER_ACCOUNT),
    );
    if (wait > 0) throw tooMany(wait);
    await this.store.addAttempts(known ? [ipKey] : [ipKey, key], t);
    if (typeof password !== 'string' || !(await verifyPassword(password, rec))) throw fail(401, 'wrong_password', 'That password isn\'t right.');
    await this.store.clearAttempts([key]);
    return true;
  }

  private reauthValid(req: Request, userId: string): boolean {
    const raw = readCookie(req, REAUTH_COOKIE);
    const [id, exp, sig] = (raw ?? '').split('.');
    if (!id || !exp || !sig || id !== userId) return false;
    return safeEqual(sig, mac(this.cfg.sessionSecret, 'reauth', [id, Number(exp)])) && Number(exp) > this.now();
  }

  private async changePassword(req: Request, user: UserRow, body: any, ip: string): Promise<Response> {
    const next = this.checkPassword(body?.new_password, user.email);
    await this.confirmIdentity(req, user, body?.current_password, ip);
    await this.store.setCredential(user.id, await hashPassword(next));
    await this.store.bumpEpoch(user.id); // other sessions end; this browser gets a new cookie
    await this.store.audit(user.id, 'password_changed');
    const fresh = (await this.store.userById(user.id))!;
    return json(200, { ok: true }, { 'Set-Cookie': this.sessions.issue(fresh) });
  }

  private async deleteAccount(req: Request, user: UserRow, body: any, ip: string): Promise<Response> {
    await this.confirmIdentity(req, user, body?.password, ip);
    // The brain first: if that fails, the account stays and the user can try again.
    if (user.brain_id) await this.deps.brains.destroy(user.brain_id);
    await this.store.deleteUser(user.id);
    const res = json(200, { deleted: true });
    res.headers.append('Set-Cookie', this.sessions.clear());
    res.headers.append('Set-Cookie', `${REAUTH_COOKIE}=; HttpOnly; SameSite=Strict; Path=/api/account; Max-Age=0${this.sessions.secure}`);
    res.headers.append('Set-Cookie', `${this.sessions.cookieName(DEVICE_COOKIE)}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${this.sessions.secure}`);
    return res;
  }

  // ---------------------------------------------------------------- Google and GitHub

  private redirect(hashPath: string, cookies: string[] = []): Response {
    const res = new Response(null, { status: 302, headers: { Location: `${this.cfg.publicUrl}/${hashPath}`, 'Cache-Control': 'no-store' } });
    for (const c of cookies) res.headers.append('Set-Cookie', c);
    return res;
  }

  private async oauthRoute(req: Request, url: URL): Promise<Response> {
    const m = /^\/auth\/(google|github)(\/callback)?$/.exec(url.pathname);
    if (!m || req.method !== 'GET') return json(404, { error: 'Not found' });
    const p = m[1] as OAuthProvider;
    const client = this.cfg.oauth[p];
    if (!client) return this.redirect('#/signin?error=provider_off');
    const redirectUri = `${this.cfg.publicUrl}/auth/${p}/callback`;
    const cookiePath = `Path=/auth/${p}`;
    const clearState = `${stateCookie(p)}=; HttpOnly; SameSite=Lax; ${cookiePath}; Max-Age=0${this.sessions.secure}`;

    if (!m[2]) {
      const intent = url.searchParams.get('intent') === 'reauth' ? 'reauth' : 'signin';
      // Reauth: who asked goes into the signed state. The callback can't use the session cookie: it is SameSite=Strict,
      // and the provider's redirect back is a cross-site navigation, so browsers don't send it there.
      let uid = '-';
      if (intent === 'reauth') {
        const s = await this.sessions.resolve(req);
        if (!s) return this.redirect('#/signin?error=signed_out');
        uid = s.user.id;
      }
      const state = randomState();
      const verifier = p === 'google' ? pkceVerifier() : '-';
      const exp = this.now() + OAUTH_STATE_MS;
      const sig = mac(this.cfg.sessionSecret, `oauth-${p}`, [state, verifier, intent, uid, exp]);
      const cookie = `${stateCookie(p)}=${state}.${verifier}.${intent}.${uid}.${exp}.${sig}; HttpOnly; SameSite=Lax; ${cookiePath}; Max-Age=${OAUTH_STATE_MS / 1000}${this.sessions.secure}`;
      const res = new Response(null, { status: 302, headers: { Location: authorizeUrl(p, client, redirectUri, state, p === 'google' ? verifier : undefined), 'Cache-Control': 'no-store' } });
      res.headers.append('Set-Cookie', cookie);
      return res;
    }

    // The callback. The state cookie is cleared whatever happens.
    const [state, verifier, intent, uid, exp, sig, extra] = (readCookie(req, stateCookie(p)) ?? '').split('.');
    const given = url.searchParams.get('state') ?? '';
    const stateOk = !!state && !!verifier && !!intent && !!uid && !!exp && !!sig && extra === undefined &&
      safeEqual(sig, mac(this.cfg.sessionSecret, `oauth-${p}`, [state, verifier, intent, uid, Number(exp)])) && Number(exp) > this.now() && safeEqual(given, state);
    const out = (hash: string, cookies: string[] = []) => this.redirect(hash, [clearState, ...cookies]);
    if (!stateOk) return out('#/signin?error=oauth_state');
    if (url.searchParams.get('error')) return out('#/signin?error=oauth_denied');
    const code = url.searchParams.get('code');
    if (!code) return out('#/signin?error=oauth_failed');

    let profile;
    try {
      profile = await fetchProfile(p, client, code, redirectUri, p === 'google' ? verifier : undefined, this.fetchImpl);
    } catch (e) {
      console.error(`carrybrain: ${p} sign-in failed`, (e as Error).message);
      return out('#/signin?error=oauth_failed');
    }
    if (!profile.email) return out('#/signin?error=provider_email_unverified');

    if (intent === 'reauth') {
      // The identity must belong to the user who started the reauth (in the signed state, from their session).
      const owner = await this.store.identityUser(p, profile.providerUserId);
      if (!owner || owner.id !== uid || owner.disabled_at) return out('#/account?error=reauth_mismatch');
      const rexp = this.now() + REAUTH_MS;
      const reauth = `${REAUTH_COOKIE}=${owner.id}.${rexp}.${mac(this.cfg.sessionSecret, 'reauth', [owner.id, rexp])}; HttpOnly; SameSite=Strict; Path=/api/account; Max-Age=${REAUTH_MS / 1000}${this.sessions.secure}`;
      return out('#/account?reauth=ok', [reauth]);
    }

    const r = await this.oauthUser(p, profile.providerUserId, profile.email);
    if ('error' in r) return out(`#/signin?error=${r.error}`);
    if (r.user.disabled_at) return out('#/signin?error=account_disabled');
    await this.provision(r.user);
    await this.store.audit(r.user.id, 'login', { via: p });
    const fresh = (await this.store.userById(r.user.id))!;
    return out('#/', [this.sessions.issue(fresh), this.deviceCookie(fresh)]);
  }

  /** The account for a Google/GitHub sign-in: the linked one, a verified one with the same email (linked now), or a new one. */
  private async oauthUser(p: OAuthProvider, providerUserId: string, email: string): Promise<{ user: UserRow } | { error: string }> {
    const linked = await this.store.identityUser(p, providerUserId);
    if (linked) return { user: linked };
    const existing = await this.store.userByEmail(email);
    if (existing) {
      if (!existing.email_verified_at) {
        // The provider just proved the inbox of an account still waiting for its link: take it over (see the top of
        // this file). Whoever signed up with this email loses their pending password, links and sessions.
        if (existing.disabled_at) return { user: existing };
        if (!(await this.seatFor(email))) return { error: 'beta_full' };
        await this.store.takeOverUnverified(existing.id);
        await this.store.addIdentity(existing.id, p, providerUserId, email);
        await this.store.audit(existing.id, 'identity_linked', { provider: p, took_over_unverified: true });
        return { user: (await this.store.userById(existing.id))! };
      }
      await this.store.addIdentity(existing.id, p, providerUserId, email);
      await this.store.audit(existing.id, 'identity_linked', { provider: p });
      return { user: existing };
    }
    if (!this.isFounder(email) && await this.betaFull()) return { error: 'beta_full' };
    let user: UserRow;
    try {
      user = await this.store.createUser(email, true);
    } catch {
      return this.oauthUser(p, providerUserId, email); // a parallel sign-up with the same email won
    }
    await this.store.addIdentity(user.id, p, providerUserId, email);
    await this.store.audit(user.id, 'signup', { via: p });
    return { user };
  }
}

export { OAUTH_PROVIDERS };
