// The hosted front: what happens to a request before any brain sees it. Shared by the Worker (worker/index.ts) and the
// Node server (src/hosted/node.ts), so the two refuse the same requests the same way.
//   /api/session, /api/login, /api/auth/*, /api/me, /api/account/*, /auth/*  -> the account routes (Accounts.handle)
//   /mcp, /agent/*  -> the token must be signed and name the brain of an active, verified user, or 401 before any
//                      brain is opened or created. The brain then checks the token's hash itself.
//   other /api/*    -> a valid session of a verified user with a brain, or 401 / 403; the brain gets the brain id in
//                      SESSION_USER_HEADER (set here, never taken from the client).

import { bearer, json } from '../app.js';
import { SESSION_USER_HEADER } from '../auth.js';
import { isAccountsPath, type Sessions } from './accounts.js';

export type FrontDecision =
  | { kind: 'accounts' }
  | { kind: 'refuse'; response: Response }
  /** Send to this brain. session: the request is a signed-in UI request (set SESSION_USER_HEADER); renew: a Set-Cookie to add. */
  | { kind: 'brain'; brainId: string; session: boolean; renew?: string }
  | { kind: 'pass' };

export const agentUnauthorized = (mcp: boolean) => json(401,
  mcp ? { jsonrpc: '2.0', error: { code: -32001, message: 'Missing or invalid CarryBrain token.' }, id: null } : { error: 'Missing or invalid CarryBrain token.' },
  { 'WWW-Authenticate': 'Bearer realm="carrybrain"' }, 'application/json');

/** agentBrain: Sessions.agentBrain, or a cached version of it (the Worker caches it briefly per isolate). */
export async function hostedFront(req: Request, url: URL, sessions: Sessions, agentBrain: (token: string | null) => Promise<string | null> = (t) => sessions.agentBrain(t)): Promise<FrontDecision> {
  const path = url.pathname;
  if (isAccountsPath(path)) return { kind: 'accounts' };
  if (path === '/mcp' || path.startsWith('/agent/')) {
    const isMcp = path === '/mcp';
    if (isMcp && req.method !== 'POST') return { kind: 'pass' }; // the handler's 405
    const brainId = await agentBrain(bearer(req, url));
    return brainId ? { kind: 'brain', brainId, session: false } : { kind: 'refuse', response: agentUnauthorized(isMcp) };
  }
  if (path.startsWith('/api/')) {
    const s = await sessions.resolve(req);
    if (!s) return { kind: 'refuse', response: json(401, { error: 'Sign in first.', code: 'signed_out' }) };
    if (!s.user.email_verified_at || !s.user.brain_id) {
      return { kind: 'refuse', response: json(403, { error: 'Confirm your email first: open the link we sent you.', code: 'email_unverified' }) };
    }
    return { kind: 'brain', brainId: s.user.brain_id, session: true, renew: s.renew };
  }
  return { kind: 'pass' };
}

export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';

/**
 * Security headers with Turnstile allowed (sign-up's "are you human" check loads its script and iframe from
 * challenges.cloudflare.com). Changes nothing while Turnstile is off. Mutates and returns `headers`.
 */
export function turnstileCsp(headers: Record<string, string>, on: boolean): Record<string, string> {
  const csp = headers['Content-Security-Policy'];
  if (on && csp && !csp.includes(TURNSTILE_ORIGIN)) {
    headers['Content-Security-Policy'] = `${csp}; script-src 'self' ${TURNSTILE_ORIGIN}; frame-src ${TURNSTILE_ORIGIN}`;
  }
  return headers;
}

/** The request the brain gets: SESSION_USER_HEADER set only for a checked session, and always removed otherwise. */
export function forBrain(req: Request, d: { brainId: string; session: boolean }, extra: Record<string, string> = {}): Request {
  const headers = new Headers(req.headers);
  headers.delete(SESSION_USER_HEADER);
  if (d.session) headers.set(SESSION_USER_HEADER, d.brainId);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return new Request(req, { headers });
}
