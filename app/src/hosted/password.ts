// Hosted passwords: PBKDF2-SHA256 through WebCrypto (crypto.subtle), the one password hash that runs the same on Node
// and on Workers. Per-user 16-byte random salt, 256-bit output, constant-time compare.
//
// Workers in production refuse PBKDF2 iteration counts above 100,000 (NotSupportedError "iteration counts above
// 100000 are not supported", seen on a live Worker 29 Nov 2026), so one 600,000-iteration call can't run there. The
// cost is chained instead: PBKDF2_ROUNDS calls at 100,000 iterations each, every round keyed by the previous round's
// output and salted with sha256(salt || round). 6 x 100,000 is the same work as OWASP's 600,000 for PBKDF2-SHA256, and
// no single call goes over the limit. On Workers the hashing runs inside AccountsDO (worker/accounts.ts).
//
// Stored format (password_credentials.hash): "pbkdf2c-sha256$<rounds>x<iterations>$<base64>", the salt in its own
// column. The params live in the hash string, so the cost can be raised later: a sign-in with older params is rehashed.
// The first format (hash = bare base64, params = JSON, one call) still verifies wherever the runtime allows its count.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** The most iterations one deriveBits call may ask for (the Workers limit). */
export const PBKDF2_MAX_ITERATIONS_PER_CALL = 100_000;
export const PBKDF2_ROUNDS = 6;
/** Per round. */
export const PBKDF2_ITERATIONS = PBKDF2_MAX_ITERATIONS_PER_CALL;
/** Total work: rounds x iterations (600,000). */
export const PBKDF2_COST = PBKDF2_ROUNDS * PBKDF2_ITERATIONS;
const SALT_BYTES = 16;
const BITS = 256;
const ALG = 'pbkdf2c-sha256';
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 256;

/** The first format's params (JSON in the params column): one PBKDF2 call. */
export interface LegacyParams { alg: 'pbkdf2-sha256'; iterations: number; bits: number }
export interface PasswordParams { alg: typeof ALG; rounds: number; iterations: number; bits: number }
export interface PasswordRecord { hash: string; salt: string; params: string }

export const CURRENT_PARAMS: PasswordParams = { alg: ALG, rounds: PBKDF2_ROUNDS, iterations: PBKDF2_ITERATIONS, bits: BITS };

type Chain = Pick<PasswordParams, 'rounds' | 'iterations' | 'bits'>;

async function pbkdf2(key: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, iterations: number, bits: number): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey('raw', key, 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, k, bits));
}

const utf8 = (s: string): Uint8Array<ArrayBuffer> => new Uint8Array(new TextEncoder().encode(s));

/** Round r's salt: sha256(salt || r), so no two rounds share one. */
const roundSalt = (salt: Uint8Array, r: number) => new Uint8Array(createHash('sha256').update(salt).update(Uint8Array.of(r)).digest());

async function deriveChained(password: string, salt: Uint8Array, p: Chain): Promise<Buffer> {
  if (!(p.iterations > 0 && p.iterations <= PBKDF2_MAX_ITERATIONS_PER_CALL) || !(p.rounds >= 1 && p.rounds <= 64)) throw new Error('Bad password hash params.');
  let key = utf8(password);
  for (let r = 1; r <= p.rounds; r++) key = await pbkdf2(key, roundSalt(salt, r), p.iterations, p.bits);
  return Buffer.from(key);
}

const format = (p: Chain, hash: Buffer) => `${ALG}$${p.rounds}x${p.iterations}$${hash.toString('base64')}`;

/** The params and the hash bytes of a stored record, in either format. */
function parse(rec: PasswordRecord): { chain: Chain; want: Buffer } | { legacy: LegacyParams; want: Buffer } {
  const m = /^pbkdf2c-sha256\$(\d+)x(\d+)\$([A-Za-z0-9+/=]+)$/.exec(rec.hash);
  if (m) {
    const want = Buffer.from(m[3], 'base64');
    return { chain: { rounds: Number(m[1]), iterations: Number(m[2]), bits: want.length * 8 }, want };
  }
  const legacy = JSON.parse(rec.params) as LegacyParams;
  if (legacy.alg !== 'pbkdf2-sha256') throw new Error(`Unknown password hash: ${String(legacy.alg)}`);
  return { legacy, want: Buffer.from(rec.hash, 'base64') };
}

export async function hashPassword(password: string, params: Chain = CURRENT_PARAMS): Promise<PasswordRecord> {
  const salt = new Uint8Array(randomBytes(SALT_BYTES));
  const hash = await deriveChained(password, salt, params);
  return { hash: format(params, hash), salt: Buffer.from(salt).toString('base64'), params: JSON.stringify({ alg: ALG, ...params }) };
}

/** Constant-time check, either format. A first-format count this runtime refuses counts as no match (logged). */
export async function verifyPassword(password: string, rec: PasswordRecord): Promise<boolean> {
  const p = parse(rec);
  const salt: Uint8Array<ArrayBuffer> = new Uint8Array(Buffer.from(rec.salt, 'base64'));
  let got: Buffer;
  if ('chain' in p) {
    got = await deriveChained(password, salt, p.chain);
  } else {
    try {
      got = Buffer.from(await pbkdf2(utf8(password), salt, p.legacy.iterations, p.want.length * 8));
    } catch (e) {
      console.error('carrybrain: this runtime cannot check a first-format password hash', (e as Error).message);
      return false;
    }
  }
  return got.length === p.want.length && timingSafeEqual(got, p.want);
}

/** True for the first format, or less work than today's (rehash it after a good sign-in). */
export function needsRehash(rec: PasswordRecord): boolean {
  const p = parse(rec);
  if (!('chain' in p)) return true;
  return p.chain.rounds * p.chain.iterations < PBKDF2_COST || p.chain.bits < BITS;
}

/**
 * A record no password matches, at today's cost. Unknown emails and OAuth-only accounts are checked against it, so a
 * sign-in takes the same time whether or not the account exists.
 */
export const DUMMY_RECORD: PasswordRecord = {
  hash: format(CURRENT_PARAMS, Buffer.alloc(BITS / 8)), salt: Buffer.alloc(SALT_BYTES, 7).toString('base64'), params: JSON.stringify(CURRENT_PARAMS),
};

/**
 * Very common passwords of 10+ characters (shorter ones already fail the length rule). Lower-cased compare.
 * From the public top-password lists; kept small on purpose.
 */
const COMMON = new Set([
  '1234567890', '0123456789', '0987654321', '9876543210', '1111111111', '0000000000', '1234512345', '1122334455',
  '123456789a', 'a123456789', '1234567890a', '12345678910', '123123123123', '1q2w3e4r5t', '1q2w3e4r5t6y', 'q1w2e3r4t5',
  'qwertyuiop', 'qwerty1234', 'qwerty12345', 'qwerty123456', '1qaz2wsx3edc', 'zaq12wsxcde3', 'asdfghjkl1', 'asdfghjkl;',
  'zxcvbnm123', 'qazwsxedc123', 'password12', 'password123', 'password1234', 'password12345', 'password!1', 'password01',
  'passw0rd123', 'p@ssw0rd123', 'p@ssword123', 'password2024', 'password2025', 'password2026', 'passwordpassword',
  'iloveyou12', 'iloveyou123', 'iloveyou1234', 'princess123', 'sunshine123', 'football123', 'baseball123', 'basketball',
  'basketball1', 'superman123', 'starwars123', 'pokemon1234', 'liverpool1', 'chelsea123', 'arsenal123', 'manchester',
  'michael123', 'jennifer123', 'charlie123', 'jordan2323', 'welcome123', 'welcome1234', 'letmein123', 'letmein1234',
  'trustno1234', 'monkey12345', 'dragon12345', 'master12345', 'shadow12345', 'computer123', 'internet123', 'whatever123',
  'abcdefghij', 'abcdefghijk', 'abcd123456', 'abc1234567', 'abcdef123456', 'administrator', 'admin12345', 'admin123456',
  'changeme123', 'qwertyqwerty', 'asdfasdfasdf', 'aaaaaaaaaa', 'carrybrain', 'carrybrain1', 'carrybrain123',
  'correcthorsebatterystaple', 'thequickbrownfox', 'helloworld', 'helloworld1', 'helloworld123', 'iloveyouforever',
]);

export type PasswordProblem = 'password_too_short' | 'password_too_long' | 'password_common' | 'password_is_email';

/** Why a new password is refused, or null. Length counts characters (code points), not bytes. */
export function passwordProblem(password: unknown, email?: string): { code: PasswordProblem; message: string } | null {
  if (typeof password !== 'string' || [...password].length < PASSWORD_MIN) {
    return { code: 'password_too_short', message: `Use at least ${PASSWORD_MIN} characters.` };
  }
  if ([...password].length > PASSWORD_MAX) return { code: 'password_too_long', message: `Use at most ${PASSWORD_MAX} characters.` };
  const low = password.toLowerCase();
  if (COMMON.has(low) || /^(.)\1+$/.test(password)) {
    return { code: 'password_common', message: 'That password is one of the most common ones. Pick another.' };
  }
  if (email && (low === email.toLowerCase() || low === email.toLowerCase().split('@')[0])) {
    return { code: 'password_is_email', message: 'Don\'t use your email address as the password.' };
  }
  return null;
}
