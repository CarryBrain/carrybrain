#!/usr/bin/env node
// Operator restore of a Workers brain from its nightly R2 snapshot (worker/backups.ts; README "Backups and restore").
//
// Use point-in-time recovery first: "Restore a day" in the web UI (More > Restore a day) covers the last 30 days,
// to the minute, and can be undone. This is the fallback, for when the Durable Object or its history is gone.
//
//   npm run restore:r2 -- --list                         the files for the user, newest first
//   npm run restore:r2 -- --day 2026-11-20               dry run: shows that file's manifest, changes nothing
//   npm run restore:r2 -- --day 2026-11-20 --yes         restores it
//   npm run restore:r2 -- --file pre-restore-<time>.json.gz --yes    puts back the copy an earlier restore kept
//
// Options: --user <id> (default me), --url <worker> (default https://app.carrybrain.com), --config <wrangler file>
// (default worker/wrangler.jsonc).
//
// The admin route only exists while the RESTORE_ADMIN_TOKEN secret is set. Unless RESTORE_ADMIN_TOKEN is already in
// this shell's environment (for example against wrangler dev, with it in worker/.dev.vars), this script makes a random
// one, sets it with `wrangler secret put`, and deletes it again with `wrangler secret delete` when it is done, even if
// the restore failed. Each of those makes a new version of the Worker with the same code; nothing else is deployed.

import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');

function parseArgs(argv) {
  const out = { user: 'me', url: 'https://app.carrybrain.com', config: path.join(appDir, 'worker/wrangler.jsonc'), list: false, yes: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (!v) die(`${a} needs a value`); return v; };
    if (a === '--list') out.list = true;
    else if (a === '--yes') out.yes = true;
    else if (a === '--day') out.file = val();
    else if (a === '--file') out.file = val();
    else if (a === '--user') out.user = val();
    else if (a === '--url') out.url = val().replace(/\/+$/, '');
    else if (a === '--config') out.config = path.resolve(val());
    else if (a === '--help' || a === '-h') { usage(); process.exit(0); }
    else die(`Unknown option: ${a}`);
  }
  if (!out.list && !out.file) { usage(); process.exit(2); }
  if (out.file && !/^(\d{4}-\d{2}-\d{2}(\.json\.gz)?|pre-restore-[0-9TZ-]+\.json\.gz)$/.test(out.file)) die('--day is YYYY-MM-DD; --file is a file name from --list.');
  return out;
}

function usage() {
  console.log(`Usage: npm run restore:r2 -- (--list | --day YYYY-MM-DD [--yes] | --file NAME [--yes]) [--user me] [--url URL]
Try "Restore a day" in the web UI first (point-in-time recovery, last 30 days, can be undone).`);
}

function die(msg) { console.error(`restore:r2: ${msg}`); process.exit(1); }

function wrangler(args, input) {
  const r = spawnSync('npx', ['wrangler', ...args], { cwd: appDir, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  if (r.status !== 0) throw new Error(`wrangler ${args.join(' ')} failed:\n${r.stderr || r.stdout}`);
  return r.stdout;
}

async function call(o, token, method, p, body) {
  const res = await fetch(`${o.url}/api/admin${p}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data;
  try { data = await res.json(); } catch { data = {}; }
  return { status: res.status, data };
}

/** A new secret takes a few seconds to reach every Cloudflare location: wait until the route answers. */
async function waitForRoute(o, token) {
  for (let i = 0; i < 30; i++) {
    const r = await call(o, token, 'GET', `/backups?user=${encodeURIComponent(o.user)}`);
    if (r.status !== 404 && r.status !== 401) return r;
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  throw new Error('The admin route never came up. Is the deployed Worker a version with worker/backups.ts?');
}

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;

async function main() {
  const o = parseArgs(process.argv.slice(2));
  let token = process.env.RESTORE_ADMIN_TOKEN;
  const oneOff = !token;
  if (oneOff) {
    token = randomBytes(32).toString('base64url');
    console.log('Setting a one-off RESTORE_ADMIN_TOKEN secret on the Worker (wrangler secret put)…');
    wrangler(['secret', 'put', 'RESTORE_ADMIN_TOKEN', '--config', o.config], token);
  }
  try {
    const listed = oneOff ? await waitForRoute(o, token) : await call(o, token, 'GET', `/backups?user=${encodeURIComponent(o.user)}`);
    if (listed.status !== 200) throw new Error(`GET /api/admin/backups: ${listed.status} ${listed.data.error ?? ''}`);
    const files = listed.data.files;

    if (o.list) {
      if (!files.length) console.log(`No backups for "${o.user}".`);
      for (const f of files) {
        const counts = f.metadata.counts ? JSON.parse(f.metadata.counts) : null;
        console.log(`${f.file.padEnd(48)} ${kb(f.size).padStart(10)}  ${f.uploaded}${counts ? `  ${counts.facts} facts, ${counts.skills} skills, ${counts.routines} routines` : ''}`);
      }
      return;
    }

    const name = /^\d{4}-\d{2}-\d{2}$/.test(o.file) ? `${o.file}.json.gz` : o.file;
    const f = files.find((x) => x.file === name);
    if (!f) throw new Error(`No file ${name} for "${o.user}". Run with --list to see what there is.`);
    const counts = f.metadata.counts ? JSON.parse(f.metadata.counts) : null;
    console.log(`File:       ${f.key} (${kb(f.size)}, written ${f.uploaded})`);
    if (counts) console.log(`Holds:      ${counts.facts} facts, ${counts.skills} skills, ${counts.routines} routines`);
    if (f.metadata.migrations) console.log(`Schema:     ${f.metadata.migrations}`);
    console.log('');
    console.log('This replaces the whole brain with that file. Agents connected after it stop working; facts saved after');
    console.log('it are set aside. A copy of the brain as it is now is written to R2 first (pre-restore-…), and the');
    console.log('web UI offers "Undo restore" for 7 days. Revocations, read-only changes and sign-outs are kept.');
    console.log('If the day is within the last 30 days and the brain still exists, use "Restore a day" in the UI instead.');
    if (!o.yes) { console.log('\nDry run. Add --yes to restore.'); return; }

    const r = await call(o, token, 'POST', '/restore-r2', { user: o.user, file: name });
    if (r.status !== 200) throw new Error(`Restore failed (${r.status}): ${r.data.error ?? JSON.stringify(r.data)}`);
    console.log(`\nRestored ${r.data.key}: ${r.data.counts.facts} facts, ${r.data.counts.skills} skills, ${r.data.counts.routines} routines.`);
    console.log(`Pre-restore copy: ${r.data.pre_restore_key}`);
    console.log(r.data.finished ? 'Post-restore steps done (tombstones, sessions, restore event).'
      : 'Post-restore steps run on the next request (it waits with a 503 until they have worked).');
  } finally {
    if (oneOff) {
      console.log('Deleting the one-off RESTORE_ADMIN_TOKEN secret (wrangler secret delete)…');
      try { wrangler(['secret', 'delete', 'RESTORE_ADMIN_TOKEN', '--config', o.config], 'y\n'); } catch (e) {
        console.error(`${e.message}\nDelete it by hand: npx wrangler secret delete RESTORE_ADMIN_TOKEN --config worker/wrangler.jsonc`);
        process.exitCode = 1;
      }
    }
  }
}

main().catch((e) => { console.error(`restore:r2: ${e.message}`); process.exitCode = 1; });
