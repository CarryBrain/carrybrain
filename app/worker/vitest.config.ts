// Workers tests: run inside workerd (Miniflare) with the real wrangler.jsonc: the Worker, BrainDO with SQLite
// storage and Static Assets. Run: npm run test:worker
// Two projects on the same Worker: self-host (CARRYBRAIN_MODE forced to self-host, no D1) and hosted (CARRYBRAIN_MODE=hosted,
// with a local D1 for the user directory).
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

const SECRETS = {
  ADMIN_PASSWORD: 'worker-test-password',
  SESSION_SECRET: 'worker-test-session-secret-0123456789abcdef',
};

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [cloudflareTest({ wrangler: { configPath: './wrangler.jsonc' }, miniflare: { bindings: { ...SECRETS, CARRYBRAIN_MODE: 'self-host' } } })],
        test: { name: 'self-host', include: ['test/*.test.ts'] },
      },
      {
        plugins: [cloudflareTest({
          wrangler: { configPath: './wrangler.jsonc' },
          miniflare: {
            bindings: {
              ...SECRETS,
              CARRYBRAIN_MODE: 'hosted',
              TOKEN_SIGNING_KEY: 'worker-test-token-signing-key-0123456789',
              GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'secret',
              // GitHub left unset: its button must say "off".
              MAX_USERS: '50',
              FOUNDER_EMAIL: 'founder@example.com',
              // Raised so the suite isn't throttled; test/hosted/ lowers the hash budget where it tests it.
              SIGNUPS_PER_HOUR: '100000',
              HASHES_PER_SECOND: '100000',
            },
            d1Databases: ['ACCOUNTS_DB'],
          },
        })],
        test: { name: 'hosted', include: ['test/hosted/*.test.ts'] },
      },
    ],
  },
});
