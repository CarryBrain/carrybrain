// "Open a link and approve": the CLI's sign-in (spec 6.19), a device authorization flow like `gh auth login`
// (RFC 8628). Shared by both runtimes and both modes.
//
//   CLI                                  server                                   browser (signed-in owner)
//   POST /agent/device/code  ─────────>  a device_code (for the poller) and a
//                                        user_code (for the person), both hashed
//   prints WDJB-MJHT and <url>/#/device, opens the browser
//                                                                      <──────── POST /api/device/lookup {user_code}
//                                                                      <──────── POST /api/device/approve {user_code, name, scope}
//   POST /agent/device/token (every interval s)
//                            <─────────  only once approved: a new agent token, made now, handed over once;
//                                        the device record is deleted in the same step
//
// Where the records live (they must be found without knowing the brain, since the CLI has no token yet):
//   self-host  the server's own store, next to the single brain: index.sqlite on Node, the "me" Durable Object's
//              storage on Workers (migration sets index / durable_object). Never inside a brain file, so a restore
//              can't rewind one.
//   hosted     the user directory: D1 (carrybrain-accounts) on Workers, accounts.sqlite on Node (migration set
//              accounts). The front answers /agent/device/* before any brain is chosen; the brain is bound only when
//              a signed-in user approves, and the agent is made in that brain when the CLI next polls.
//
// Security:
//   - device_code: 32 random bytes (256 bits), stored as sha256. user_code: 8 letters from 20 (no vowels, no
//     look-alikes; about 34.6 bits), stored as an HMAC keyed by the server's session secret, so a copy of the table
//     doesn't give the codes away. Both expire after 10 minutes, and a user code works once (approve or deny).
//   - The poller gets nothing but "pending", "slow_down", "denied" or "expired" until the owner approves. Then the
//     token is made and handed over in the same request that deletes the record (a conditional DELETE: exactly one
//     poller wins). No token is ever stored, not even for a moment.
//   - Guessing user codes: lookups and decisions with an unknown code are limited per account (every session of it)
//     and per IP (IPv6 per /48), 10 per 15 minutes each; approvals 10 an hour per account. Starting codes: 10 per
//     10 minutes per IP, and at most 1,000 waiting in the store. Polls with an unknown device code: 30 per 10 minutes
//     per IP. A known one polled faster than its interval gets slow_down (+5 s).
//   - CSRF: lookup and decisions are /api routes (session, X-CarryBrain, strict JSON, Origin). The page shows the
//     computer's name, the IP it asked from and when, and says to approve only if you just ran carrybrain login.

import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto'; // Workers: provided by the nodejs_compat flag
import type { AsyncSql } from './sql.js';
import { HttpError } from './errors.js';
import { exactKey, limiterKey } from './auth.js';
import type { AgentKind, Scope } from './brain.js';
import type { TenancyLike } from './app.js';

export const DEVICE_TTL_MS = 10 * 60_000;
export const DEVICE_INTERVAL_S = 5;
/** /agent/device/* answer anyone, before any token: a few small fields, so a small body. */
export const DEVICE_MAX_BODY = 4096;
const MAX_INTERVAL_S = 60;
/** RFC 8628 6.1: consonants only, without look-alikes, so codes don't spell words and are easy to read out. */
export const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
export const USER_CODE_LENGTH = 8;
export const USER_CODE_RE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
export const DEVICE_CODE_RE = /^[A-Za-z0-9_-]{43}$/;

export const DEVICE_LIMITS = {
  startsPerIp: 10, startWindowMs: 10 * 60_000,
  maxWaiting: 1000,
  pollFailsPerIp: 30, pollWindowMs: 10 * 60_000,
  lookupFailsPerAccount: 10, lookupFailsPerIp: 10, lookupWindowMs: 15 * 60_000,
  approvalsPerAccount: 10, approvalWindowMs: 60 * 60_000,
};

// The store's schema is DEVICE_SQL in src/migrations.ts (sets index, durable_object and accounts).

interface DeviceRow {
  device_hash: string; user_hash: string; client_name: string; hostname: string; client_ip: string;
  created_at: number; expires_at: number; interval_s: number; last_poll_at: number | null;
  status: 'pending' | 'approved' | 'denied'; brain_id: string | null; agent_name: string | null; scope: Scope | null;
}

/** Makes the agent for an approved code, in that brain. Throws an HttpError (limit_agents, a deleted account...) to refuse. */
export type DeviceMint = (brainId: string, input: { name: string; scope: Scope }) => Promise<{ token: string; agent: { id: number; name: string; scope: string } }>;

export interface DeviceFlowOptions {
  /** The server's secret (the session HMAC key): user codes are stored as an HMAC under it. */
  key: string;
  publicUrl: string;
  /** Where a poll that finds an approved code makes the agent. Unset where only the browser side runs (hosted brains). */
  mint?: DeviceMint;
  now?: () => number;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** "wdjb mjht", "WDJB-MJHT" -> "WDJBMJHT"; null when it can't be a code. */
export function normalizeUserCode(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 40) return null;
  const c = v.toUpperCase().replace(/[\s-]/g, '');
  return c.length === USER_CODE_LENGTH && [...c].every((ch) => USER_CODE_ALPHABET.includes(ch)) ? c : null;
}
export const formatUserCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;

export function newUserCode(): string {
  let c = '';
  for (let i = 0; i < USER_CODE_LENGTH; i++) c += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  return c;
}

/**
 * Printable, one line, at most max characters (the computer's name comes from the CLI: anyone can send anything).
 * Drops control characters, bidi marks and overrides (U+061C, U+200E/F, U+202A-E, U+2066-9), zero-width and other
 * invisible characters (U+00AD, U+180E, U+200B-D, U+2060-4, U+FEFF, U+FFF9-B) and tag characters (U+E0000-7F).
 */
export function cleanLabel(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  return v.replace(/[\t\n\v\f\r\u2028\u2029]/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu, '')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Loopback, private, link-local or unknown: the server can't tell people apart by it (behind a proxy without
 * TRUST_PROXY everyone looks like 127.0.0.1), so the approve page doesn't claim "the same address you're on now".
 */
export function isLocalAddress(ip: string): boolean {
  const v = exactKey(ip);
  if (!v || v === 'unknown' || v === '::' || v === '::1' || v === '0.0.0.0') return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(v);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return /^f[cd][0-9a-f]{0,2}:/.test(v) || /^fe[89ab][0-9a-f]?:/.test(v);
}

/** IPv4 as is, IPv6 per /48 (as the hosted sign-in budgets), so rotating addresses doesn't buy new attempts. */
export function deviceIpKey(ip: string): string {
  const k = limiterKey(ip);
  const m = /^([0-9a-f]+):([0-9a-f]+):([0-9a-f]+):[0-9a-f]+::\/64$/.exec(k);
  return m ? `${m[1]}:${m[2]}:${m[3]}::/48` : k;
}

const oauthError = (status: number, error: string, description: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error, error_description: description, ...extra }), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

const tooMany = (what: string, retryAfter: number) =>
  new HttpError(429, `Too many ${what}. Try again in ${retryAfter} seconds.`, { 'Retry-After': String(retryAfter) }, 'rate_limited');

export class DeviceFlow {
  private readonly now: () => number;
  constructor(private readonly db: AsyncSql, private readonly o: DeviceFlowOptions) {
    if (!o.key) throw new Error('DeviceFlow needs a key.');
    this.now = o.now ?? Date.now;
  }

  private userHash(code: string) { return createHmac('sha256', this.o.key).update(`cb-device-user:${code}`).digest('hex'); }
  private get base() { return this.o.publicUrl.replace(/\/+$/, ''); }

  // ---------------------------------------------------------------- attempts (rate limits that hold across isolates)

  private async count(key: string, windowMs: number): Promise<number[]> {
    return (await this.db.all<{ at: number }>('SELECT at FROM device_attempts WHERE key = ? AND at > ? ORDER BY at', key, this.now() - windowMs)).map((r) => Number(r.at));
  }
  private async charge(keys: string[]): Promise<void> {
    const at = this.now();
    await this.db.batch(keys.map((k): [string, ...unknown[]] => ['INSERT INTO device_attempts (key, at) VALUES (?, ?)', k, at]));
  }
  /** Seconds until the oldest attempt in the window leaves it (at least 1). */
  private wait(times: number[], windowMs: number): number {
    return Math.max(1, Math.ceil((times[0] + windowMs - this.now()) / 1000));
  }
  private async limit(key: string, max: number, windowMs: number, what: string): Promise<void> {
    const t = await this.count(key, windowMs);
    if (t.length >= max) throw tooMany(what, this.wait(t, windowMs));
  }
  /** Expired codes and attempts older than a day. Cheap (indexed); runs when a code is started. */
  async prune(): Promise<void> {
    await this.db.batch([
      ['DELETE FROM device_codes WHERE expires_at <= ?', this.now()],
      ['DELETE FROM device_attempts WHERE at < ?', this.now() - 86_400_000],
    ]);
  }

  // ---------------------------------------------------------------- the CLI side (no token)

  /** POST /agent/device/code {client_name?, hostname?} */
  async start(body: any, ip: string): Promise<Response> {
    const ipKey = `start-ip:${deviceIpKey(ip)}`;
    await this.limit(ipKey, DEVICE_LIMITS.startsPerIp, DEVICE_LIMITS.startWindowMs, 'sign-in codes from this address');
    await this.prune();
    const waiting = await this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM device_codes');
    if (Number(waiting?.n ?? 0) >= DEVICE_LIMITS.maxWaiting) {
      throw new HttpError(503, 'Too many sign-ins are waiting right now. Try again in a minute.', { 'Retry-After': '60' }, 'busy');
    }
    await this.charge([ipKey]);
    const hostname = cleanLabel(body?.hostname, 64) || 'unknown computer';
    const clientName = cleanLabel(body?.client_name, 80) || `CLI on ${hostname}`;
    const deviceCode = randomBytes(32).toString('base64url');
    const t = this.now();
    for (let tries = 0; ; tries++) {
      const userCode = newUserCode();
      try {
        await this.db.run(
          `INSERT INTO device_codes (device_hash, user_hash, client_name, hostname, client_ip, created_at, expires_at, interval_s)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          sha256(deviceCode), this.userHash(userCode), clientName, hostname, cleanLabel(ip, 64) || 'unknown', t, t + DEVICE_TTL_MS, DEVICE_INTERVAL_S);
        return ok({
          device_code: deviceCode, user_code: formatUserCode(userCode),
          verification_uri: `${this.base}/#/device`,
          expires_in: Math.round(DEVICE_TTL_MS / 1000), interval: DEVICE_INTERVAL_S,
        });
      } catch (e) {
        if (tries >= 4) throw e; // a user code collision (UNIQUE): draw another
      }
    }
  }

  /** POST /agent/device/token {device_code}: RFC 8628 3.4/3.5 answers. */
  async poll(body: any, ip: string): Promise<Response> {
    const code = typeof body?.device_code === 'string' ? body.device_code : '';
    const failKey = `poll-ip:${deviceIpKey(ip)}`;
    const fails = await this.count(failKey, DEVICE_LIMITS.pollWindowMs);
    if (fails.length >= DEVICE_LIMITS.pollFailsPerIp) {
      const s = this.wait(fails, DEVICE_LIMITS.pollWindowMs);
      return oauthError(429, 'slow_down', `Too many unknown codes from this address. Try again in ${s} seconds.`, { interval: s }, { 'Retry-After': String(s) });
    }
    const row = DEVICE_CODE_RE.test(code)
      ? await this.db.get<DeviceRow>('SELECT * FROM device_codes WHERE device_hash = ?', sha256(code))
      : undefined;
    if (!row) {
      await this.charge([failKey]);
      return oauthError(400, 'invalid_grant', 'Unknown sign-in code. Run carrybrain login again.');
    }
    const t = this.now();
    if (Number(row.expires_at) <= t) {
      await this.db.run('DELETE FROM device_codes WHERE device_hash = ?', row.device_hash);
      return oauthError(400, 'expired_token', 'The sign-in code expired. Run carrybrain login again.');
    }
    if (row.status === 'denied') {
      await this.db.run('DELETE FROM device_codes WHERE device_hash = ?', row.device_hash);
      return oauthError(400, 'access_denied', 'The sign-in was denied in the browser.');
    }
    if (row.status === 'approved') {
      // Exactly one poll wins: the record is deleted before the agent is made, so a second poll finds nothing.
      const claimed = await this.db.run(`DELETE FROM device_codes WHERE device_hash = ? AND status = 'approved'`, row.device_hash);
      if (claimed.changes !== 1) return oauthError(400, 'invalid_grant', 'This sign-in was already used. Run carrybrain login again.');
      if (!this.o.mint) throw new Error('DeviceFlow.poll needs mint.');
      try {
        const made = await this.o.mint(row.brain_id!, { name: row.agent_name ?? row.client_name, scope: row.scope ?? 'write' });
        return ok({
          access_token: made.token, token_type: 'Bearer', scope: made.agent.scope,
          agent: { id: made.agent.id, name: made.agent.name, scope: made.agent.scope }, url: this.base,
        });
      } catch (e) {
        if (e instanceof HttpError) return oauthError(e.status === 429 ? 429 : 403, e.code ?? 'access_denied', e.message);
        throw e;
      }
    }
    // Pending. Polled sooner than the interval (a second's slack for the network): slow down, five seconds more.
    const early = await this.db.run(
      'UPDATE device_codes SET last_poll_at = ? WHERE device_hash = ? AND (last_poll_at IS NULL OR last_poll_at <= ?)',
      t, row.device_hash, t - (Number(row.interval_s) - 1) * 1000);
    if (early.changes === 0) {
      const next = Math.min(Number(row.interval_s) + 5, MAX_INTERVAL_S);
      await this.db.run('UPDATE device_codes SET interval_s = ?, last_poll_at = ? WHERE device_hash = ?', next, t, row.device_hash);
      return oauthError(400, 'slow_down', `Polling too fast. Wait ${next} seconds between tries.`, { interval: next });
    }
    return oauthError(400, 'authorization_pending', 'Waiting for you to approve in the browser.', { interval: Number(row.interval_s) });
  }

  /** /agent/device/code and /agent/device/token, or null for any other path. Same JSON rules as the other /agent routes. */
  async handleAgent(req: Request, path: string, ip: string, readBody: (req: Request, max: number) => Promise<any>): Promise<Response | null> {
    if (path !== '/agent/device/code' && path !== '/agent/device/token') return null;
    if (req.method !== 'POST') return oauthError(405, 'invalid_request', 'Use POST.', {}, { Allow: 'POST' });
    // The CLI sends no Origin. A browser page does, and only this server's own pages may (as for /mcp and /agent/*).
    const origin = req.headers.get('origin');
    if (origin !== null && origin !== new URL(this.base).origin) return oauthError(403, 'invalid_request', 'Cross-origin request refused.');
    if ((req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') {
      return oauthError(415, 'invalid_request', 'Send JSON (Content-Type: application/json).');
    }
    try {
      const body = await readBody(req, DEVICE_MAX_BODY);
      return path === '/agent/device/code' ? await this.start(body, ip) : await this.poll(body, ip);
    } catch (e) {
      if (e instanceof HttpError) {
        return oauthError(e.status, e.code ?? (e.status === 429 ? 'slow_down' : 'invalid_request'), e.message, {}, e.headers);
      }
      throw e;
    }
  }

  // ---------------------------------------------------------------- the browser side (a signed-in owner)

  /** Throws 429 when this account or address has guessed wrong too often. */
  private async guessGate(brainId: string, ip: string): Promise<string[]> {
    const keys = [`look-brain:${brainId}`, `look-ip:${deviceIpKey(ip)}`];
    await this.limit(keys[0], DEVICE_LIMITS.lookupFailsPerAccount, DEVICE_LIMITS.lookupWindowMs, 'wrong codes');
    await this.limit(keys[1], DEVICE_LIMITS.lookupFailsPerIp, DEVICE_LIMITS.lookupWindowMs, 'wrong codes');
    return keys;
  }

  /** A pending, unexpired code, or a 404 that counts as a wrong guess. */
  private async pending(brainId: string, rawCode: unknown, ip: string): Promise<DeviceRow> {
    const code = normalizeUserCode(rawCode);
    if (!code) throw new HttpError(400, 'Type the 8-letter code your terminal shows, like WDJB-MJHT.', {}, 'code_format');
    const keys = await this.guessGate(brainId, ip);
    const row = await this.db.get<DeviceRow>(`SELECT * FROM device_codes WHERE user_hash = ? AND status = 'pending' AND expires_at > ?`, this.userHash(code), this.now());
    if (!row) {
      await this.charge(keys);
      throw new HttpError(404, "That code isn't waiting (wrong, used or expired). Check your terminal, or run carrybrain login again.", {}, 'code_unknown');
    }
    return row;
  }

  /** POST /api/device/lookup {user_code}: what the approve page shows. */
  async lookup(brainId: string, body: any, ip: string) {
    const row = await this.pending(brainId, body?.user_code, ip);
    return {
      user_code: formatUserCode(normalizeUserCode(body.user_code)!),
      client_name: row.client_name, hostname: row.hostname, client_ip: row.client_ip,
      requested_at: new Date(Number(row.created_at)).toISOString(), expires_at: new Date(Number(row.expires_at)).toISOString(),
      // null: a local or private address on either side, where "the same address" would prove nothing.
      same_ip: isLocalAddress(row.client_ip) || isLocalAddress(ip) ? null : row.client_ip === (cleanLabel(ip, 64) || 'unknown'),
      scope: 'write' as Scope,
    };
  }

  /**
   * POST /api/device/approve {user_code, name?, scope?} and /api/device/deny {user_code}. The code is bound to this
   * brain only here. check: the brain's own checks before approving (room for another agent).
   */
  async decide(brainId: string, action: 'approve' | 'deny', body: any, ip: string, check?: () => void) {
    const row = await this.pending(brainId, body?.user_code, ip);
    if (action === 'deny') {
      const r = await this.db.run(`UPDATE device_codes SET status = 'denied', decided_at = ? WHERE device_hash = ? AND status = 'pending'`, this.now(), row.device_hash);
      if (r.changes !== 1) throw new HttpError(409, 'That code was just used.', {}, 'code_used');
      return { status: 'denied' as const };
    }
    const scope = body?.scope === undefined ? 'write' : body.scope;
    if (scope !== 'read' && scope !== 'write') throw new HttpError(400, 'scope must be read or write');
    const name = cleanLabel(body?.name, 80) || row.client_name;
    const key = `approve-brain:${brainId}`;
    await this.limit(key, DEVICE_LIMITS.approvalsPerAccount, DEVICE_LIMITS.approvalWindowMs, 'computers approved this hour');
    check?.();
    const r = await this.db.run(
      `UPDATE device_codes SET status = 'approved', brain_id = ?, agent_name = ?, scope = ?, decided_at = ?
       WHERE device_hash = ? AND status = 'pending' AND expires_at > ?`,
      brainId, name, scope, this.now(), row.device_hash, this.now());
    if (r.changes !== 1) throw new HttpError(409, 'That code was just used or expired.', {}, 'code_used');
    await this.charge([key]);
    return { status: 'approved' as const, name, scope };
  }

  /** /api/device/lookup, /approve, /deny for a signed-in owner of brainId, or null for any other path. */
  async handleApi(path: string, method: string, body: any, brainId: string, ip: string, check?: () => void): Promise<Response | null> {
    if (method !== 'POST') return null;
    if (path === '/device/lookup') return ok(await this.lookup(brainId, body, ip));
    if (path === '/device/approve') return ok(await this.decide(brainId, 'approve', body, ip, check));
    if (path === '/device/deny') return ok(await this.decide(brainId, 'deny', body, ip));
    return null;
  }
}

export const isDevicePath = (pathname: string) => pathname === '/agent/device/code' || pathname === '/agent/device/token';

/** The kind of agent the CLI's login key is (there is no "cli" kind; its name says what it is). */
export const DEVICE_AGENT_KIND: AgentKind = 'other';

/** A DeviceMint on a tenant layer: the login key may make one key per agent (can_mint, src/app.ts POST /agent/agents). */
export function tenancyMint(tenancy: Pick<TenancyLike, 'createAgent' | 'openBrain'>): DeviceMint {
  return async (brainId, input) => {
    const { agent, token } = tenancy.createAgent(brainId, { name: input.name, kind: DEVICE_AGENT_KIND, scope: input.scope, canMint: true });
    return { token, agent: { id: agent.id, name: agent.name, scope: agent.scope } };
  };
}
