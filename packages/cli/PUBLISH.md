# Publishing @carrybrain/cli

Names checked on 29 Nov 2026 with `npm view`: `@carrybrain/cli` is free (404). `carrybrain` is taken by an unrelated package, so the CLI is never `npx carrybrain`.

## First release (0.1.0)

1. **Sign in to npm.** Create an account at https://www.npmjs.com/signup if you have none, and turn on two-factor auth (Account → Two-Factor Authentication, "Authorization and writes").

   ```sh
   npm login
   npm whoami
   ```

2. **Create the org.** https://www.npmjs.com/org/create, name `carrybrain`, the free plan ("Unlimited public packages"). This reserves the `@carrybrain` scope. Do it before anyone else can.

3. **Check and publish.** From the repo root:

   ```sh
   cd packages/cli
   npm ci
   npm run typecheck
   npm test
   npm pack --dry-run     # must list exactly: LICENSE, README.md, dist/carrybrain.js, package.json
   npm publish
   ```

   - `prepack` builds `dist/carrybrain.js` first, so the bundle is always current.
   - `publishConfig` in package.json already sets `"access": "public"` (a scoped package is private by default, and a free org can't publish private ones).
   - **2FA:** npm asks for a one-time code from your authenticator app. If it doesn't ask and fails with `EOTP`, run `npm publish --otp 123456` with the current code.

4. **Verify,** from any other folder:

   ```sh
   npm view @carrybrain/cli version        # 0.1.0
   npx @carrybrain/cli@latest --version    # 0.1.0
   npm install -g @carrybrain/cli
   carrybrain --help
   carrybrain login
   carrybrain install --dry-run
   ```

   Also check https://www.npmjs.com/package/@carrybrain/cli shows the README.

## Later releases

```sh
cd packages/cli
npm ci && npm run typecheck && npm test
npm version patch --no-git-tag-version   # 0.1.0 -> 0.1.1 (minor for new commands); package.json and the lock file
npm publish
git commit -am "@carrybrain/cli 0.1.1" && git tag cli-v0.1.1
git push && git push --tags
```

The bundle includes `app/src` (sync, install, scan, login, the hook). A change there reaches CLI users only after a new release, so publish after any change to those files. `carrybrain --version` prints the version from package.json.

Users update with `npm update -g @carrybrain/cli`. Their hooks keep working: they point at the global `carrybrain` bin link, which the update keeps in place.

## Provenance (later)

`"provenance": false` in `publishConfig` for now, because provenance needs a CI build. To turn it on:

1. On npmjs.com, open the package → Settings → Trusted Publisher → GitHub Actions: repository `carrybrain/carrybrain`, workflow `publish-cli.yml`.
2. Add `.github/workflows/publish-cli.yml`: on a `cli-v*` tag, `permissions: id-token: write, contents: read`, `actions/setup-node` with `registry-url: https://registry.npmjs.org`, then `cd packages/cli && npm ci && npm test && npm publish`. No npm token needed.
3. Set `"provenance": true` in `publishConfig` (or drop the key: trusted publishing adds provenance by itself).

## Follow-ups in app/ (all done, 30 Nov 2026)

- [x] `PUBLISHED_CLI = 'npx @carrybrain/cli'` in `app/src/snippets.ts`; the "coming soon" step and `CLI_COMING_SOON` are gone.
- [x] The Worker (`app/worker/index.ts`) passes `cliCommand: PUBLISHED_CLI`, so hosted users get a real file-sync command.
- [x] Self-host snippets use it too (`app/src/server.ts`, `app/src/cli.ts`, `app/src/hosted/node.ts`); `NODE_CLI_COMMAND` is removed.
- [x] `app/test/sync.test.ts` and `app/test/openbot.test.ts` expect the published command.
- [x] Connect page (`app/web/connect.js`): "Get the CLI" is `npm install -g @carrybrain/cli`, then `carrybrain login`, then `carrybrain install`; building from the repo is a small note.
- [x] `carrybrain install` refuses to run from npx (and pnpm/yarn dlx, bunx) and writes the global bin's absolute path into hooks (`selfCommand()` and `ephemeralScript()` in `app/src/install.ts`).
- [x] READMEs (root, `app/`, this package), `landing/v1-spec.md` (status table, 6.21, 6.22, 8) and the homepage FAQ name the published command.
