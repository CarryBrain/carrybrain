// The hosted user directory: users, sign-in identities, password hashes, email tokens, the audit log and the
// sign-in attempt log. One code path on an AsyncSql (src/sql.ts): D1 on Workers, DATA_DIR/accounts.sqlite on Node.

import { randomBytes } from 'node:crypto';
import type { AsyncSql } from '../sql.js';
import type { PasswordRecord } from './password.js';

export type Provider = 'password' | 'google' | 'github';

export interface UserRow {
  id: string;
  email: string;
  email_verified_at: string | null;
  created_at: string;
  disabled_at: string | null;
  brain_id: string | null;
  session_epoch: number;
}

export const newUserId = () => `u-${randomBytes(12).toString('hex')}`;

/**
 * Lower-cased and trimmed, or null if it doesn't look like an email address. A non-ASCII character that lower-cases
 * to ASCII (the Kelvin sign K -> k) is refused: otherwise "\u212Aim@x.com" from a provider would become kim@x.com.
 */
export function normalizeEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  if ([...v].some((c) => c.charCodeAt(0) > 0x7f && /^[\x00-\x7f]+$/.test(c.toLowerCase()))) return null;
  const e = v.trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@"<>(),;:\\]+@[^\s@"<>(),;:\\]+\.[a-z0-9-]{2,}$/.test(e)) return null;
  return e;
}

export class AccountStore {
  constructor(readonly db: AsyncSql, private readonly now: () => number = Date.now) {}

  private iso(ms = this.now()) { return new Date(ms).toISOString(); }

  // ---------------------------------------------------------------- users

  userById(id: string) { return this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', id); }
  userByEmail(email: string) { return this.db.get<UserRow>('SELECT * FROM users WHERE email = ?', email); }
  userByBrainId(brainId: string) { return this.db.get<UserRow>('SELECT * FROM users WHERE brain_id = ?', brainId); }

  /**
   * Users that count toward MAX_USERS: verified ones only. An unverified sign-up takes no seat (made-up sign-ups can't
   * fill the beta); the cap is checked again when an email gets verified (accounts.ts).
   */
  async seatCount(): Promise<number> {
    const r = await this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE email_verified_at IS NOT NULL');
    return Number(r?.n ?? 0);
  }

  async createUser(email: string, verified: boolean): Promise<UserRow> {
    const id = newUserId();
    const at = this.iso();
    await this.db.run('INSERT INTO users (id, email, email_verified_at, created_at) VALUES (?, ?, ?, ?)', id, email, verified ? at : null, at);
    return (await this.userById(id))!;
  }

  async markVerified(userId: string): Promise<void> {
    await this.db.run('UPDATE users SET email_verified_at = ? WHERE id = ? AND email_verified_at IS NULL', this.iso(), userId);
  }

  /** Sets the brain id once (it never changes after). false if another user already holds it (UNIQUE). */
  async setBrainId(userId: string, brainId: string): Promise<boolean> {
    try {
      const r = await this.db.run('UPDATE users SET brain_id = ? WHERE id = ? AND brain_id IS NULL', brainId, userId);
      return r.changes === 1;
    } catch { return false; }
  }

  async bumpEpoch(userId: string): Promise<void> {
    await this.db.run('UPDATE users SET session_epoch = session_epoch + 1 WHERE id = ?', userId);
  }

  /** Every provisioned brain (the nightly backup's list). Disabled users are still backed up. */
  async brainIds(): Promise<string[]> {
    return (await this.db.all<{ brain_id: string }>('SELECT brain_id FROM users WHERE brain_id IS NOT NULL ORDER BY brain_id')).map((r) => r.brain_id);
  }

  /** Deletes every directory row of one user (the audit trail too), then logs the deletion under the bare id. */
  async deleteUser(userId: string): Promise<void> {
    await this.db.batch([
      ['DELETE FROM legacy_tokens WHERE brain_id = (SELECT brain_id FROM users WHERE id = ?)', userId],
      // Codes this account approved but no CLI collected yet: gone too, so none can make a key in a brain id given
      // out again later (the founder's "me" goes to the next founder account).
      ['DELETE FROM device_codes WHERE brain_id = (SELECT brain_id FROM users WHERE id = ?)', userId],
      ['DELETE FROM identities WHERE user_id = ?', userId],
      ['DELETE FROM password_credentials WHERE user_id = ?', userId],
      ['DELETE FROM email_tokens WHERE user_id = ?', userId],
      ['DELETE FROM audit WHERE user_id = ?', userId],
      ['DELETE FROM users WHERE id = ?', userId],
      ['INSERT INTO audit (user_id, action, at) VALUES (?, ?, ?)', userId, 'account_deleted', this.iso()],
    ]);
  }

  /**
   * Unverified sign-ups whose last verify link went out over 7 days ago (or never, for a sign-up older than that), with
   * everything they own (they never had a brain). A resend refreshes the time, so a pending user who just asked for a
   * new link is kept.
   */
  async pruneUnverified(): Promise<void> {
    const cutoff = this.iso(this.now() - 7 * 86_400_000);
    const sub = 'SELECT id FROM users u WHERE u.email_verified_at IS NULL AND u.brain_id IS NULL AND u.created_at < ? AND NOT EXISTS ' +
      "(SELECT 1 FROM email_tokens t WHERE t.user_id = u.id AND t.purpose = 'verify' AND t.created_at >= ?)";
    await this.db.batch([
      [`DELETE FROM identities WHERE user_id IN (${sub})`, cutoff, cutoff],
      [`DELETE FROM password_credentials WHERE user_id IN (${sub})`, cutoff, cutoff],
      // Safe before the users: the users picked have no verify link since the cutoff, so this can't change the pick.
      [`DELETE FROM email_tokens WHERE user_id IN (${sub})`, cutoff, cutoff],
      [`DELETE FROM audit WHERE user_id IN (${sub})`, cutoff, cutoff],
      [`DELETE FROM users WHERE id IN (${sub})`, cutoff, cutoff],
    ]);
  }

  /**
   * Google/GitHub proved the inbox of an account still waiting for its verify link: whatever a sign-up left (its
   * pending password on the links, any password, the links themselves) is dropped, every session ends, and the email
   * is verified. The caller links the identity.
   */
  async takeOverUnverified(userId: string): Promise<void> {
    await this.db.batch([
      ['DELETE FROM password_credentials WHERE user_id = ?', userId],
      ["DELETE FROM identities WHERE user_id = ? AND provider = 'password'", userId],
      ['DELETE FROM email_tokens WHERE user_id = ?', userId],
      ['UPDATE users SET session_epoch = session_epoch + 1, email_verified_at = ? WHERE id = ? AND email_verified_at IS NULL', this.iso(), userId],
    ]);
  }

  // ---------------------------------------------------------------- the founder's self-host tokens

  /** Records the sha256 of the brain's self-host-era (unsigned) agent tokens, so the front can accept exactly those. */
  async addLegacyTokens(brainId: string, tokenHashes: string[]): Promise<void> {
    if (!tokenHashes.length) return;
    const at = this.iso();
    await this.db.batch(tokenHashes.map((h): [string, ...unknown[]] => ['INSERT OR IGNORE INTO legacy_tokens (token_hash, brain_id, created_at) VALUES (?, ?, ?)', h, brainId, at]));
  }

  /** The brain a recorded self-host token belongs to, or undefined. */
  async legacyTokenBrain(tokenHash: string): Promise<string | undefined> {
    return (await this.db.get<{ brain_id: string }>('SELECT brain_id FROM legacy_tokens WHERE token_hash = ?', tokenHash))?.brain_id;
  }

  // ---------------------------------------------------------------- identities and passwords

  async identityUser(provider: Provider, providerUserId: string): Promise<UserRow | undefined> {
    return this.db.get<UserRow>(
      'SELECT u.* FROM identities i JOIN users u ON u.id = i.user_id WHERE i.provider = ? AND i.provider_user_id = ?', provider, providerUserId);
  }

  async addIdentity(userId: string, provider: Provider, providerUserId: string, email: string | null): Promise<void> {
    await this.db.run('INSERT OR IGNORE INTO identities (provider, provider_user_id, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)',
      provider, providerUserId, userId, email, this.iso());
  }

  async providers(userId: string): Promise<Provider[]> {
    return (await this.db.all<{ provider: Provider }>('SELECT DISTINCT provider FROM identities WHERE user_id = ? ORDER BY provider', userId)).map((r) => r.provider);
  }

  credential(userId: string) {
    return this.db.get<PasswordRecord>('SELECT hash, salt, params FROM password_credentials WHERE user_id = ?', userId);
  }

  async setCredential(userId: string, rec: PasswordRecord): Promise<void> {
    await this.db.batch([
      ['INSERT INTO password_credentials (user_id, hash, salt, params, updated_at) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT(user_id) DO UPDATE SET hash = excluded.hash, salt = excluded.salt, params = excluded.params, updated_at = excluded.updated_at',
      userId, rec.hash, rec.salt, rec.params, this.iso()],
      ['INSERT OR IGNORE INTO identities (provider, provider_user_id, user_id, email, created_at) VALUES (?, ?, ?, NULL, ?)', 'password', userId, userId, this.iso()],
    ]);
  }

  // ---------------------------------------------------------------- email tokens (only the sha256 is stored)

  /** pending: a verify link's sign-up password, which becomes the account's only when that link is used (accounts.ts verify). */
  async addEmailToken(tokenHash: string, purpose: 'verify' | 'reset', userId: string, ttlMs: number, pending?: PasswordRecord): Promise<void> {
    const now = this.now();
    await this.db.run('INSERT INTO email_tokens (token_hash, purpose, user_id, created_at, expires_at, pending_credential) VALUES (?, ?, ?, ?, ?, ?)',
      tokenHash, purpose, userId, this.iso(now), this.iso(now + ttlMs), pending ? JSON.stringify(pending) : null);
  }

  /** A token's row without using it (whose it is, and the password it carries), or undefined. */
  async emailToken(tokenHash: string, purpose: 'verify' | 'reset'): Promise<{ userId: string; usable: boolean; pending?: PasswordRecord } | undefined> {
    const r = await this.db.get<{ user_id: string; used_at: string | null; expires_at: string; pending_credential: string | null }>(
      'SELECT user_id, used_at, expires_at, pending_credential FROM email_tokens WHERE token_hash = ? AND purpose = ?', tokenHash, purpose);
    if (!r) return undefined;
    return { userId: r.user_id, usable: !r.used_at && r.expires_at > this.iso(), pending: r.pending_credential ? JSON.parse(r.pending_credential) as PasswordRecord : undefined };
  }

  /**
   * Swaps the password on the user's newest unused verify link (a second sign-up from the same browser within the
   * minute, when no new link goes out). The caller checked that this browser chose the password it replaces.
   */
  async replaceLatestPending(userId: string, rec: PasswordRecord): Promise<boolean> {
    const r = await this.db.run(
      "UPDATE email_tokens SET pending_credential = ? WHERE token_hash = (SELECT token_hash FROM email_tokens WHERE user_id = ? AND purpose = 'verify' AND used_at IS NULL AND pending_credential IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1)",
      JSON.stringify(rec), userId);
    return r.changes === 1;
  }

  /** The password of the user's newest sign-up (the newest verify link that carries one), or undefined. */
  async latestPending(userId: string): Promise<PasswordRecord | undefined> {
    const r = await this.db.get<{ pending_credential: string }>(
      "SELECT pending_credential FROM email_tokens WHERE user_id = ? AND purpose = 'verify' AND pending_credential IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1", userId);
    return r ? JSON.parse(r.pending_credential) as PasswordRecord : undefined;
  }

  /** Email tokens of this kind sent to the user since `sinceMs` (the per-user email budget). */
  async emailTokensSince(userId: string, purpose: 'verify' | 'reset', sinceMs: number): Promise<number> {
    const r = await this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM email_tokens WHERE user_id = ? AND purpose = ? AND created_at > ?', userId, purpose, this.iso(sinceMs));
    return Number(r?.n ?? 0);
  }

  /**
   * Uses a token once: marks it used in the same statement that checks it is unused and unexpired, so two requests
   * can't both use it. The user id, or why not.
   */
  async useEmailToken(tokenHash: string, purpose: 'verify' | 'reset'): Promise<{ userId: string } | { problem: 'link_invalid' | 'link_expired' | 'link_used' }> {
    const now = this.iso();
    const row = await this.db.get<{ user_id: string }>(
      'UPDATE email_tokens SET used_at = ? WHERE token_hash = ? AND purpose = ? AND used_at IS NULL AND expires_at > ? RETURNING user_id', now, tokenHash, purpose, now);
    if (row) return { userId: row.user_id };
    const t = await this.db.get<{ used_at: string | null; expires_at: string }>('SELECT used_at, expires_at FROM email_tokens WHERE token_hash = ? AND purpose = ?', tokenHash, purpose);
    if (!t) return { problem: 'link_invalid' };
    return { problem: t.used_at ? 'link_used' : 'link_expired' };
  }

  /** Every unused token of this kind for the user stops working (after a reset, the other reset links die). */
  async spendEmailTokens(userId: string, purpose: 'verify' | 'reset'): Promise<void> {
    await this.db.run('UPDATE email_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL', this.iso(), userId, purpose);
  }

  // ---------------------------------------------------------------- audit and attempts

  async audit(userId: string | null, action: string, detail?: Record<string, unknown>): Promise<void> {
    await this.db.run('INSERT INTO audit (user_id, action, at, detail) VALUES (?, ?, ?, ?)', userId, action, this.iso(), detail ? JSON.stringify(detail) : null);
  }

  /** Attempt times (ms) for a key since `sinceMs`, oldest first. */
  async attempts(key: string, sinceMs: number): Promise<number[]> {
    return (await this.db.all<{ at: number }>('SELECT at FROM auth_attempts WHERE key = ? AND at > ? ORDER BY at', key, sinceMs)).map((r) => Number(r.at));
  }

  async addAttempts(keys: string[], at = this.now()): Promise<void> {
    await this.db.batch(keys.map((k): [string, ...unknown[]] => ['INSERT INTO auth_attempts (key, at) VALUES (?, ?)', k, at]));
  }

  async clearAttempts(keys: string[]): Promise<void> {
    await this.db.batch(keys.map((k): [string, ...unknown[]] => ['DELETE FROM auth_attempts WHERE key = ?', k]));
  }

  /** Drops attempts older than a day (each sign-in calls this; the index keeps it cheap). */
  async pruneAttempts(): Promise<void> {
    await this.db.run('DELETE FROM auth_attempts WHERE at < ?', this.now() - 86_400_000);
  }
}
