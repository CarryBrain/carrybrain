// Agent tokens and user ids, shared by both runtimes. Tokens look like cb_<userId>_<random>: the user id inside
// routes a request to the right brain (a file on Node, a Durable Object on Workers) without a lookup.
// Only the sha256 of a token is ever stored.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'; // Workers: provided by the nodejs_compat flag

export const SELF_HOST_USER = 'me';
export const USER_ID = /^[a-z0-9-]{1,64}$/;
export const TOKEN = /^cb_([a-z0-9-]{1,64})_([A-Za-z0-9_-]{32,})$/;

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export const newToken = (userId: string) => `cb_${userId}_${randomBytes(32).toString('base64url')}`;

/** The user id a well-formed token names, or null. Says nothing about whether the token is valid. */
export function tokenUser(token: string | null | undefined): string | null {
  const m = token ? TOKEN.exec(token.trim()) : null;
  return m ? m[1] : null;
}

// ---------------------------------------------------------------- signed tokens (hosted)
// cb_<brainId>_<64 hex random>_<32 hex HMAC>. The HMAC (TOKEN_SIGNING_KEY) covers everything before it, so the front
// can refuse a made-up token before it routes anywhere: no object or file is ever created for an unknown brain id.
// They still match TOKEN above, so the brain's own check (the sha256 against its agents table) is unchanged.
// brainId is the user's brain: the user id, except the founder's migrated brain "me".

export const SIGNED_TOKEN = /^cb_([a-z0-9-]{1,64})_([0-9a-f]{64})_([0-9a-f]{32})$/;

const tokenMac = (body: string, key: string) => createHmac('sha256', key).update(`cb-token-v1:${body}`).digest('hex').slice(0, 32);

export function newSignedToken(brainId: string, key: string): string {
  if (!USER_ID.test(brainId)) throw new Error(`Invalid brain id: ${brainId}`);
  if (!key) throw new Error('newSignedToken needs TOKEN_SIGNING_KEY');
  const body = `cb_${brainId}_${randomBytes(32).toString('hex')}`;
  return `${body}_${tokenMac(body, key)}`;
}

/** The brain id of a token whose signature is right, or null. Constant-time compare. */
export function verifySignedToken(token: string | null | undefined, key: string): string | null {
  const t = token?.trim() ?? '';
  const m = SIGNED_TOKEN.exec(t);
  if (!m || !key) return null;
  const want = Buffer.from(tokenMac(t.slice(0, t.length - 33), key));
  const got = Buffer.from(m[3]);
  return want.length === got.length && timingSafeEqual(want, got) ? m[1] : null;
}
