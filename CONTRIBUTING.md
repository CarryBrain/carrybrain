# Contributing to CarryBrain

Thanks for helping. Bug reports, fixes, tests and docs are all welcome.

## Before you start

- For a bug, open an issue with the steps to reproduce it, what you expected and what happened.
- For a new feature, open an issue first so we can agree on the shape before you write code. CarryBrain tries to stay small: if a feature makes the user manage the brain instead of just having it, it probably belongs behind "More" or not at all.
- For a security problem, don't open an issue. See [SECURITY.md](SECURITY.md).

## Dev setup

You need Node 22 or newer.

```bash
cd app
npm ci
npm run build
ADMIN_PASSWORD='choose-a-password' npm start     # http://localhost:7411
```

Demo data, into a scratch folder:

```bash
ADMIN_PASSWORD=test DATA_DIR=/tmp/cb-demo PORT=7499 node dist/cli.js serve &
BASE=http://127.0.0.1:7499 ADMIN_PASSWORD=test DATA_DIR=/tmp/cb-demo node scripts/seed.mjs
```

The Workers build runs locally with `npm run dev:worker` (see the README). The CLI lives in `packages/cli` (`npm ci && npm run build`).

## Checks

Run these in `app/` before you open a pull request. CI runs the same ones on Node 22.

```bash
npm test                  # Node tests (vitest)
npm run test:worker       # Workers tests, inside workerd
npm run build             # TypeScript build; this is also the Node typecheck
npm run typecheck:worker  # TypeScript check for the Worker
npm run smoke             # optional: starts a real server, two agents over MCP HTTP
```

For the CLI: `cd packages/cli && npm ci && npm run typecheck && npm run build`.

## Code

- The shared core is in `app/src/` and must run on both Node and Workers. Node-only code goes in `server.ts`, `cli.ts`, `db.ts`, `tenancy.ts`, `sync.ts`, `backup.ts` or `hosted/node.ts`; Workers-only code goes in `app/worker/`.
- The web UI in `app/web/` has no build step: plain ES modules, no inline scripts or styles (the CSP blocks them), nothing loaded from other sites.
- Schema changes are new, additive migrations in `src/migrations.ts`. Never edit an applied one.
- Anything that changes the save rules, the hold rules or the security checks needs a test, including one for the case that must be held or refused.
- Keep user-facing text short and plain.

## Pull requests

- One change per pull request, with a short description of what and why.
- Add or update tests, and update `app/README.md` if you change behaviour, a route or a setting.
- By contributing, you agree that your contribution is licensed under the [AGPL-3.0](LICENSE), the license of this project.
