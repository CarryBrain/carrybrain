// Bundles src/cli.ts (and the shared app/src/sync.ts it imports) into one file with no runtime dependencies.
// Fails the build if anything outside node: built-ins would end up as a runtime import.

import { build } from 'esbuild';
import { readFileSync, chmodSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const out = 'dist/carrybrain.js';

const result = await build({
  entryPoints: ['src/cli.ts'],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: { js: '#!/usr/bin/env node' },
  define: { __CLI_VERSION__: JSON.stringify(pkg.version) },
  legalComments: 'none',
  metafile: true,
  logLevel: 'info',
});

const inputs = Object.keys(result.metafile.inputs);
const external = Object.values(result.metafile.outputs).flatMap((o) => o.imports).filter((i) => i.external && !i.path.startsWith('node:'));
if (external.length) throw new Error(`Runtime imports outside node: built-ins: ${external.map((i) => i.path).join(', ')}`);
const forbidden = inputs.filter((p) => /better-sqlite3|modelcontextprotocol|zod|server\.ts|db\.ts|tenancy\.ts|mcp\.ts/.test(p));
if (forbidden.length) throw new Error(`Server code got into the CLI bundle: ${forbidden.join(', ')}`);
chmodSync(out, 0o755);
console.log(`Bundled ${inputs.length} files: ${inputs.join(', ')}`);
