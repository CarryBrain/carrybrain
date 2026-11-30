// Hosted accounts on Workers (CARRYBRAIN_MODE=hosted). The routes themselves are src/hosted/accounts.ts; this file
// is where they run and what they reach:
//   - AccountsDO runs them. Not for state (that is all in D1, carrybrain-accounts): for CPU. A password check (6 chained
//     PBKDF2 rounds of 100,000 iterations, src/hosted/password.ts) is over the Free plan's 10 ms per Worker request,
//     and a Durable Object request may use up to 30 s. The front picks one of ACCOUNT_SHARDS objects at random, so
//     sign-ins don't queue behind each other. Each object keeps an in-memory token bucket for the hashes
//     (HASHES_PER_SECOND): past it, 429 before any D1 read.
//   - The brain provisioner: BrainDO.provision() on the first verified sign-in, and on account delete BrainDO.destroy(),
//     RestoreLogDO.destroy() and every R2 object under brains/<brainId>/.
//   - The mailer: Emailit (EMAILIT_API_KEY) or Resend (RESEND_API_KEY), from MAIL_FROM, or the log (MAILER=dev, local only). Without either,
//     password sign-up is off and Google/GitHub still work.

import { DurableObject } from 'cloudflare:workers';
import { Accounts, TokenBucket, hostedConfigFromEnv, type BrainProvisioner } from '../src/hosted/accounts.js';
import { AccountStore } from '../src/hosted/store.js';
import { DEFAULT_MAIL_FROM, NO_MAILER, mailerFromEnv as mailerFrom, type Mailer } from '../src/hosted/mailer.js';
import { backupPrefix } from './backups.js';
import { directoryDb } from './d1-sql.js';
import type { Env } from './index.js';

export const ACCOUNT_SHARDS = 8;
export const accountsShard = (n = Math.floor(Math.random() * ACCOUNT_SHARDS)) => `accounts-${n}`;

/** The mailer the env asks for, or null (password sign-up off). */
export function mailerFromEnv(env: Env): Mailer | null {
  return mailerFrom(env as unknown as Record<string, string | undefined>);
}

export async function directoryStore(env: Env): Promise<AccountStore> {
  if (!env.ACCOUNTS_DB) throw new Error('The ACCOUNTS_DB D1 binding is missing.');
  return new AccountStore(await directoryDb(env.ACCOUNTS_DB));
}

/** Deletes every R2 object under brains/<brainId>/ (nightly files and pre-restore copies). */
export async function deleteBackups(bucket: R2Bucket, brainId: string): Promise<number> {
  let n = 0;
  for (;;) {
    const page = await bucket.list({ prefix: backupPrefix(brainId), limit: 1000 });
    if (!page.objects.length) break;
    await bucket.delete(page.objects.map((o) => o.key));
    n += page.objects.length;
    if (!page.truncated) break;
  }
  return n;
}

export function workerBrains(env: Env): BrainProvisioner {
  return {
    async provision(brainId) {
      await env.BRAIN.get(env.BRAIN.idFromName(brainId)).provision(brainId);
    },
    // Every step can run again: a retry after a partial failure finishes the rest (BrainDO.destroy is idempotent).
    async destroy(brainId) {
      await env.BRAIN.get(env.BRAIN.idFromName(brainId)).destroy(brainId);
      await env.RESTORE_LOG.get(env.RESTORE_LOG.idFromName(brainId)).destroy();
      await deleteBackups(env.BACKUPS, brainId);
    },
    async liveTokenHashes(brainId) {
      return env.BRAIN.get(env.BRAIN.idFromName(brainId)).liveTokenHashes(brainId);
    },
  };
}

/** Headers the Worker front sets for AccountsDO (overwritten on every request, so a client can't supply them). */
export const ACCOUNTS_IP_HEADER = 'x-carrybrain-client-ip';
export const ACCOUNTS_SCHEME_HEADER = 'x-carrybrain-scheme';

export class AccountsDO extends DurableObject<Env> {
  /** Tests replace these (the mailer and the outbound fetch to Google/GitHub). */
  mailer?: Mailer;
  fetchImpl?: typeof fetch;
  /** This shard's password-hash budget (in memory: it lives as long as the object). Tests replace it. */
  hashGate?: TokenBucket;

  async fetch(req: Request): Promise<Response> {
    const mailer = this.mailer ?? mailerFromEnv(this.env);
    const cfg = hostedConfigFromEnv(this.env as unknown as Record<string, string | undefined>, this.env.PUBLIC_URL, !!mailer);
    // Made once per object, so it outlives requests. The routes take a slot before any D1 query.
    this.hashGate ??= new TokenBucket(cfg.hashesPerSecond, cfg.hashesPerSecond * 2);
    const accounts = new Accounts(cfg, {
      store: await directoryStore(this.env),
      mailer: mailer ?? NO_MAILER,
      brains: workerBrains(this.env),
      fetch: this.fetchImpl,
      defer: (p) => this.ctx.waitUntil(p),
      hashGate: this.hashGate,
    });
    return accounts.handle(req, {
      clientIp: req.headers.get(ACCOUNTS_IP_HEADER) ?? 'unknown',
      scheme: req.headers.get(ACCOUNTS_SCHEME_HEADER) === 'http' ? 'http' : 'https',
    });
  }
}

export { DEFAULT_MAIL_FROM };
