// Hosted mode on Node (CARRYBRAIN_MODE=hosted with `carrybrain serve` or Docker). The same account code as Workers,
// on DATA_DIR/accounts.sqlite (src/migrations.ts "accounts"), and one brain file per user as in self-host.
// Secrets come from the environment; SESSION_SECRET and TOKEN_SIGNING_KEY, if unset, are made once and kept in
// index.sqlite (meta), like the self-host session secret.

import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { openDb } from '../db.js';
import { asyncSql } from '../sql.js';
import { createHandler, readJson, requireHttps, securityHeaders, withHeaders, type AppHandler } from '../app.js';
import type { RestoreService } from '../restore.js';
import { trustedSessionAuth } from '../auth.js';
import { HOSTED_LIMITS } from '../brain.js';
import { SELF_HOST_USER, newSignedToken } from '../tokens.js';
import type { Tenancy } from '../tenancy.js';
import { Accounts, TokenBucket, hostedConfigFromEnv, type BrainProvisioner, type HostedConfig } from './accounts.js';
import { AccountStore } from './store.js';
import { NO_MAILER, mailerFromEnv, type Mailer } from './mailer.js';
import { forBrain, hostedFront, turnstileCsp } from './front.js';
import { DeviceFlow, isDevicePath, tenancyMint } from '../device.js';
import { HttpError } from '../errors.js';
import { PUBLISHED_CLI } from '../snippets.js';

export interface NodeHostedOptions {
  publicUrl: string;
  env?: Record<string, string | undefined>;
  /** Tests: a MemoryMailer. Default: Emailit with EMAILIT_API_KEY, Resend with RESEND_API_KEY, else the log mailer (dev). */
  mailer?: Mailer;
  fetch?: typeof fetch;
  now?: () => number;
  cliCommand?: string;
  restore?: RestoreService;
  /** Tests: override parts of the config (oauth clients, maxUsers, founderEmail). */
  config?: Partial<HostedConfig>;
}

function metaSecret(tenancy: Tenancy, key: string): string {
  let v = tenancy.getMeta(key);
  if (!v) { v = randomBytes(32).toString('hex'); tenancy.setMeta(key, v); }
  return v;
}

export interface NodeHosted { handler: AppHandler; accounts: Accounts; store: AccountStore; device: DeviceFlow }

export function createNodeHosted(tenancy: Tenancy, opts: NodeHostedOptions): NodeHosted {
  const env = { ...(opts.env ?? process.env) };
  env.SESSION_SECRET ||= metaSecret(tenancy, 'hosted_session_secret');
  env.TOKEN_SIGNING_KEY ||= metaSecret(tenancy, 'hosted_token_signing_key');
  // As on Workers: the log mailer only with MAILER=dev. Without a mailer, password sign-up, resend and forgot are off.
  const mailer = opts.mailer ?? mailerFromEnv(env);
  if (!mailer) console.warn('carrybrain: hosted without EMAILIT_API_KEY or RESEND_API_KEY: password sign-up and reset are off (Google/GitHub still work).');
  else if (!opts.mailer && env.MAILER === 'dev' && !env.RESEND_API_KEY && !env.EMAILIT_API_KEY) console.warn('carrybrain: MAILER=dev: emails (with their links) are printed to the log. Never in production.');
  const cfg: HostedConfig = { ...hostedConfigFromEnv(env, opts.publicUrl, !!mailer), ...opts.config };

  const key = cfg.tokenSigningKey;
  tenancy.tokenFactory = (brainId) => newSignedToken(brainId, key);
  tenancy.limits = HOSTED_LIMITS;
  tenancy.unlimited.add(SELF_HOST_USER); // the founder's brain has no beta caps

  const store = new AccountStore(asyncSql(openDb(join(tenancy.dataDir, 'accounts.sqlite'), 'accounts')), opts.now);
  const brains: BrainProvisioner = {
    async provision(brainId) { tenancy.openBrain(brainId); },
    async destroy(brainId) { tenancy.deleteBrain(brainId); },
    async liveTokenHashes(brainId) {
      return (tenancy.openBrain(brainId).db.prepare('SELECT token_hash FROM agents WHERE revoked_at IS NULL').all() as Array<{ token_hash: string }>).map((r) => r.token_hash);
    },
  };
  // One password-hash budget for the process (it must outlive a request).
  const hashGate = new TokenBucket(cfg.hashesPerSecond, cfg.hashesPerSecond * 2, opts.now);
  const accounts = new Accounts(cfg, { store, mailer: mailer ?? NO_MAILER, brains, fetch: opts.fetch, now: opts.now, hashGate });

  // The CLI's device sign-in (src/device.ts): codes in the directory, found without knowing the brain. The front
  // answers /agent/device/*; the brains answer /api/device/* for their signed-in owner. An approved code makes its
  // agent only while the approver's account is still enabled and verified.
  const toBrain = tenancyMint(tenancy);
  const device = new DeviceFlow(store.db, {
    key: cfg.sessionSecret, publicUrl: cfg.publicUrl, now: opts.now,
    mint: async (brainId, input) => {
      const u = await store.userByBrainId(brainId);
      if (!u || u.disabled_at || !u.email_verified_at) throw new HttpError(403, "That account can't connect agents now.", {}, 'access_denied');
      return toBrain(brainId, input);
    },
  });

  // One brain handler per brain id: each trusts the front's session header for its own brain only.
  const handlers = new Map<string, AppHandler>();
  const brainHandler = (brainId: string) => {
    let h = handlers.get(brainId);
    if (!h) {
      h = createHandler(
        { mode: 'hosted', publicUrl: cfg.publicUrl, adminPassword: undefined, loopback: false },
        { tenancy, sessionSecret: cfg.sessionSecret, uiAuth: trustedSessionAuth(brainId), cliCommand: opts.cliCommand ?? PUBLISHED_CLI, restore: opts.restore, device },
      );
      handlers.set(brainId, h);
    }
    return h;
  };
  const anyHandler = createHandler(
    { mode: 'hosted', publicUrl: cfg.publicUrl, adminPassword: undefined, loopback: false },
    { tenancy, sessionSecret: cfg.sessionSecret, cliCommand: opts.cliCommand ?? PUBLISHED_CLI, restore: opts.restore },
  );

  const handler: AppHandler = async (req, info) => {
    const url = new URL(req.url);
    const headers = turnstileCsp(securityHeaders(cfg.publicUrl, info.scheme), !!cfg.turnstile);
    const insecure = requireHttps(req.method, url.pathname + url.search, cfg.publicUrl, info.scheme);
    if (insecure) return withHeaders(insecure, headers);
    if (isDevicePath(url.pathname)) return withHeaders((await device.handleAgent(req, url.pathname, info.clientIp, (q, max) => readJson(q, max)))!, headers);
    const d = await hostedFront(req, url, accounts.sessions);
    if (d.kind === 'accounts') return withHeaders(await accounts.handle(req, info), headers);
    if (d.kind === 'refuse') return withHeaders(d.response, headers);
    if (d.kind === 'pass') return anyHandler(req, info);
    const res = await brainHandler(d.brainId)(forBrain(req, d), info);
    if (d.renew) res.headers.append('Set-Cookie', d.renew);
    return res;
  };
  return { handler, accounts, store, device };
}
