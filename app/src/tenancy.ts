// Node tenant boundary. DATA_DIR/index.sqlite maps tokens to users; each user has their own
// brain file at DATA_DIR/brains/<userId>.sqlite. Self-host uses the single user "me".
// The Workers build has its own Tenancy (worker/index.ts): one Durable Object per user, no index.

import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { openDb, tryChmod, type DB } from './db.js';
import { Brain, type AgentKind, type AgentRow, type BrainLimits, type Scope } from './brain.js';
import { RulesJudge, type Judge } from './judge.js';
import { TOKEN, USER_ID, newToken, sha256 } from './tokens.js';
import type { AgentInput, TenancyLike } from './app.js';
import { HttpError } from './errors.js';
import {
  TOMBSTONE_KINDS, agentSecurity, backfillTombstones, resolveTombstones, revokedInLogEntry, scopeTombstone,
  type AgentSecurity, type Tombstone, type TombstoneKind,
} from './restore.js';

export { SELF_HOST_USER, sha256 } from './tokens.js';

export class Tenancy implements TenancyLike {
  readonly index: DB;
  private brains = new Map<string, Brain>();
  /** Hosted: makes signed tokens (src/tokens.ts newSignedToken). Default: self-host tokens, as before. */
  tokenFactory: (userId: string) => string = newToken;
  /** Hosted: the beta caps on every brain opened (src/brain.ts), except the ids in `unlimited`. Default: none. */
  limits?: BrainLimits;
  /** Hosted: brains without the beta caps (the founder's "me", src/hosted/node.ts). */
  unlimited = new Set<string>();

  /** judge: the save judge every brain uses. Default is the offline rules (spec section 4). */
  constructor(readonly dataDir: string, readonly judge: Judge = new RulesJudge()) {
    // Owner-only (700), also for directories made before this check.
    mkdirSync(join(dataDir, 'brains'), { recursive: true, mode: 0o700 });
    tryChmod(dataDir, 0o700);
    tryChmod(join(dataDir, 'brains'), 0o700);
    this.index = openDb(join(dataDir, 'index.sqlite'), 'index');
    this.backfillTombstones();
  }

  // ---------------------------------------------------------------- security tombstones (src/restore.ts)

  /**
   * Appends one tombstone to index.sqlite, outside every brain file, so no restore rewinds it. Called before the brain
   * row changes: if it throws, the revoke or scope change fails and nothing is changed. Tests replace it.
   */
  recordTombstone(userId: string, tokenHash: string, kind: TombstoneKind, at: string): void {
    if (!TOMBSTONE_KINDS.includes(kind)) throw new Error(`Unknown tombstone kind: ${kind}`);
    this.index.prepare('INSERT INTO security_tombstones (user_id, token_hash, kind, at) VALUES (?, ?, ?, ?)').run(userId, tokenHash, kind, at);
  }

  /** This user's tombstones, oldest first (append order). */
  tombstones(userId: string): Tombstone[] {
    return this.index.prepare('SELECT token_hash, kind, at FROM security_tombstones WHERE user_id = ? ORDER BY id').all(userId) as Tombstone[];
  }

  /**
   * Once, on the first run with the tombstone log: a tombstone for every agent revoked or read-only right now, and for
   * every token a restore log entry recorded as revoked, so existing state is covered from the start.
   */
  private backfillTombstones(): void {
    if (this.getMeta('security_tombstones_backfilled')) return;
    const at = new Date().toISOString();
    const rows: Array<{ userId: string; t: Tombstone }> = [];
    for (const userId of this.userIds()) {
      const current: AgentSecurity[] = existsSync(this.brainFile(userId)) ? agentSecurity(this.openBrain(userId).db) : [];
      const history: string[] = [];
      for (const r of this.index.prepare('SELECT agents FROM restore_log WHERE user_id = ?').all(userId) as Array<{ agents: string | null }>) {
        history.push(...revokedInLogEntry(null, r.agents ? JSON.parse(r.agents) as AgentSecurity[] : null));
      }
      history.push(...(this.index.prepare('SELECT token_hash FROM tokens WHERE user_id = ? AND revoked_at IS NOT NULL').pluck().all(userId) as string[]));
      for (const t of backfillTombstones(current, history, at)) rows.push({ userId, t });
    }
    this.index.transaction(() => {
      for (const { userId, t } of rows) this.recordTombstone(userId, t.token_hash, t.kind, t.at);
      this.setMeta('security_tombstones_backfilled', at);
    })();
  }

  /** Opens (and caches) one user's brain. All brain logic takes this Brain, never a global db. */
  openBrain(userId: string): Brain {
    if (!USER_ID.test(userId)) throw new Error(`Invalid user id: ${userId}`);
    let brain = this.brains.get(userId);
    if (!brain) {
      this.index
        .prepare('INSERT OR IGNORE INTO users (id, created_at) VALUES (?, ?)')
        .run(userId, new Date().toISOString());
      brain = new Brain(openDb(this.brainFile(userId), 'brain'), userId, this.judge);
      if (this.limits && !this.unlimited.has(userId)) brain.limits = this.limits;
      this.brains.set(userId, brain);
    }
    return brain;
  }

  /** Creates an agent and its token. The token is returned once and only its hash is stored. */
  createAgent(userId: string, input: AgentInput): { agent: AgentRow; token: string } {
    const brain = this.openBrain(userId);
    const token = this.tokenFactory(userId);
    const hash = sha256(token);
    const agent = brain.insertAgent(input.name, input.kind, input.scope ?? 'write', hash, { canMint: input.canMint, parentId: input.parentId });
    this.index
      .prepare('INSERT INTO tokens (token_hash, user_id, agent_id, created_at) VALUES (?, ?, ?, ?)')
      .run(hash, userId, agent.id, agent.created_at);
    return { agent, token };
  }

  /**
   * Revokes an agent: the tombstone first (if that fails, so does the revoke), then the brain row and the index. A
   * carrybrain login key (spec 6.21) takes the keys it made with it, on every path (Connect page, agent revoke, the
   * CLI), each with its own tombstone. Run again on a revoked login key, it revokes any child still live.
   */
  revokeAgent(userId: string, agentId: number): AgentRow {
    const brain = this.openBrain(userId);
    const before = brain.getAgent(agentId);
    if (!before) return brain.revokeAgent(agentId); // the brain's 404
    this.recordTombstone(userId, before.token_hash, 'revoked', before.revoked_at ?? brain.now());
    const agent = brain.revokeAgent(agentId);
    this.index
      // By hash, not agent id: after a restore, a new agent can get the id of one the restore took away.
      .prepare('UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND token_hash = ? AND revoked_at IS NULL')
      .run(agent.revoked_at, userId, agent.token_hash);
    for (const c of brain.childAgents(agentId)) this.revokeAgent(userId, c.id);
    return agent;
  }

  /**
   * Renames an agent or changes its scope. A scope change writes its tombstone first (read: read_only, write:
   * write_granted); if that fails, nothing is changed.
   */
  updateAgent(userId: string, agentId: number, patch: { name?: string; scope?: Scope }): AgentRow {
    const brain = this.openBrain(userId);
    const before = brain.getAgent(agentId);
    if (!before) return brain.updateAgent(agentId, patch); // the brain's 404
    if (patch.scope !== undefined) {
      if (patch.scope !== 'read' && patch.scope !== 'write') throw new HttpError(400, 'scope must be read or write');
      this.recordTombstone(userId, before.token_hash, scopeTombstone(patch.scope), brain.now());
    }
    return brain.updateAgent(agentId, patch);
  }

  /** Token -> (user, brain, agent). The user id inside the token routes without a scan. */
  authenticate(token: string | undefined | null): { userId: string; brain: Brain; agent: AgentRow } | null {
    if (!token) return null;
    const m = TOKEN.exec(token.trim());
    if (!m) return null;
    const hash = sha256(token.trim());
    const row = this.index
      .prepare('SELECT user_id, agent_id FROM tokens WHERE token_hash = ? AND revoked_at IS NULL')
      .get(hash) as { user_id: string; agent_id: number } | undefined;
    if (!row || row.user_id !== m[1]) return null;
    const brain = this.openBrain(row.user_id);
    const agent = brain.getAgent(row.agent_id);
    if (!agent || agent.revoked_at || agent.token_hash !== hash) return null;
    // Defence in depth: the tombstone log has the last word, even if the brain row looks fine.
    const t = resolveTombstones(this.index.prepare('SELECT token_hash, kind, at FROM security_tombstones WHERE token_hash = ? ORDER BY id').all(hash) as Tombstone[]).get(hash);
    if (t?.revoked) return null;
    brain.touchAgent(agent.id);
    return { userId: row.user_id, brain, agent: t?.scope === 'read' && agent.scope !== 'read' ? { ...agent, scope: 'read' } : agent };
  }

  /** DATA_DIR/brains/<userId>.sqlite */
  brainFile(userId: string): string {
    if (!USER_ID.test(userId)) throw new Error(`Invalid user id: ${userId}`);
    return join(this.dataDir, 'brains', `${userId}.sqlite`);
  }

  /** Every user in the index (self-host: just "me", once its brain was opened). */
  userIds(): string[] {
    return this.index.prepare('SELECT id FROM users ORDER BY id').pluck().all() as string[];
  }

  /**
   * Closes one user's brain file and forgets the cached Brain, after folding the WAL into the main file, so the file
   * can be copied or replaced (src/backup.ts). The next openBrain() opens it again.
   */
  closeBrain(userId: string): void {
    const brain = this.brains.get(userId);
    if (!brain) return;
    this.brains.delete(userId);
    (brain.db as unknown as { pragma(s: string): unknown }).pragma('wal_checkpoint(TRUNCATE)');
    brain.db.close();
  }

  /**
   * Hosted account delete: closes the brain, removes its file (and -wal/-shm), its backups folder and its index rows.
   * The security tombstones stay: that table is append-only and holds only hashes of tokens that were revoked.
   */
  deleteBrain(userId: string): void {
    this.closeBrain(userId);
    for (const f of [this.brainFile(userId), `${this.brainFile(userId)}-wal`, `${this.brainFile(userId)}-shm`]) rmSync(f, { force: true });
    rmSync(join(this.dataDir, 'backups', userId), { recursive: true, force: true });
    this.index.transaction(() => {
      this.index.prepare('DELETE FROM tokens WHERE user_id = ?').run(userId);
      this.index.prepare('DELETE FROM restore_log WHERE user_id = ?').run(userId);
      this.index.prepare('DELETE FROM users WHERE id = ?').run(userId);
    })();
  }

  getMeta(key: string): string | undefined {
    return (this.index.prepare('SELECT value FROM meta WHERE key = ?').pluck().get(key) as string | undefined) ?? undefined;
  }

  setMeta(key: string, value: string): void {
    this.index.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  close(): void {
    for (const b of this.brains.values()) b.db.close();
    this.brains.clear();
    this.index.close();
  }
}
