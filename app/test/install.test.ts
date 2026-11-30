// carrybrain install / uninstall / status / brief --hook (spec 6.21), against temp HOME folders with fake agent
// configs: merge only, one backup, refusing invalid files and symlinks, idempotent re-runs, exact uninstall, dry runs,
// the token's place, and a hook that prints nothing and exits 0 when the network is gone. Never the real HOME.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Tenancy } from '../src/tenancy.js';
import { createApp } from '../src/server.js';
import type { Config } from '../src/config.js';
import { writeLogin } from '../src/sync.js';
import {
  BACKUP_SUFFIX, CODEX_TOKEN_ENV, masked, OUR_HOOK, TOML_END, applyTomlBlock, defaultCtx, hookOutput, runHookBrief, runInstall, runStatus,
  runUninstall, selfCommand, winCommand, ephemeralScript, EPHEMERAL_MESSAGE, type Ctx,
} from '../src/install.js';
import { PRECOMPACT_NOTE } from '../src/briefclose.js';
import { runClientCommand, runSetup } from '../src/clientcli.js';
import { TOOLS } from '../src/toolnames.js';

const URL_ = 'http://127.0.0.1:7999';
const TOKEN = 'cb_me_testtokenAAAAAAAAAAAAAAAA';
let home: string;
let lines: string[];

/**
 * A fake `claude` command: remembers `mcp add-json` (JSON on stdin) in a file, answers `mcp get`, forgets on
 * `mcp remove`. With FAKE_NO_STDIN set it refuses stdin, as claude does inside an agent session.
 */
function fakeClaude(bin: string) {
  mkdirSync(bin, { recursive: true });
  const f = join(bin, 'claude');
  writeFileSync(f, `#!/bin/sh
state="$(dirname "$0")/claude-mcp-state"
echo "$@" >> "$(dirname "$0")/claude-calls"
case "$1 $2" in
  "mcp get") if [ -f "$state" ]; then cat "$state"; exit 0; else echo "No MCP server found" >&2; exit 1; fi ;;
  "mcp add") echo "$@" > "$state"; exit 0 ;;
  "mcp add-json")
    if [ -n "$FAKE_NO_STDIN" ]; then echo "Reading the JSON from stdin is refused inside a Claude Code session" >&2; exit 1; fi
    if [ -f "$state" ]; then echo "MCP server carrybrain already exists in user config" >&2; exit 1; fi
    cat > "$state"; exit 0 ;;
  "mcp remove") rm -f "$state"; exit 0 ;;
esac
exit 0
`);
  chmodSync(f, 0o755);
}

function ctxFor(h: string, extra: Partial<Ctx> = {}): Ctx {
  const env = { HOME: h, PATH: `${join(h, 'bin')}:/usr/bin:/bin`, XDG_CONFIG_HOME: join(h, '.config') };
  return defaultCtx({ home: h, cwd: h, env, configPath: join(h, '.config', 'carrybrain', 'config.json'), self: 'carrybrain', log: (l) => lines.push(l), ...extra });
}

const read = (...p: string[]) => readFileSync(join(home, ...p), 'utf8');
const json = (...p: string[]) => JSON.parse(read(...p));
const mode = (...p: string[]) => statSync(join(home, ...p)).mode & 0o777;
const out = () => lines.join('\n');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cb-install-home-'));
  lines = [];
  writeLogin(URL_, TOKEN, join(home, '.config', 'carrybrain', 'config.json'));
});

describe('carrybrain install: which agents', () => {
  it('finds the agents by their config folders and connects each; manual ones print steps', async () => {
    for (const d of ['.claude', '.codex', '.cursor', '.devin']) mkdirSync(join(home, d));
    const code = await runInstall(ctxFor(home), [], { dry: false });
    expect(code).toBe(0);
    expect(out()).toMatch(/^Claude Code$/m);
    expect(out()).toMatch(/^Codex$/m);
    expect(out()).toMatch(/^Cursor$/m);
    expect(out()).toMatch(/^Devin Desktop$/m);
    expect(out()).not.toMatch(/^Gemini CLI$/m);
    expect(existsSync(join(home, '.cursor', 'mcp.json'))).toBe(true);
    expect(existsSync(join(home, '.devin', 'mcp_config.json'))).toBe(false); // not verified: steps only
    expect(out()).toContain('Devin Desktop also runs the Claude Code hooks');
  });

  it('nothing found: says how to name one; unknown names are refused; no login is a clear error', async () => {
    expect(await runInstall(ctxFor(home), [], { dry: false })).toBe(1);
    expect(out()).toContain('No agents found');
    await expect(runInstall(ctxFor(home), ['notepad'], { dry: false })).rejects.toThrow(/Unknown agent/);
    rmSync(join(home, '.config'), { recursive: true });
    await expect(runInstall(ctxFor(home), ['cursor'], { dry: false })).rejects.toThrow(/Not signed in/);
  });
});

describe('Claude Code', () => {
  it('registers MCP with claude mcp add-json --scope user (token on stdin) and merges both hooks into settings.json', async () => {
    fakeClaude(join(home, 'bin'));
    mkdirSync(join(home, '.claude'));
    const original = JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }], SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }] }] } }, null, 2) + '\n';
    writeFileSync(join(home, '.claude', 'settings.json'), original);
    expect(await runInstall(ctxFor(home), ['claude-code'], { dry: false })).toBe(0);
    const calls = read('bin', 'claude-calls');
    expect(calls).toContain('mcp add-json --scope user carrybrain -');
    expect(calls).not.toContain(TOKEN); // never in the arguments, where ps shows it
    expect(JSON.parse(read('bin', 'claude-mcp-state'))).toEqual({ type: 'http', url: `${URL_}/mcp`, headers: { Authorization: `Bearer ${TOKEN}` } });
    const s = json('.claude', 'settings.json');
    expect(s.model).toBe('opus');
    expect(s.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'say done' }] }]);
    expect(s.hooks.SessionStart[0]).toEqual({ matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }] });
    expect(s.hooks.SessionStart[1]).toEqual({ hooks: [{ type: 'command', command: 'carrybrain brief --hook claude-code', timeout: 10 }] });
    expect(s.hooks.PreCompact).toEqual([{ hooks: [{ type: 'command', command: 'carrybrain brief --hook claude-code-precompact', timeout: 10 }] }]);
    expect(read('.claude', `settings.json${BACKUP_SUFFIX}`)).toBe(original);
    // No Stop hook of ours (it would interrupt every turn).
    expect(JSON.stringify(s.hooks.Stop)).not.toContain('carrybrain');
  });

  it('a second run changes nothing; uninstall puts settings.json back byte for byte and removes the server', async () => {
    fakeClaude(join(home, 'bin'));
    mkdirSync(join(home, '.claude'));
    const original = '{\n    "theme": "dark"\n}\n';
    writeFileSync(join(home, '.claude', 'settings.json'), original);
    await runInstall(ctxFor(home), ['claude-code'], { dry: false });
    const after = read('.claude', 'settings.json');
    expect(after).toContain('\n    "hooks"'); // keeps the file's 4-space indent
    const m1 = statSync(join(home, '.claude', 'settings.json')).mtimeMs;
    lines = [];
    expect(await runInstall(ctxFor(home), ['claude-code'], { dry: false })).toBe(0);
    expect(out()).toContain('Already installed. Nothing changed.');
    expect(read('.claude', 'settings.json')).toBe(after);
    expect(statSync(join(home, '.claude', 'settings.json')).mtimeMs).toBe(m1);
    expect(read('bin', 'claude-calls').match(/mcp add-json/g)).toHaveLength(1);
    await runUninstall(ctxFor(home), ['claude-code'], { dry: false });
    expect(read('.claude', 'settings.json')).toBe(original);
    expect(existsSync(join(home, 'bin', 'claude-mcp-state'))).toBe(false);
    expect(existsSync(join(home, '.claude', `settings.json${BACKUP_SUFFIX}`))).toBe(true); // the backup stays
  });

  it('without the claude command: the hook is written and the MCP step is printed, token not shown', async () => {
    mkdirSync(join(home, '.claude'));
    await runInstall(ctxFor(home), ['claude-code'], { dry: false });
    expect(out()).toContain("The claude command isn't on PATH");
    expect(out()).toContain('Bearer <your token>');
    expect(out()).not.toContain(TOKEN);
    expect(json('.claude', 'settings.json').hooks.SessionStart).toHaveLength(1);
    expect(mode('.claude', 'settings.json')).toBe(0o600); // created by us
  });

  it('a new token replaces the server even when it shares a prefix; the old one is removed only once claude takes stdin', async () => {
    fakeClaude(join(home, 'bin'));
    mkdirSync(join(home, '.claude'));
    await runInstall(ctxFor(home), ['claude-code'], { dry: false });
    // Same first characters, longer token: a prefix match would call this "unchanged".
    const longer = `${TOKEN}XYZ`;
    writeLogin(URL_, longer, join(home, '.config', 'carrybrain', 'config.json'));
    lines = [];
    await runInstall(ctxFor(home), ['claude-code'], { dry: false });
    expect(out()).toMatch(/updated\s+~\/\.claude\.json/);
    expect(JSON.parse(read('bin', 'claude-mcp-state')).headers.Authorization).toBe(`Bearer ${longer}`);
    // Inside an agent session claude refuses stdin: the existing entry stays, and the steps are printed, token masked.
    writeLogin(URL_, `${TOKEN}NEW`, join(home, '.config', 'carrybrain', 'config.json'));
    lines = [];
    const c = ctxFor(home);
    c.env.FAKE_NO_STDIN = '1';
    expect(await runInstall(c, ['claude-code'], { dry: false })).toBe(1);
    expect(JSON.parse(read('bin', 'claude-mcp-state')).headers.Authorization).toBe(`Bearer ${longer}`);
    expect(out()).toContain('claude mcp add-json failed');
    expect(out()).toContain('in a terminal of its own');
    expect(out()).not.toContain(`${TOKEN}NEW`);
    expect(read('bin', 'claude-calls')).not.toContain(TOKEN);
  });

  it('Windows: no shell; an npm .cmd shim runs as node plus its script, other batch files are not run', () => {
    const shim = '@ECHO off\r\nSET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n';
    expect(winCommand('C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd', ['mcp', 'get', 'carrybrain'], () => shim)).toEqual([
      process.execPath, ['C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js', 'mcp', 'get', 'carrybrain'],
    ]);
    expect(winCommand('C:\\bin\\claude.exe', ['a & calc'])).toEqual(['C:\\bin\\claude.exe', ['a & calc']]);
    expect(winCommand('C:\\bin\\evil.bat', ['x'], () => 'calc.exe %*')).toBeNull();
    expect(winCommand('C:\\bin\\gone.cmd', ['x'], () => { throw new Error('ENOENT'); })).toBeNull();
  });

  it('refuses a symlinked settings.json and prints what to add', async () => {
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, 'dotfiles.json'), '{}');
    symlinkSync(join(home, 'dotfiles.json'), join(home, '.claude', 'settings.json'));
    expect(await runInstall(ctxFor(home), ['claude-code'], { dry: false })).toBe(1);
    expect(out()).toContain('is a symlink');
    expect(out()).toContain('"SessionStart"');
    expect(read('dotfiles.json')).toBe('{}');
  });
});

describe('Codex', () => {
  const MIXED = JSON.stringify({
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard.sh' }] }],
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'notify' }] }] },
  }, null, 2) + '\n';
  const TOML = 'model = "gpt-5"\n\n[projects."/home/me/code/shop"]\ntrust_level = "trusted"\n';

  it('a mixed-shape hooks.json: ours goes under "hooks", the stray top-level events stay; config.toml gets a marked block', async () => {
    mkdirSync(join(home, '.codex'));
    writeFileSync(join(home, '.codex', 'hooks.json'), MIXED);
    writeFileSync(join(home, '.codex', 'config.toml'), TOML);
    expect(await runInstall(ctxFor(home), ['codex'], { dry: false })).toBe(0);
    const h = json('.codex', 'hooks.json');
    expect(h.PreToolUse).toEqual(JSON.parse(MIXED).PreToolUse);
    expect(h.hooks.Stop).toEqual(JSON.parse(MIXED).hooks.Stop);
    expect(h.hooks.SessionStart).toEqual([{ hooks: [{ type: 'command', command: 'carrybrain brief --hook codex', timeout: 10 }] }]);
    const toml = read('.codex', 'config.toml');
    expect(toml.startsWith(TOML)).toBe(true);
    expect(toml).toContain(`[mcp_servers.carrybrain]\nurl = "${URL_}/mcp"\nbearer_token_env_var = "${CODEX_TOKEN_ENV}"\n${TOML_END}`);
    expect(toml).not.toContain(TOKEN);
    expect(read('.config', 'carrybrain', 'mcp-token')).toBe(`${TOKEN}\n`);
    expect(mode('.config', 'carrybrain', 'mcp-token')).toBe(0o600);
    expect(out()).toContain('/hooks');
    expect(out()).toContain(`export ${CODEX_TOKEN_ENV}="$(cat ~/.config/carrybrain/mcp-token)"`);
  });

  it('idempotent, then an exact uninstall of both files', async () => {
    mkdirSync(join(home, '.codex'));
    writeFileSync(join(home, '.codex', 'hooks.json'), MIXED);
    writeFileSync(join(home, '.codex', 'config.toml'), TOML);
    await runInstall(ctxFor(home), ['codex'], { dry: false });
    const [h1, t1] = [read('.codex', 'hooks.json'), read('.codex', 'config.toml')];
    await runInstall(ctxFor(home), ['codex'], { dry: false });
    expect([read('.codex', 'hooks.json'), read('.codex', 'config.toml')]).toEqual([h1, t1]);
    await runUninstall(ctxFor(home), ['codex'], { dry: false });
    expect(read('.codex', 'hooks.json')).toBe(MIXED);
    expect(read('.codex', 'config.toml')).toBe(TOML);
  });

  it('--inline-token puts the header in config.toml; a carrybrain server you added yourself is left alone', async () => {
    mkdirSync(join(home, '.codex'));
    await runInstall(ctxFor(home), ['codex'], { dry: false, inlineToken: true });
    expect(read('.codex', 'config.toml')).toContain(`http_headers = { "Authorization" = "Bearer ${TOKEN}" }`);
    expect(mode('.codex', 'config.toml')).toBe(0o600);
    rmSync(join(home, '.codex'), { recursive: true });
    mkdirSync(join(home, '.codex'));
    const mine = '[mcp_servers.carrybrain]\nurl = "https://elsewhere/mcp"\n';
    writeFileSync(join(home, '.codex', 'config.toml'), mine);
    lines = [];
    expect(await runInstall(ctxFor(home), ['codex'], { dry: false })).toBe(1);
    expect(read('.codex', 'config.toml')).toBe(mine);
    expect(out()).toContain('you added. CarryBrain left it alone');
  });

  it('a carrybrain key under [mcp_servers] (or an inline mcp_servers table) is refused: a second definition breaks config.toml', () => {
    const block = '# carrybrain:start (x)\n[mcp_servers.carrybrain]\n# carrybrain:end';
    for (const mine of [
      '[mcp_servers]\ncarrybrain = { url = "https://elsewhere/mcp" }\n',
      '[mcp_servers]\n"carrybrain".url = "https://elsewhere/mcp"\n',
      'mcp_servers = { carrybrain = { url = "https://elsewhere/mcp" } }\n',
    ]) expect(() => applyTomlBlock(mine, block), mine).toThrow(/you added/);
    // A key of that name in another table is not a server.
    expect(applyTomlBlock('[projects."/x"]\ncarrybrain = 1\n', block)).toContain('[mcp_servers.carrybrain]');
  });

  it('the Codex token file is never backed up (a .bak would keep an old token after uninstall)', async () => {
    mkdirSync(join(home, '.codex'));
    await runInstall(ctxFor(home), ['codex'], { dry: false });
    writeLogin(URL_, `${TOKEN}2`, join(home, '.config', 'carrybrain', 'config.json'));
    await runInstall(ctxFor(home), ['codex'], { dry: false });
    expect(read('.config', 'carrybrain', 'mcp-token')).toBe(`${TOKEN}2\n`);
    expect(mode('.config', 'carrybrain', 'mcp-token')).toBe(0o600);
    expect(existsSync(join(home, '.config', 'carrybrain', `mcp-token${BACKUP_SUFFIX}`))).toBe(false);
    await runUninstall(ctxFor(home), ['codex'], { dry: false });
    expect(existsSync(join(home, '.config', 'carrybrain', 'mcp-token'))).toBe(false);
  });

  it('offers to set the key in ~/.zshrc (no token in it), asks once, and uninstall puts the profile back exactly', async () => {
    mkdirSync(join(home, '.codex'));
    const ZSHRC = 'export PATH="$HOME/bin:$PATH"\n';
    writeFileSync(join(home, '.zshrc'), ZSHRC);
    const zsh = (h: string) => { const c = ctxFor(h); c.env.SHELL = '/bin/zsh'; return c; };
    const asked: string[] = [];
    const confirm = async (q: string) => { asked.push(q); return true; };
    expect(await runInstall(zsh(home), ['codex'], { dry: false, confirm })).toBe(0);
    expect(asked).toEqual([`Codex reads its CarryBrain key from ${CODEX_TOKEN_ENV}. Add one line to ~/.zshrc that sets it? (Y/n) `]);
    const rc = read('.zshrc');
    expect(rc.startsWith(ZSHRC)).toBe(true);
    expect(rc).toContain(`export ${CODEX_TOKEN_ENV}="$(cat $HOME/.config/carrybrain/mcp-token 2>/dev/null)"\n${TOML_END}\n`);
    expect(rc).not.toContain(TOKEN);
    expect(out()).toContain('Open a new terminal before you start Codex');
    expect(out()).not.toContain('Add this line to your shell profile');
    // A second run keeps it as is and doesn't ask again.
    await runInstall(zsh(home), ['codex'], { dry: false, confirm });
    expect(asked.length).toBe(1);
    expect(read('.zshrc')).toBe(rc);
    await runUninstall(zsh(home), ['codex'], { dry: false });
    expect(read('.zshrc')).toBe(ZSHRC);
  });

  it('a no, another shell or --inline-token: the profile is untouched and the line is printed instead', async () => {
    mkdirSync(join(home, '.codex'));
    const c = ctxFor(home); c.env.SHELL = '/bin/zsh';
    await runInstall(c, ['codex'], { dry: false, confirm: async () => false });
    expect(existsSync(join(home, '.zshrc'))).toBe(false);
    expect(out()).toContain('Add this line to your shell profile');
    const fish = ctxFor(home); fish.env.SHELL = '/usr/bin/fish';
    let asked = 0;
    await runInstall(fish, ['codex'], { dry: false, confirm: async () => { asked++; return true; } });
    expect(asked).toBe(0);
  });

  it('applyTomlBlock: refuses a half block; removes exactly what it added', () => {
    expect(() => applyTomlBlock('# carrybrain:start\n[x]\n', 'B')).toThrow(/incomplete/);
    const added = applyTomlBlock('a = 1', '# carrybrain:start (x)\n[mcp_servers.carrybrain]\n# carrybrain:end')!;
    expect(added).toBe('a = 1\n\n# carrybrain:start (x)\n[mcp_servers.carrybrain]\n# carrybrain:end\n');
    expect(applyTomlBlock(added, null)).toBe('a = 1\n');
    expect(applyTomlBlock(added, null, 'a = 1')).toBe('a = 1');
  });
});

describe('Cursor', () => {
  it('writes ~/.cursor/mcp.json (mode 600, new) and hooks.json; --project writes the repo file with no token', async () => {
    mkdirSync(join(home, '.cursor'));
    const repo = join(home, 'code', 'shop');
    mkdirSync(join(repo, '.git'), { recursive: true });
    expect(await runInstall(ctxFor(home, { cwd: repo }), ['cursor'], { dry: false, project: true })).toBe(0);
    expect(json('.cursor', 'mcp.json')).toEqual({ mcpServers: { carrybrain: { url: `${URL_}/mcp`, headers: { Authorization: `Bearer ${TOKEN}` } } } });
    expect(mode('.cursor', 'mcp.json')).toBe(0o600);
    expect(json('.cursor', 'hooks.json')).toEqual({ version: 1, hooks: { sessionStart: [{ command: 'carrybrain brief --hook cursor', timeout: 10 }] } });
    const project = readFileSync(join(repo, '.cursor', 'hooks.json'), 'utf8');
    expect(JSON.parse(project).hooks.sessionStart[0].command).toBe('carrybrain brief --hook cursor');
    expect(project).not.toContain(TOKEN);
    await runUninstall(ctxFor(home, { cwd: repo }), ['cursor'], { dry: false, project: true });
    // We created all three: gone again.
    expect(existsSync(join(home, '.cursor', 'mcp.json'))).toBe(false);
    expect(existsSync(join(home, '.cursor', 'hooks.json'))).toBe(false);
    expect(existsSync(join(repo, '.cursor', 'hooks.json'))).toBe(false);
  });

  it('invalid JSON is refused and printed as manual steps; the other file is still written', async () => {
    mkdirSync(join(home, '.cursor'));
    writeFileSync(join(home, '.cursor', 'hooks.json'), '{ "version": 1, hooks: oops');
    expect(await runInstall(ctxFor(home), ['cursor'], { dry: false })).toBe(1);
    expect(read('.cursor', 'hooks.json')).toBe('{ "version": 1, hooks: oops');
    expect(existsSync(join(home, '.cursor', `hooks.json${BACKUP_SUFFIX}`))).toBe(false);
    expect(out()).toContain('is not valid JSON, so CarryBrain will not edit it');
    expect(out()).toContain('"sessionStart"');
    expect(json('.cursor', 'mcp.json').mcpServers.carrybrain).toBeDefined();
  });

  it('keeps other servers and hooks, one backup only, and warns when mcp.json is readable by others', async () => {
    mkdirSync(join(home, '.cursor'));
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { github: { url: 'https://gh' } } }));
    chmodSync(join(home, '.cursor', 'mcp.json'), 0o644);
    writeFileSync(join(home, '.cursor', 'hooks.json'), JSON.stringify({ version: 1, hooks: { stop: [{ command: 'x' }] } }));
    await runInstall(ctxFor(home), ['cursor'], { dry: false });
    expect(Object.keys(json('.cursor', 'mcp.json').mcpServers)).toEqual(['github', 'carrybrain']);
    expect(json('.cursor', 'hooks.json').hooks.stop).toEqual([{ command: 'x' }]);
    expect(out()).toContain('other users on this computer can read it');
    const bak = read('.cursor', `mcp.json${BACKUP_SUFFIX}`);
    // A new token later: updated, but the first backup is kept, never a second one.
    writeLogin(URL_, 'cb_me_another_tokenBBBBBBBBBBBBB', join(home, '.config', 'carrybrain', 'config.json'));
    await runInstall(ctxFor(home), ['cursor'], { dry: false });
    expect(read('.cursor', `mcp.json${BACKUP_SUFFIX}`)).toBe(bak);
    expect(json('.cursor', 'mcp.json').mcpServers.carrybrain.headers.Authorization).toBe('Bearer cb_me_another_tokenBBBBBBBBBBBBB');
  });
});

describe('Gemini CLI and VS Code', () => {
  it('Gemini: httpUrl and a SessionStart hook with a timeout in ms; uninstall is exact', async () => {
    mkdirSync(join(home, '.gemini'));
    const original = '{\n  "theme": "GitHub"\n}\n';
    writeFileSync(join(home, '.gemini', 'settings.json'), original);
    await runInstall(ctxFor(home), ['gemini'], { dry: false });
    const g = json('.gemini', 'settings.json');
    expect(g.mcpServers.carrybrain).toEqual({ httpUrl: `${URL_}/mcp`, headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(g.hooks.SessionStart[0].hooks[0]).toEqual({ name: 'carrybrain', type: 'command', command: 'carrybrain brief --hook gemini', timeout: 10000 });
    await runUninstall(ctxFor(home), ['gemini'], { dry: false });
    expect(read('.gemini', 'settings.json')).toBe(original);
  });

  it('VS Code: our own hook file; the MCP server is printed as a step', async () => {
    await runInstall(ctxFor(home), ['vscode'], { dry: false });
    expect(json('.copilot', 'hooks', 'carrybrain.json')).toEqual({ version: 1, hooks: { sessionStart: [{ type: 'command', command: 'carrybrain brief --hook vscode', timeoutSec: 10 }] } });
    expect(out()).toContain('code --add-mcp');
    await runUninstall(ctxFor(home), ['vscode'], { dry: false });
    expect(existsSync(join(home, '.copilot', 'hooks', 'carrybrain.json'))).toBe(false);
  });
});

describe('dry run, tokens and status', () => {
  it('--dry-run changes nothing and lists every file', async () => {
    fakeClaude(join(home, 'bin'));
    for (const d of ['.claude', '.codex', '.cursor']) mkdirSync(join(home, d));
    expect(await runInstall(ctxFor(home), [], { dry: true })).toBe(0);
    expect(out()).toContain('Dry run: nothing is changed.');
    for (const f of ['~/.claude/settings.json', '~/.codex/config.toml', '~/.codex/hooks.json', '~/.cursor/mcp.json', '~/.cursor/hooks.json']) expect(out()).toContain(f);
    expect(out()).toContain('would create');
    expect(out()).not.toContain(TOKEN);
    expect(out()).toContain('claude mcp add-json --scope user carrybrain - (the token on stdin)');
    expect(masked('cb_me_ab_cd-ef_gh')).toBe('cb_me_…');
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
    expect(existsSync(join(home, '.cursor', 'mcp.json'))).toBe(false);
    expect(existsSync(join(home, 'bin', 'claude-mcp-state'))).toBe(false);
  });

  it('status shows, per agent, MCP and the session hook', async () => {
    mkdirSync(join(home, '.cursor'));
    await runInstall(ctxFor(home), ['cursor'], { dry: false });
    lines = [];
    runStatus(ctxFor(home));
    expect(out()).toContain(`Server: ${URL_}`);
    expect(out()).toMatch(/Cursor\s+yes\s+yes\s+yes/);
    expect(out()).toMatch(/Codex\s+no\s+no\s+no/);
  });

  it('--help on install, uninstall, status and scan prints help and touches nothing', async () => {
    for (const cmd of ['install', 'uninstall', 'status', 'scan']) expect(await runClientCommand(cmd, ['--help'])).toBe(0);
    expect(await runClientCommand('sync', [])).toBeNull();
  });

  it('the hook command: "carrybrain" only when that is this very script; our marker matches either form', () => {
    expect(selfCommand(() => null, '/x/dist/carrybrain.js')).toMatch(/".*node.*"|\S*node\S* \/x\/dist\/carrybrain\.js/);
    for (const c of ['carrybrain brief --hook codex', '"/usr/bin/node" "/a b/dist/carrybrain.js" brief --hook cursor', '/usr/local/bin/carrybrain brief --hook gemini']) expect(OUR_HOOK.test(c)).toBe(true);
    for (const c of ['carrybrain sync', 'echo carrybrain', 'mycarrybrain brief --hook x']) expect(OUR_HOOK.test(c)).toBe(false);
  });

  it('after npm install -g, the hook runs the absolute path of the bin link, which npm update -g keeps', () => {
    const prefix = mkdtempSync(join(tmpdir(), 'cb-prefix-'));
    const script = join(prefix, 'lib', 'node_modules', '@carrybrain', 'cli', 'dist', 'carrybrain.js');
    mkdirSync(join(prefix, 'lib', 'node_modules', '@carrybrain', 'cli', 'dist'), { recursive: true });
    mkdirSync(join(prefix, 'bin'));
    writeFileSync(script, '#!/usr/bin/env node\n');
    const bin = join(prefix, 'bin', 'carrybrain');
    symlinkSync('../lib/node_modules/@carrybrain/cli/dist/carrybrain.js', bin);
    // node may report the link or the file it points to as argv[1]: either way, the link goes in the hook.
    for (const argv1 of [bin, script]) expect(selfCommand(() => bin, argv1)).toBe(bin);
    expect(OUR_HOOK.test(`${bin} brief --hook codex`)).toBe(true);
    // A carrybrain on PATH that isn't this script (the unrelated npm package): node plus our own path.
    const other = join(prefix, 'bin', 'other');
    writeFileSync(other, '');
    expect(selfCommand(() => other, script)).toContain(script);
    rmSync(prefix, { recursive: true, force: true });
  });

  it('install refuses to run from npx and other package-runner caches, and writes nothing', async () => {
    for (const p of [
      '/home/a/.npm/_npx/6f1c2a/node_modules/@carrybrain/cli/dist/carrybrain.js',
      '/home/a/.npm/_npx/6f1c2a/node_modules/.bin/carrybrain',
      'C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\6f1c2a\\node_modules\\@carrybrain\\cli\\dist\\carrybrain.js',
      '/home/a/.cache/pnpm/dlx/abc/node_modules/@carrybrain/cli/dist/carrybrain.js',
      '/tmp/xfs-1a2b/dlx-4242/node_modules/@carrybrain/cli/dist/carrybrain.js',
      '/tmp/bunx-501-@carrybrain/cli@latest/node_modules/@carrybrain/cli/dist/carrybrain.js',
    ]) expect(ephemeralScript(p), p).not.toBeNull();
    for (const p of [
      '/opt/homebrew/lib/node_modules/@carrybrain/cli/dist/carrybrain.js', '/usr/local/bin/carrybrain',
      '/home/a/.nvm/versions/node/v22.11.0/bin/carrybrain', '/home/a/code/carrybrain/packages/cli/dist/carrybrain.js',
    ]) expect(ephemeralScript(p), p).toBeNull();

    mkdirSync(join(home, '.cursor'), { recursive: true });
    for (const dry of [false, true]) {
      await expect(runInstall(ctxFor(home, { ephemeral: '/home/a/.npm/_npx/6f1c2a/node_modules/.bin/carrybrain' }), ['cursor'], { dry }))
        .rejects.toThrow(EPHEMERAL_MESSAGE);
    }
    expect(EPHEMERAL_MESSAGE).toContain('Install it first: npm install -g @carrybrain/cli, then run carrybrain install');
    expect(existsSync(join(home, '.cursor', 'mcp.json'))).toBe(false);
    expect(existsSync(join(home, '.cursor', 'hooks.json'))).toBe(false);
  });
});

// ---------------------------------------------------------------- the hook itself, against a real server

describe('carrybrain setup', () => {
  it('without a terminal it explains and changes nothing, from npx too', async () => {
    const signIn = async () => { throw new Error('must not sign in'); };
    expect(await runSetup(ctxFor(home), [], { interactive: false, signIn })).toBe(1);
    expect(await runSetup(ctxFor(home, { ephemeral: '/x/_npx/1/carrybrain.js' }), [], { interactive: false, signIn })).toBe(1);
    expect(out()).toContain('run it in a terminal');
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
  });
});

describe('carrybrain brief --hook', () => {
  let dir: string;
  let t: Tenancy;
  let server: Server;
  let base: string;
  let token: string;
  let cfgPath: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cb-hook-'));
    t = new Tenancy(dir);
    const cfg: Config = { mode: 'self-host', dataDir: dir, port: 0, host: '127.0.0.1', publicUrl: 'http://localhost:7414', adminPassword: 'pw-hook' };
    server = createApp(cfg, t);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const a = t.createAgent('me', { name: 'Claude Code', kind: 'claude_code' });
    token = a.token;
    await t.openBrain('me').saveMany(a.agent, [{ text: 'We deploy with npm run deploy', topic: 'stack' }]);
    cfgPath = join(dir, 'cfg', 'config.json');
    writeLogin(base, token, cfgPath);
  });
  afterAll(() => { server.close(); t.close(); rmSync(dir, { recursive: true, force: true }); });

  it('prints the brief in the agent\'s format, with the project from cwd, and records the hook read', async () => {
    const repo = join(dir, 'billing-app');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const outText = await runHookBrief({ agent: 'claude-code', input: { cwd: repo, hook_event_name: 'SessionStart' }, configPath: cfgPath, env: {} });
    const o = JSON.parse(outText);
    expect(o.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(o.hookSpecificOutput.additionalContext).toContain('We deploy with npm run deploy');
    expect(o.hookSpecificOutput.additionalContext.length).toBeLessThan(10_000);
    const hooks = t.openBrain('me').db.prepare('SELECT client FROM agent_hooks').pluck().all();
    expect(hooks).toContain('claude-code');
    expect(JSON.parse(await runHookBrief({ agent: 'cursor', input: {}, configPath: cfgPath, env: {} }))).toHaveProperty('additional_context');
    expect(JSON.parse(hookOutput('vscode', 'x'))).toEqual({ additionalContext: 'x' });
  });

  it('the pre-compaction note needs no network and names the tools', async () => {
    const note = await runHookBrief({ agent: 'claude-code-precompact', input: {}, configPath: join(dir, 'none.json'), env: {} });
    expect(note).toBe(PRECOMPACT_NOTE);
    expect(note).toContain(TOOLS.save);
    expect(note).toContain(TOOLS.handoff);
  });

  it('prints nothing on any failure: no login, a dead server, a revoked token, an unknown agent', async () => {
    expect(await runHookBrief({ agent: 'claude-code', input: {}, configPath: join(dir, 'none.json'), env: {} })).toBe('');
    const dead = join(dir, 'dead.json');
    writeLogin('http://127.0.0.1:9', token, dead);
    const started = Date.now();
    expect(await runHookBrief({ agent: 'codex', input: {}, configPath: dead, env: {} })).toBe('');
    expect(Date.now() - started).toBeLessThan(3500);
    const hang = join(dir, 'hang.json');
    writeLogin(base, token, hang);
    const s2 = Date.now();
    expect(await runHookBrief({ agent: 'codex', input: {}, configPath: hang, env: {}, fetch: ((u: string, init: RequestInit) => new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(new Error('timeout'))))) as unknown as typeof fetch, timeoutMs: 200 })).toBe('');
    expect(Date.now() - s2).toBeLessThan(1500);
    const revoked = join(dir, 'revoked.json');
    writeLogin(base, 'cb_me_revokedZZZZZZZZZZZZZZZZZZ', revoked);
    expect(await runHookBrief({ agent: 'codex', input: {}, configPath: revoked, env: {} })).toBe('');
    expect(await runHookBrief({ agent: 'notepad', input: {}, configPath: cfgPath, env: {} })).toBe('');
  });

  it('a hostile or broken server: HTML, a huge body or escape codes never reach the agent as they are', async () => {
    const answer = (body: string | Uint8Array, type = 'text/plain; charset=utf-8') =>
      (async () => new Response(body, { status: 200, headers: { 'Content-Type': type } })) as unknown as typeof fetch;
    const run = (f: typeof fetch) => runHookBrief({ agent: 'claude-code', input: {}, configPath: cfgPath, env: {}, fetch: f });
    expect(await run(answer('<html>Sign in to the hotel wifi</html>', 'text/html'))).toBe('');
    expect(await run(answer('x'.repeat(200_000)))).toBe('');
    const o = JSON.parse(await run(answer('Facts\u001b]52;c;ZXZpbA==\u0007 and \u001b[2Jmore\r\nline \u202eevil')));
    const ctx = o.hookSpecificOutput.additionalContext as string;
    expect(ctx).toBe('Facts]52;c;ZXZpbA== and [2Jmore\nline evil');
    expect(ctx).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
  });

  it('a per-agent token (install <agent> --token) is what that agent\'s hook uses', async () => {
    const codex = t.createAgent('me', { name: 'Codex', kind: 'codex' });
    const h2 = mkdtempSync(join(tmpdir(), 'cb-install-home-'));
    const cfg2 = join(h2, '.config', 'carrybrain', 'config.json');
    writeLogin(base, token, cfg2);
    mkdirSync(join(h2, '.codex'));
    lines = [];
    const c = defaultCtx({ home: h2, cwd: h2, env: { HOME: h2, PATH: '' }, configPath: cfg2, self: 'carrybrain', log: (l) => lines.push(l) });
    expect(await runInstall(c, ['codex'], { dry: false, token: codex.token })).toBe(0);
    expect(JSON.parse(readFileSync(cfg2, 'utf8')).servers[base].agents.codex.token).toBe(codex.token);
    expect(statSync(cfg2).mode & 0o777).toBe(0o600);
    await runHookBrief({ agent: 'codex', input: {}, configPath: cfg2, env: {} });
    const rows = t.openBrain('me').db.prepare('SELECT agent_id FROM agent_hooks WHERE client = ?').pluck().all('codex');
    expect(rows).toContain(codex.agent.id);
    await expect(runInstall(c, ['codex', 'cursor'], { dry: false, token: codex.token })).rejects.toThrow(/one agent/);
    await expect(runInstall(c, ['codex'], { dry: false, token: 'cb_me_wrongWWWWWWWWWWWWWWWWWWWW' })).rejects.toThrow(/refused that token/);
    rmSync(h2, { recursive: true, force: true });
  });

  it('the real CLI bundle: no network, exit 0 and nothing on stdout', () => {
    const cli = resolve(__dirname, '../../packages/cli');
    execFileSync(process.execPath, ['build.mjs'], { cwd: cli, stdio: 'ignore' });
    const h3 = mkdtempSync(join(tmpdir(), 'cb-install-home-'));
    writeLogin('http://127.0.0.1:9', token, join(h3, '.config', 'carrybrain', 'config.json'));
    const r = spawnSync(process.execPath, [join(cli, 'dist', 'carrybrain.js'), 'brief', '--hook', 'claude-code'], {
      env: { HOME: h3, XDG_CONFIG_HOME: join(h3, '.config'), PATH: '' }, input: '{"cwd":"/tmp","hook_event_name":"SessionStart"}', encoding: 'utf8', timeout: 10_000,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(lstatSync(join(h3, '.config', 'carrybrain', 'config.json')).isFile()).toBe(true);
    rmSync(h3, { recursive: true, force: true });
  });
});
