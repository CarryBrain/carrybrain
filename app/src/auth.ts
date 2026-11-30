// Who is the person using the web UI / REST API? Two implementations behind one interface:
// self-host (ADMIN_PASSWORD + signed cookie, single user "me") and hosted (stub until phase 5).
// Web-standard (Request in, Set-Cookie strings out), so the Node server and the Worker share it.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'; // Workers: provided by the nodejs_compat flag
import type { IncomingMessage } from 'node:http'; // type only: clientIp() below is for the Node server
import type { TrustProxy } from './config.js';
import type { Scheme } from './app.js';
import { SELF_HOST_USER } from './tokens.js';
import { HttpError } from './brain.js';

export interface UiAuth {
  /** The signed-in user id, or null. */
  getSessionUser(req: Request): string | null;
  /** A fresh Set-Cookie for a valid session that is due for renewal (sliding expiry), if any. */
  renewCookie(req: Request): string | undefined;
  /** Checks the password. Throws HttpError 401 on a wrong one. cookie: the Set-Cookie value to send, if any. */
  login(body: { password?: string }): { user: string; cookie?: string };
  /** Ends the session: a valid session bumps the epoch, so every cookie issued so far stops working. Returns the Set-Cookie that clears it. */
  logout(req: Request): string | undefined;
  passwordRequired: boolean;
}

/**
 * The session epoch: part of every cookie's signature. Sign-out bumps it, which ends every session at once.
 * Node keeps it in index.sqlite (meta), Workers in the user's Durable Object storage.
 */
export interface SessionStore {
  epoch(): number;
  bump(): void;
}

export function memorySessionStore(): SessionStore {
  let n = 0;
  return { epoch: () => n, bump: () => { n++; } };
}

const COOKIE = 'cb_session';
export const SESSION_DAYS = 14;
const DAY_MS = 86_400_000;
/** A session is renewed (a new 14-day cookie) on its first request a day or more after it was issued. */
const RENEW_AFTER_MS = DAY_MS;

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * secret: the HMAC key for session cookies. Node keeps a random one in index.sqlite; Workers takes the
 * SESSION_SECRET Worker secret.
 * Cookie: user.expiry.epoch.signature. The signature covers the user, expiry, session epoch and a hash of
 * ADMIN_PASSWORD, so signing out (a new epoch) or changing the password ends every existing session.
 */
export function selfHostAuth(cfg: { publicUrl: string; adminPassword: string | undefined }, secret: string, store: SessionStore = memorySessionStore()): UiAuth {
  if (!secret) throw new Error('selfHostAuth needs a session secret');
  const passwordTag = createHash('sha256').update(cfg.adminPassword ?? '').digest('base64url');
  const sign = (user: string, exp: number, epoch: number) => createHmac('sha256', secret).update(`${user}.${exp}.${epoch}.${passwordTag}`).digest('base64url');
  const secure = cfg.publicUrl.startsWith('https://') ? '; Secure' : '';
  const issue = (user: string) => {
    const exp = Date.now() + SESSION_DAYS * DAY_MS;
    const epoch = store.epoch();
    return `${COOKIE}=${user}.${exp}.${epoch}.${sign(user, exp, epoch)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`;
  };
  /** The valid session in the request: its user and expiry. */
  const session = (req: Request): { user: string; exp: number } | null => {
    const raw = readCookie(req, COOKIE);
    if (!raw) return null;
    const [user, exp, epoch, sig, extra] = raw.split('.');
    if (!user || !exp || !epoch || !sig || extra !== undefined) return null;
    if (Number(epoch) !== store.epoch() || !safeEqual(sig, sign(user, Number(exp), Number(epoch))) || Number(exp) < Date.now()) return null;
    return { user, exp: Number(exp) };
  };

  return {
    passwordRequired: !!cfg.adminPassword,
    getSessionUser(req) {
      if (!cfg.adminPassword) return SELF_HOST_USER; // loopback-only without a password (enforced in app.ts)
      return session(req)?.user ?? null;
    },
    renewCookie(req) {
      if (!cfg.adminPassword) return undefined;
      const s = session(req);
      if (!s || s.exp - Date.now() > SESSION_DAYS * DAY_MS - RENEW_AFTER_MS) return undefined;
      return issue(s.user);
    },
    login(body) {
      if (!cfg.adminPassword) return { user: SELF_HOST_USER };
      if (typeof body.password !== 'string' || !safeEqual(body.password, cfg.adminPassword)) throw new HttpError(401, 'Wrong password.');
      return { user: SELF_HOST_USER, cookie: issue(SELF_HOST_USER) };
    },
    logout(req) {
      // Only a signed-in browser can end every session; anyone else just gets the cookie cleared.
      if (cfg.adminPassword && session(req)) store.bump();
      return `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`;
    },
  };
}

/** Hosted mode: accounts (email magic link, Google sign-in) arrive in phase 5. Not implemented in phase 1. */
export function hostedAuth(): UiAuth {
  return {
    passwordRequired: true,
    getSessionUser() {
      return null; // TODO(phase 5): resolve the hosted session cookie to a user id.
    },
    renewCookie() { return undefined; },
    login() {
      throw new HttpError(501, 'Hosted sign-in is not built yet (phase 5).');
    },
    logout() { return undefined; },
  };
}

/** Set by the hosted front on a request whose session it checked (never taken from the client: the front overwrites it). */
export const SESSION_USER_HEADER = 'x-carrybrain-session-brain';

/**
 * Hosted: the front (src/hosted/front.ts) has already checked the session cookie against the user directory and put
 * the signed-in user's brain id in SESSION_USER_HEADER. This UiAuth trusts that header, and only for this brain.
 * Sign-in and sign-out are the front's routes (src/hosted/accounts.ts), never this handler's.
 */
export function trustedSessionAuth(brainId: string): UiAuth {
  return {
    passwordRequired: true,
    getSessionUser(req) { return req.headers.get(SESSION_USER_HEADER) === brainId ? brainId : null; },
    renewCookie() { return undefined; },
    login() { throw new HttpError(404, 'Not found'); },
    logout() { return undefined; },
  };
}

// ---------------------------------------------------------------- login attempt limiting
// In memory. On Workers the limiter lives in the user's Durable Object and writes each change through a
// LimiterStore, so it survives the object being evicted (worker/index.ts).

export const LOGIN_WINDOW_MS = 15 * 60_000;
export const LOGIN_FREE_FAILURES = 5; // per IP, per window, before backoff starts
export const LOGIN_BASE_DELAY_MS = 30_000; // first lockout; doubles with each further failure
export const LOGIN_MAX_DELAY_MS = 15 * 60_000;
export const LOGIN_GLOBAL_FAILURES = 50; // across all IPs, per window: above this, backoff starts after 1 failure
const MAX_TRACKED_IPS = 10_000;
/** Under attack, clean IPs that never signed in share this many attempts per minute (a soft limit, never a lock). */
export const LOGIN_GLOBAL_CLEAN_PER_MIN = 10;
const KNOWN_IP_TTL_MS = 30 * 24 * 60 * 60_000;
const MAX_KNOWN_IPS = 1_000;

/** Rate-limit key for an address: IPv6 is grouped by its /64, since one machine usually owns a whole /64. */
export function exactKey(ip: string): string {
  return ip.replace(/^::ffff:/i, '').split('%')[0].toLowerCase();
}
export function limiterKey(ip: string): string {
  const v = exactKey(ip);
  if (!v.includes(':')) return v;
  // Shared translation prefixes (NAT64) carry many users: never group them.
  if (/^64:ff9b:/i.test(v)) return v;
  const [head] = v.split('%');
  const parts = head.split('::');
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length > 1 && parts[1] ? parts[1].split(':') : [];
  const full = parts.length > 1 ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return full.slice(0, 4).map((x) => (x || '0').toLowerCase().replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/**
 * The backoff rule, shared by LoginLimiter and the hosted limiter (src/hosted/accounts.ts): `free` failures in the
 * window cost nothing; after that, each further failure means waiting 30s, 60s, 120s, ... (capped at 15 minutes)
 * from the last one. fails: failure times (ms) inside the window, oldest first. Seconds to wait, or 0.
 */
export function backoffSeconds(fails: number[], now: number, free: number): number {
  if (fails.length < free) return 0;
  const delay = Math.min(LOGIN_MAX_DELAY_MS, LOGIN_BASE_DELAY_MS * 2 ** (fails.length - free));
  const ms = fails[fails.length - 1] + delay - now;
  return ms > 0 ? Math.ceil(ms / 1000) : 0;
}

/** Where a LoginLimiter writes its changes (Workers: the Durable Object's SQLite). null deletes. */
export interface LimiterStore {
  saveIp(key: string, fails: number[] | null): void;
  saveGlobal(global: number[], clean: number[]): void;
  saveKnown(ip: string, at: number | null): void;
}
/** What a LimiterStore holds, to restore a LoginLimiter from. */
export interface LimiterState {
  byIp: Array<[string, number[]]>;
  global: number[];
  clean: number[];
  known: Array<[string, number]>;
}

/**
 * Per-IP backoff. After LOGIN_FREE_FAILURES failures from one IP in the window, that IP waits 30s, 60s, 120s, ...
 * (capped at 15 minutes) after each further failure. When LOGIN_GLOBAL_FAILURES failures from all IPs together
 * land in the window, the backoff gets stricter: it starts after the FIRST failure instead of the fifth.
 * There is no global lock: an IP with no recent failures can always try, so spraying failures from other
 * addresses can't lock the owner out. A successful login clears that IP's record.
 * Under attack there is also a soft global limit: clean addresses that never signed in share
 * LOGIN_GLOBAL_CLEAN_PER_MIN attempts per minute, so a spray from many fresh addresses is slowed. Addresses that
 * signed in successfully in the last 30 days skip that limit, so the owner is never held up from a known address.
 * IPv6 backoff is counted per /64 (except NAT64 prefixes); the known-address list uses exact addresses.
 * With a LimiterStore, every change is also written through to it, and `state` restores what it holds.
 */
export class LoginLimiter {
  private byIp = new Map<string, number[]>();
  /** The last LOGIN_GLOBAL_FAILURES failure times, from all IPs. */
  private global: number[] = [];
  /** Attempts by clean, never-signed-in addresses while under attack (last minute). */
  private cleanAttempts: number[] = [];
  /** Addresses that signed in successfully, with the time. */
  private known = new Map<string, number>();

  private store?: LimiterStore;

  constructor(private now: () => number = Date.now, opts: { store?: LimiterStore; state?: LimiterState } = {}) {
    this.store = opts.store;
    const st = opts.state;
    if (st) {
      const t = this.now();
      // Oldest first, so the Maps keep the order the evictions below rely on.
      for (const [ip, fails] of [...st.byIp].sort((a, b) => a[1][a[1].length - 1] - b[1][b[1].length - 1])) {
        const recent = fails.filter((x) => t - x < LOGIN_WINDOW_MS);
        if (recent.length) this.byIp.set(ip, recent); else this.store?.saveIp(ip, null);
      }
      for (const [ip, at] of [...st.known].sort((a, b) => a[1] - b[1])) {
        if (t - at < KNOWN_IP_TTL_MS) this.known.set(ip, at); else this.store?.saveKnown(ip, null);
      }
      this.global = st.global.slice(-LOGIN_GLOBAL_FAILURES);
      this.cleanAttempts = st.clean.filter((x) => t - x < 60_000);
    }
  }

  /** Seconds to wait before this IP may try again, or 0. */
  retryAfter(rawIp: string): number {
    const ip = limiterKey(rawIp);
    const t = this.now();
    const fails = this.recent(ip, t);
    if (!fails.length) {
      // A clean address is never locked. Under attack, fresh addresses share a small per-minute budget,
      // charged only by real failed password checks (in fail()), so malformed requests can't use it up.
      if (!this.underAttack(t) || this.isKnown(exactKey(rawIp), t)) return 0;
      this.cleanAttempts = this.cleanAttempts.filter((x) => t - x < 60_000);
      if (this.cleanAttempts.length >= LOGIN_GLOBAL_CLEAN_PER_MIN) {
        return Math.max(1, Math.ceil((this.cleanAttempts[0] + 60_000 - t) / 1000));
      }
      return 0;
    }
    return backoffSeconds(fails, t, this.underAttack(t) ? 1 : LOGIN_FREE_FAILURES);
  }

  fail(rawIp: string): void {
    const ip = limiterKey(rawIp);
    const t = this.now();
    const fails = this.recent(ip, t);
    if (!fails.length && this.underAttack(t) && !this.isKnown(exactKey(rawIp), t)) {
      this.cleanAttempts = this.cleanAttempts.filter((x) => t - x < 60_000);
      this.cleanAttempts.push(t);
    }
    fails.push(t);
    this.byIp.delete(ip); // re-insert so the Map stays ordered by last failure
    this.byIp.set(ip, fails);
    this.store?.saveIp(ip, fails);
    if (this.byIp.size > MAX_TRACKED_IPS) {
      const oldest = this.byIp.keys().next().value!;
      this.byIp.delete(oldest);
      this.store?.saveIp(oldest, null);
    }
    this.global.push(t);
    if (this.global.length > LOGIN_GLOBAL_FAILURES) this.global.shift();
    this.store?.saveGlobal(this.global, this.cleanAttempts);
  }

  succeed(rawIp: string): void {
    // Clear backoff for the group, but remember only the exact address as known.
    const key = limiterKey(rawIp);
    if (this.byIp.delete(key)) this.store?.saveIp(key, null);
    const exact = exactKey(rawIp);
    const t = this.now();
    this.known.delete(exact);
    this.known.set(exact, t);
    this.store?.saveKnown(exact, t);
    if (this.known.size > MAX_KNOWN_IPS) {
      const oldest = this.known.keys().next().value!;
      this.known.delete(oldest);
      this.store?.saveKnown(oldest, null);
    }
  }

  private isKnown(ip: string, t: number): boolean {
    const at = this.known.get(ip);
    return at !== undefined && t - at < KNOWN_IP_TTL_MS;
  }

  /** At least LOGIN_GLOBAL_FAILURES failures (all IPs) inside the window. */
  private underAttack(t: number): boolean {
    return this.global.length >= LOGIN_GLOBAL_FAILURES && t - this.global[0] < LOGIN_WINDOW_MS;
  }

  private recent(ip: string, t: number): number[] {
    const fails = (this.byIp.get(ip) ?? []).filter((x) => t - x < LOGIN_WINDOW_MS);
    if (fails.length) this.byIp.set(ip, fails);
    else if (this.byIp.delete(ip)) this.store?.saveIp(ip, null); // keep the store from collecting expired addresses
    return fails;
  }
}

/**
 * The client IP for sign-in limits.
 *   unset:      the socket address only (forwarded headers are client-controlled).
 *   cloudflare: CF-Connecting-IP. Only safe when the origin accepts traffic from Cloudflare's IP ranges alone;
 *               a direct hit could otherwise send any value.
 *   proxy:      the Nth X-Forwarded-For entry from the right (hops=1: the rightmost, the address the nearest trusted
 *               proxy saw). Entries further left are client-controlled. Too few entries: the socket address.
 */
export function clientIp(req: IncomingMessage, trust?: TrustProxy): string {
  const socket = req.socket.remoteAddress ?? 'unknown';
  if (trust?.kind === 'cloudflare') {
    const cf = req.headers['cf-connecting-ip'];
    const v = (Array.isArray(cf) ? cf[0] : cf)?.trim();
    return v || socket;
  }
  if (trust?.kind === 'proxy') {
    const xff = req.headers['x-forwarded-for'];
    const entries = (Array.isArray(xff) ? xff.join(',') : xff ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    return entries[entries.length - trust.hops] ?? socket;
  }
  return socket;
}

/**
 * The scheme the client used, for the https redirect. Only known behind a trusted proxy (TRUST_PROXY): then the
 * proxy's X-Forwarded-Proto (its rightmost entry). Without TRUST_PROXY: undefined (node:http itself is plain http,
 * and a TLS-terminating proxy we don't trust can't tell us).
 */
export function requestScheme(req: IncomingMessage, trust?: TrustProxy): Scheme | undefined {
  if (!trust) return undefined;
  const h = req.headers['x-forwarded-proto'];
  const v = (Array.isArray(h) ? h.join(',') : h ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean).pop();
  return v === 'http' || v === 'https' ? v : undefined;
}
