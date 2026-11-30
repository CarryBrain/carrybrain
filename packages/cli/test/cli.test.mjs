// The built bundle (dist/carrybrain.js), run as a user would, in temp HOME folders only: help, the hook's
// "nothing on failure, exit 0", install --dry-run and scan --dry-run (nothing written, nothing sent).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../dist/carrybrain.js', import.meta.url));

function run(args, { home, input = '', script = CLI } = {}) {
  const h = home ?? mkdtempSync(join(tmpdir(), 'cb-cli-home-'));
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: h, input, encoding: 'utf8', timeout: 15_000,
    env: { HOME: h, XDG_CONFIG_HOME: join(h, '.config'), PATH: '/usr/bin:/bin', CARRYBRAIN_NO_OPEN: '1' },
  });
  return { ...r, home: h };
}

function signedIn() {
  const h = mkdtempSync(join(tmpdir(), 'cb-cli-home-'));
  mkdirSync(join(h, '.config', 'carrybrain'), { recursive: true });
  writeFileSync(join(h, '.config', 'carrybrain', 'config.json'), JSON.stringify({ default_url: 'http://127.0.0.1:9', servers: { 'http://127.0.0.1:9': { token: 'cb_me_test' } } }), { mode: 0o600 });
  return h;
}

test('--help lists install, uninstall, status and scan', () => {
  const r = run(['--help']);
  assert.equal(r.status, 0);
  for (const c of ['carrybrain login', 'carrybrain install', 'carrybrain uninstall', 'carrybrain status', 'carrybrain scan', 'carrybrain sync']) assert.ok(r.stdout.includes(c), c);
  assert.ok(r.stdout.indexOf('carrybrain login') < r.stdout.indexOf('carrybrain sync'), 'login comes first');
});

test('--version prints the package version; --help lists every command', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const v = run(['--version']);
  assert.equal(v.status, 0);
  assert.equal(v.stdout.trim(), pkg.version);
  const h = run(['--help']).stdout;
  for (const c of ['login', 'install', 'uninstall', 'status', 'brief --hook', 'scan', 'sync', 'import-skills', '--version']) assert.ok(h.includes(`carrybrain ${c}`), c);
});

test('the bundle starts with a node shebang and is executable', () => {
  assert.match(readFileSync(CLI, 'utf8'), /^#!\/usr\/bin\/env node\n/);
  assert.ok(statSync(CLI).mode & 0o111);
});

test('install refuses to run from the npx cache (hooks would point at a file npm can delete), writes nothing', () => {
  const home = signedIn();
  mkdirSync(join(home, '.cursor'));
  const npxDir = join(home, '.npm', '_npx', '6f1c2a', 'node_modules', '@carrybrain', 'cli', 'dist');
  mkdirSync(npxDir, { recursive: true });
  copyFileSync(CLI, join(npxDir, 'carrybrain.js'));
  for (const extra of [[], ['--dry-run']]) {
    const r = run(['install', 'cursor', ...extra], { home, script: join(npxDir, 'carrybrain.js') });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Install it first: npm install -g @carrybrain\/cli, then run carrybrain install/);
  }
  assert.equal(existsSync(join(home, '.cursor', 'mcp.json')), false);
  assert.equal(existsSync(join(home, '.cursor', 'hooks.json')), false);
  // The hook itself still runs from anywhere: nothing, exit 0.
  const hook = run(['brief', '--hook', 'cursor'], { home, script: join(npxDir, 'carrybrain.js'), input: '{}' });
  assert.equal(hook.status, 0);
  rmSync(home, { recursive: true, force: true });
});

test('login refuses plain http off this machine, and says what is wrong when the server is down', () => {
  const r = run(['login', '--url', 'http://brain.example.com']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /use https/);
  const down = run(['login', '--url', 'http://127.0.0.1:9', '--no-open']);
  assert.equal(down.status, 1);
  assert.match(down.stderr, /Can't reach http:\/\/127\.0\.0\.1:9/);
});

test('brief --hook: not signed in, or the server is down: nothing on stdout, exit 0', () => {
  for (const home of [undefined, signedIn()]) {
    const r = run(['brief', '--hook', 'claude-code'], { home, input: '{"cwd":"/tmp"}' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
});

test('brief --hook claude-code-precompact prints the note without any network', () => {
  const r = run(['brief', '--hook', 'claude-code-precompact']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^Before compacting: save/);
});

test('install --dry-run: finds Cursor, lists the files, writes nothing', () => {
  const home = signedIn();
  mkdirSync(join(home, '.cursor'));
  const r = run(['install', '--dry-run'], { home });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /would create ~\/\.cursor\/mcp\.json/);
  assert.match(r.stdout, /would create ~\/\.cursor\/hooks\.json/);
  assert.equal(existsSync(join(home, '.cursor', 'mcp.json')), false);
  rmSync(home, { recursive: true, force: true });
});

test('install without signing in says how', () => {
  const r = run(['install', 'cursor']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /carrybrain login/);
});

test('scan --dry-run: summary, nothing sent', () => {
  const home = signedIn();
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude', 'CLAUDE.md'), '## Style\n- Short answers first\n');
  const r = run(['scan', '--dry-run'], { home });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Found 1 thing\. Nothing has been sent yet\./);
  assert.match(r.stdout, /Dry run: nothing was sent\./);
  rmSync(home, { recursive: true, force: true });
});
