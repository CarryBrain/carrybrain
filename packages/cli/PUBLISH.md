# Publishing @carrybrain/cli

Names checked on 29 Nov 2026 with `npm view`: `@carrybrain/cli`, `@carrybrain/sync` and `carrybrain-cli` are free (404). `carrybrain` is taken by an unrelated package.

The `@carrybrain` scope only works once an npm org (or user) called `carrybrain` exists. Whoever creates it first owns the scope, so create it before announcing the name.

## One-time setup (founder)

1. Sign in to npm, or create an account at https://www.npmjs.com/signup. Turn on two-factor auth (npm requires it to publish).

   ```sh
   npm login
   npm whoami
   ```

2. Create the org: https://www.npmjs.com/org/create, name `carrybrain`, the free plan ("Unlimited public packages"). This reserves the `@carrybrain` scope.
   - If the name is taken, fall back to the unscoped `carrybrain-cli`. Change `"name"` in package.json, and use `npx carrybrain-cli …` wherever these steps say `npx @carrybrain/cli …`.

## Each release

From the repo root:

```sh
cd packages/cli
npm ci                     # esbuild, typescript, @types/node (dev only; the package has no runtime deps)
npm run typecheck
npm version patch          # or minor; first release: leave 0.1.0 as is and skip this line
npm pack --dry-run         # must list exactly: LICENSE, README.md, dist/carrybrain.js, package.json
npm publish --access public
```

`prepack` runs the build, so `npm pack` and `npm publish` always bundle the current `app/src/sync.ts`. A change to `app/src/sync.ts` or `app/src/freshness.ts` reaches CLI users only after a new release, so publish after any change there.

`--access public` is required the first time: scoped packages are private by default, and a free org can't publish private ones.

Check it worked, from any folder:

```sh
npx @carrybrain/cli@latest --version
npx @carrybrain/cli login --url https://app.carrybrain.com --token <agent token>
cd some-repo && npx @carrybrain/cli sync
```

## Follow-up in app/ once it's published

The file-sync step in the connect snippets doesn't name an npm command yet. Line numbers are from 29 Nov 2026; another agent is editing app/ right now, so match by the text.

1. **`app/src/snippets.ts` lines 29-33**: replace the `TODO(npm)` comment and `CLI_COMING_SOON` with the published command:

   ```ts
   /** The published client (packages/cli). The npm name "carrybrain" belongs to an unrelated package. */
   export const PUBLISHED_CLI = 'npx @carrybrain/cli';
   ```

   Keep `fileSyncStep`'s `cli: string | null` parameter and its `if (!cli)` line 39 as a fallback, or drop it once nothing passes null.

2. **`app/worker/index.ts` lines 152-153**: the Worker (hosted) passes `cliCommand: null`. Pass `PUBLISHED_CLI` (import it from `../src/snippets.js`) and remove the comment on line 152. This is the change that matters: hosted users get a real command instead of "coming soon".

3. **`app/src/server.ts` line 50** (`cliCommand: NODE_CLI_COMMAND`) and **`app/src/cli.ts` line 121** (`buildSnippets(mcpUrl(cfg), token, NODE_CLI_COMMAND)`): these show `node "/path/to/app/dist/cli.js"`, which only works on the machine running the server. Switch both to `PUBLISHED_CLI` so a self-hosted brain's snippet also works from a laptop. (`NODE_CLI_COMMAND` in `app/src/db.ts` line 22 can then go if nothing else uses it.)

4. **`app/test/sync.test.ts`**:
   - lines 139-142: the test passes `'node "/opt/carrybrain/dist/cli.js"'` and expects `dist/cli.js" login --url …`. Pass `PUBLISHED_CLI` and expect `npx @carrybrain/cli login --url http://localhost:7411 --token cb_me_tok`. The existing `not.toContain('npx carrybrain')` guard still passes and can stay.
   - lines 149-153: the "without a CLI to run (Workers)" test expects the "coming soon" step. Change it to expect the `npx @carrybrain/cli` command for the hosted URL, or delete it if the null path is removed.

5. **`app/README.md`**: wherever the file-sync section says `carrybrain login` / `carrybrain sync` from a server install, add the `npx @carrybrain/cli …` form for other machines.
