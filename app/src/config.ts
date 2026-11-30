import { resolve } from 'node:path';

export type Mode = 'self-host' | 'hosted';

export interface Config {
  mode: Mode;
  dataDir: string;
  port: number;
  host: string;
  publicUrl: string; // base for every MCP URL and snippet, in both modes
  adminPassword: string | undefined;
  /** Where the sign-in limiter takes the client IP from. Unset = the socket address. See clientIp() in auth.ts. */
  trustProxy?: TrustProxy;
}

/**
 * TRUST_PROXY=cloudflare: CF-Connecting-IP (firewall the origin to Cloudflare's IP ranges, or it can be spoofed).
 * TRUST_PROXY=1 or proxy: the Nth X-Forwarded-For entry from the right (TRUST_PROXY_HOPS, default 1 = rightmost).
 */
export type TrustProxy = { kind: 'cloudflare' } | { kind: 'proxy'; hops: number };

export function parseTrustProxy(env: NodeJS.ProcessEnv): TrustProxy | undefined {
  const v = (env.TRUST_PROXY ?? '').trim().toLowerCase();
  if (env.TRUST_PROXY_HOPS?.trim() && v !== '1' && v !== 'proxy') {
    throw new Error('TRUST_PROXY_HOPS only works with TRUST_PROXY=1 (or proxy)');
  }
  if (v === '' || v === '0') return undefined;
  if (v === 'cloudflare') return { kind: 'cloudflare' };
  if (v === '1' || v === 'proxy') {
    const raw = env.TRUST_PROXY_HOPS?.trim() || '1';
    const hops = Number(raw);
    if (!/^\d+$/.test(raw) || hops < 1 || hops > 10) throw new Error('TRUST_PROXY_HOPS must be a whole number from 1 to 10');
    return { kind: 'proxy', hops };
  }
  throw new Error('TRUST_PROXY must be unset, cloudflare, or 1 (proxy)');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mode = (env.CARRYBRAIN_MODE ?? 'self-host') as Mode;
  if (mode !== 'self-host' && mode !== 'hosted') throw new Error('CARRYBRAIN_MODE must be self-host or hosted');
  const port = Number(env.PORT ?? 7411);
  const host = env.HOST ?? '127.0.0.1';
  return {
    mode,
    dataDir: resolve(env.DATA_DIR ?? './data'),
    port,
    host,
    publicUrl: (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, ''),
    adminPassword: env.ADMIN_PASSWORD || undefined,
    trustProxy: parseTrustProxy(env),
  };
}

export const mcpUrl = (cfg: Pick<Config, 'publicUrl'>) => `${cfg.publicUrl}/mcp`;
