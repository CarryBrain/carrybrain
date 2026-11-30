// Google and GitHub sign-in: the authorization code flow. Google with state + PKCE (S256), GitHub with state.
// The state (and Google's PKCE verifier) lives in a signed, HttpOnly, Secure, SameSite=Lax cookie scoped to
// /auth/<provider>, for 10 minutes (src/hosted/accounts.ts). Only a VERIFIED email counts:
//   Google: the userinfo endpoint's email_verified must be true.
//   GitHub: /user/emails, the entry that is primary AND verified.
// The email goes through normalizeEmail, like a typed one (no Unicode that folds onto another address).

import { createHash, randomBytes } from 'node:crypto';
import { normalizeEmail } from './store.js';

export type OAuthProvider = 'google' | 'github';
export const OAUTH_PROVIDERS: OAuthProvider[] = ['google', 'github'];

export interface OAuthClient { clientId: string; clientSecret: string }

export interface OAuthProfile {
  providerUserId: string;
  /** The verified email, lower-cased; null when the provider has no verified one. */
  email: string | null;
}

export const ENDPOINTS = {
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
  },
  github: {
    authorize: 'https://github.com/login/oauth/authorize',
    token: 'https://github.com/login/oauth/access_token',
    user: 'https://api.github.com/user',
    emails: 'https://api.github.com/user/emails',
  },
} as const;

export const randomState = () => randomBytes(24).toString('base64url');
export const pkceVerifier = () => randomBytes(32).toString('base64url');
export const pkceChallenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

export function authorizeUrl(p: OAuthProvider, client: OAuthClient, redirectUri: string, state: string, verifier?: string): string {
  if (p === 'google') {
    const u = new URL(ENDPOINTS.google.authorize);
    u.search = new URLSearchParams({
      client_id: client.clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email',
      state, code_challenge: pkceChallenge(verifier!), code_challenge_method: 'S256', prompt: 'select_account',
    }).toString();
    return u.toString();
  }
  const u = new URL(ENDPOINTS.github.authorize);
  u.search = new URLSearchParams({ client_id: client.clientId, redirect_uri: redirectUri, scope: 'read:user user:email', state, allow_signup: 'true' }).toString();
  return u.toString();
}

const UA = 'CarryBrain';

async function jsonOrThrow(res: Response, what: string): Promise<any> {
  const text = await res.text();
  if (!res.ok) throw new Error(`${what} answered ${res.status}`);
  try { return JSON.parse(text); } catch { throw new Error(`${what} did not answer JSON`); }
}

/** Swaps the code for an access token and reads the profile. Throws on any provider error. */
export async function fetchProfile(p: OAuthProvider, client: OAuthClient, code: string, redirectUri: string, verifier: string | undefined, f: typeof fetch): Promise<OAuthProfile> {
  if (p === 'google') {
    const tok = await jsonOrThrow(await f(ENDPOINTS.google.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        code, client_id: client.clientId, client_secret: client.clientSecret, redirect_uri: redirectUri,
        grant_type: 'authorization_code', code_verifier: verifier ?? '',
      }).toString(),
    }), 'Google token endpoint');
    if (typeof tok.access_token !== 'string') throw new Error('Google sent no access token');
    const info = await jsonOrThrow(await f(ENDPOINTS.google.userinfo, { headers: { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/json' } }), 'Google userinfo');
    if (typeof info.sub !== 'string' || !info.sub) throw new Error('Google sent no user id');
    const verified = info.email_verified === true || info.email_verified === 'true';
    return { providerUserId: info.sub, email: verified ? normalizeEmail(info.email) : null };
  }
  const tok = await jsonOrThrow(await f(ENDPOINTS.github.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': UA },
    body: new URLSearchParams({ code, client_id: client.clientId, client_secret: client.clientSecret, redirect_uri: redirectUri }).toString(),
  }), 'GitHub token endpoint');
  if (typeof tok.access_token !== 'string') throw new Error(`GitHub sent no access token${tok.error ? ` (${tok.error})` : ''}`);
  const h = { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/vnd.github+json', 'User-Agent': UA, 'X-GitHub-Api-Version': '2022-11-28' };
  const user = await jsonOrThrow(await f(ENDPOINTS.github.user, { headers: h }), 'GitHub /user');
  if (typeof user.id !== 'number' && typeof user.id !== 'string') throw new Error('GitHub sent no user id');
  const emails = await jsonOrThrow(await f(ENDPOINTS.github.emails, { headers: h }), 'GitHub /user/emails');
  const primary = Array.isArray(emails) ? emails.find((e: any) => e && e.primary === true && e.verified === true && typeof e.email === 'string') : undefined;
  return { providerUserId: String(user.id), email: primary ? normalizeEmail(primary.email) : null };
}
