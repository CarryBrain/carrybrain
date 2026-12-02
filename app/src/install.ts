// carrybrain install / uninstall / status / brief --hook (spec 6.21, "always reads the brain").
// Registers the CarryBrain MCP server with each coding agent on this computer and adds a session-start hook that
// loads the brief, so every session starts with it. Research and sources: docs/research-autoload-scan.md.
// The standalone CLI (packages/cli) bundles this file: node: built-ins only, no server code.
//
// Rules for every file this touches (spec 6.21):
//   - Merge only. Our entry is found by a marker (the MCP server name "carrybrain", a hook whose command runs
//     "carrybrain … brief --hook", the "# carrybrain:start/end" lines in TOML), never by position.
//   - One backup, <file>.carrybrain.bak, before the first change. Never a second one.
//   - A file that isn't valid JSON, is a symlink or isn't a regular file is never edited: the steps are printed.
//   - Idempotent: a second run changes nothing. Uninstall removes exactly our entries; when nothing else changed since
//     the backup, the file is put back byte for byte.
//   - The token stays in ~/.config/carrybrain/config.json (mode 600). Hooks need none. MCP configs get it only in the
//     user's own files (never a project file), new files are created with mode 600, and readable ones get a warning.

import { spawnSync } from 'node:child_process';
import {
  accessSync, chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeSync, type Stats,
} from 'node:fs';
import { homedir, hostname as osHostname } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve, sep, win32 } from 'node:path';
import { BRIEF_CLOSING, PRECOMPACT_NOTE } from './briefclose.js';
import { HOUSE_RULE, helperRule } from './snippets.js';
import { assertSafeUrl, baseUrl, findRepoRoot, readUserConfig, userConfigPath, type UserConfig } from './sync.js';

// ---------------------------------------------------------------- context (everything a test replaces)

export interface RunResult { status: number; stdout: string; stderr: string }

export interface Ctx {
  home: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  log: (line: string) => void;
  /** The full path of an executable on PATH, or null. */
  which: (cmd: string) => string | null;
  /** Runs a command without a shell; input goes to its stdin (how the token reaches claude mcp add-json). */
  run: (cmd: string, args: string[], input?: string) => RunResult;
  /** How a hook runs this CLI: the absolute path of the carrybrain on PATH when that is us, else node plus this script's path. */
  self: string;
  /** Set when this CLI runs from a cache that can be deleted (npx and the like): install refuses, see ephemeralScript(). */
  ephemeral: string | null;
  configPath: string;
  fetch: typeof fetch;
}

export function defaultCtx(over: Partial<Ctx> = {}): Ctx {
  const env = over.env ?? process.env;
  const home = over.home ?? env.HOME ?? homedir();
  const platform = over.platform ?? process.platform;
  const which = over.which ?? ((cmd: string) => findOnPath(cmd, env, platform));
  return {
    home, cwd: over.cwd ?? process.cwd(), env, platform,
    log: over.log ?? ((l) => console.log(l)),
    which,
    run: over.run ?? ((cmd, args, input) => {
      // Never a shell, on Windows too (a shell would split and expand the arguments): an npm .cmd shim runs as node
      // plus the script it names.
      const exe = platform === 'win32' ? winCommand(cmd, args) : [cmd, args] as [string, string[]];
      if (!exe) return { status: 1, stdout: '', stderr: `${cmd} can't be run without a shell` };
      const r = spawnSync(exe[0], exe[1], { encoding: 'utf8', timeout: 30_000, shell: false, env, input, windowsHide: true });
      return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr || (r.error ? r.error.message : '') };
    }),
    self: over.self ?? selfCommand(which),
    ephemeral: over.ephemeral !== undefined ? over.ephemeral : ephemeralScript(),
    configPath: over.configPath ?? userConfigPath(env),
    fetch: over.fetch ?? fetch,
  };
}

/** An executable on PATH (no shell, no symlink tricks needed: the OS resolves the link when it runs it). */
export function findOnPath(cmd: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const exts = platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const p = join(dir, cmd + ext);
      try {
        if (!lstatOrNull(p)) continue;
        accessSync(p, constants.X_OK);
        return p;
      } catch { /* next */ }
    }
  }
  return null;
}

/**
 * Windows, without a shell: an .exe runs as is; an npm .cmd/.bat shim ("%dp0%\\node_modules\\…\\cli.js" %*) runs as
 * this node plus that script. null for any other batch file (it can't run without cmd.exe).
 */
export function winCommand(cmd: string, args: string[], readText: (p: string) => string = (p) => readFileSync(p, 'utf8')): [string, string[]] | null {
  if (!/\.(cmd|bat)$/i.test(cmd)) return [cmd, args];
  let text: string;
  try { text = readText(cmd); } catch { return null; }
  const m = /"%~?dp0%?\\?([^"%]+\.[cm]?js)"/i.exec(text);
  return m ? [process.execPath, [win32.join(win32.dirname(cmd), m[1]), ...args]] : null;
}

const q = (s: string) => (/^[\w./:@=-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, '\\$1')}"`);

/**
 * The command a hook runs. When the carrybrain on PATH is this very script (the npm name "carrybrain" belongs to an
 * unrelated package), its absolute path: after npm install -g that is the bin link (/opt/homebrew/bin/carrybrain,
 * ~/.nvm/versions/node/v22.x/bin/carrybrain), which npm update -g keeps in place, and a hook doesn't depend on the
 * agent's PATH. Otherwise node and the absolute path of this script, quoted.
 */
export function selfCommand(which: (cmd: string) => string | null = findOnPath, script = process.argv[1]): string {
  const onPath = which('carrybrain');
  try {
    if (onPath && script && realpathSync(onPath) === realpathSync(script)) return q(resolve(onPath));
  } catch { /* fall through */ }
  return `${q(process.execPath)} ${q(resolve(script ?? 'carrybrain.js'))}`;
}

/** Package runners that keep the package in a cache they may delete: npx (_npx), pnpm and yarn dlx, bunx. */
const EPHEMERAL = /[\\/](?:_npx|dlx|dlx-[^\\/]*|bunx-[^\\/]*)[\\/]/i;

/**
 * The script's path when it runs from such a cache, else null. A hook written from there would point at a file npm
 * can remove at any time, and every session of that agent would then start without the brain.
 */
export function ephemeralScript(script = process.argv[1]): string | null {
  if (!script) return null;
  let real = script;
  try { real = realpathSync(script); } catch { /* the path as given */ }
  return EPHEMERAL.test(script) || EPHEMERAL.test(real) ? real : null;
}

export const EPHEMERAL_MESSAGE = 'install writes hooks that run this CLI, and npx keeps it in a cache npm can delete.\n' +
  'Install it first: npm install -g @carrybrain/cli, then run carrybrain install';

/** Our hook handler, whatever path the CLI was run from: "... carrybrain[.js]["] brief --hook <agent>". */
export const OUR_HOOK = /(?:^|[\s"'/\\])carrybrain(?:\.js|\.mjs)?["']?\s+brief\s+--hook(?:\s|$)/;
export const MCP_NAME = 'carrybrain';
export const TOML_START = '# carrybrain:start (added by carrybrain install; carrybrain uninstall removes it)';
export const TOML_END = '# carrybrain:end';
/** Codex reads the token from this env var by default (not CARRYBRAIN_TOKEN, which carrybrain sync reads with a URL). */
export const CODEX_TOKEN_ENV = 'CARRYBRAIN_MCP_TOKEN';
export const MCP_TOKEN_FILE = 'mcp-token';
export const BACKUP_SUFFIX = '.carrybrain.bak';

// ---------------------------------------------------------------- the agents

export type AgentId = 'claude-code' | 'codex' | 'cursor' | 'gemini' | 'vscode' | 'devin' | 'cline' | 'antigravity' | 'claude-desktop' | 'grok' | 'openbot';

export interface AgentInfo {
  id: AgentId;
  name: string;
  /** Files are written for it. false: install prints the steps to do by hand. */
  auto: boolean;
  /** Hook output shape (brief --hook <id>). */
  hook?: 'claude' | 'cursor' | 'copilot';
}

export const AGENTS: AgentInfo[] = [
  { id: 'claude-code', name: 'Claude Code', auto: true, hook: 'claude' },
  { id: 'codex', name: 'Codex', auto: true, hook: 'claude' },
  { id: 'cursor', name: 'Cursor', auto: true, hook: 'cursor' },
  { id: 'gemini', name: 'Gemini CLI', auto: true, hook: 'claude' },
  { id: 'vscode', name: 'VS Code Copilot', auto: true, hook: 'copilot' },
  { id: 'devin', name: 'Devin Desktop', auto: false },
  { id: 'cline', name: 'Cline', auto: false },
  { id: 'antigravity', name: 'Antigravity CLI', auto: false },
  { id: 'claude-desktop', name: 'Claude Desktop', auto: false },
  { id: 'grok', name: 'Grok Bot', auto: false },
  { id: 'openbot', name: 'OpenBot', auto: false },
];

const ALIASES: Record<string, AgentId> = {
  claude: 'claude-code', 'claude-code': 'claude-code', claude_code: 'claude-code', claudecode: 'claude-code',
  codex: 'codex', cursor: 'cursor', 'cursor-agent': 'cursor', gemini: 'gemini', 'gemini-cli': 'gemini',
  vscode: 'vscode', 'vs-code': 'vscode', code: 'vscode', copilot: 'vscode', devin: 'devin', windsurf: 'devin',
  cline: 'cline', antigravity: 'antigravity', agy: 'antigravity', 'claude-desktop': 'claude-desktop',
  grok: 'grok', 'grok-bot': 'grok', grok_bot: 'grok', openbot: 'openbot',
};

export function agentById(name: string): AgentInfo {
  const id = ALIASES[name.trim().toLowerCase()];
  const a = AGENTS.find((x) => x.id === id);
  if (!a) throw new Error(`Unknown agent "${name}". Known: ${AGENTS.map((x) => x.id).join(', ')}.`);
  return a;
}

const paths = (ctx: Ctx) => {
  const claudeDir = ctx.env.CLAUDE_CONFIG_DIR || join(ctx.home, '.claude');
  const codexDir = ctx.env.CODEX_HOME || join(ctx.home, '.codex');
  const copilotDir = ctx.env.COPILOT_HOME || join(ctx.home, '.copilot');
  return {
    claudeDir, claudeSettings: join(claudeDir, 'settings.json'),
    claudeJson: ctx.env.CLAUDE_CONFIG_DIR ? join(ctx.env.CLAUDE_CONFIG_DIR, '.claude.json') : join(ctx.home, '.claude.json'),
    codexDir, codexConfig: join(codexDir, 'config.toml'), codexHooks: join(codexDir, 'hooks.json'),
    cursorDir: join(ctx.home, '.cursor'), cursorMcp: join(ctx.home, '.cursor', 'mcp.json'), cursorHooks: join(ctx.home, '.cursor', 'hooks.json'),
    geminiDir: join(ctx.home, '.gemini'), geminiSettings: join(ctx.home, '.gemini', 'settings.json'),
    copilotDir, copilotHook: join(copilotDir, 'hooks', 'carrybrain.json'),
  };
};

const isDir = (p: string) => { try { return lstatSync(p).isDirectory() || (lstatSync(p).isSymbolicLink() && existsSync(p)); } catch { return false; } };

/** Is the agent installed on this computer? A config folder or its command on PATH. */
export function detect(ctx: Ctx, id: AgentId): boolean {
  const p = paths(ctx);
  const h = (...parts: string[]) => isDir(join(ctx.home, ...parts));
  switch (id) {
    case 'claude-code': return !!ctx.which('claude') || isDir(p.claudeDir);
    case 'codex': return !!ctx.which('codex') || isDir(p.codexDir);
    case 'cursor': return !!ctx.which('cursor') || !!ctx.which('cursor-agent') || isDir(p.cursorDir);
    case 'gemini': return !!ctx.which('gemini') || existsSync(p.geminiSettings);
    case 'vscode': return !!ctx.which('code') || h('.vscode') || isDir(p.copilotDir);
    case 'devin': return !!ctx.which('devin') || h('.devin') || h('.config', 'devin') || h('.codeium', 'windsurf');
    case 'cline': return h('Documents', 'Cline') || h('.cline');
    case 'antigravity': return !!ctx.which('agy') || h('.gemini', 'antigravity');
    case 'claude-desktop': return h('Library', 'Application Support', 'Claude') || h('.config', 'Claude');
    default: return false; // cloud agents: only when named
  }
}

// ---------------------------------------------------------------- server and token

export interface Server { url: string; token: string; mcpUrl: string }

/**
 * The server and token to install with: --url/--token (or CARRYBRAIN_URL with --token), else the carrybrain login.
 * A token stored for one agent (install <agent> --token T) wins for that agent.
 */
export function resolveServer(ctx: Ctx, opts: { url?: string; token?: string; agent?: AgentId }): Server {
  const cfg = readUserConfig(ctx.configPath) as Cfg;
  const rawUrl = opts.url ?? ctx.env.CARRYBRAIN_URL ?? cfg.default_url;
  if (!rawUrl) throw new NotSignedIn('Not signed in. Run: carrybrain login (it opens a link to approve this computer).');
  const url = baseUrl(rawUrl);
  const saved = cfg.servers?.[url];
  const token = opts.token ?? (opts.agent ? saved?.agents?.[opts.agent]?.token : undefined) ?? saved?.token;
  if (!token) throw new NotSignedIn(`Not signed in to ${url}. Run: carrybrain login --url ${url}`);
  return { url, token, mcpUrl: `${url}/mcp` };
}

/** No login (and no --token): install offers the link sign-in first. */
export class NotSignedIn extends Error {}

type AgentEntry = { token?: string; minted?: boolean; agent_id?: number };
type Cfg = UserConfig & { servers?: Record<string, { token?: string; agents?: Record<string, AgentEntry> }> };

/** The key saved for one agent (install made it, or install <agent> --token), or null. */
export function agentEntry(ctx: Ctx, url: string, agent: AgentId): AgentEntry | null {
  const cfg = readUserConfig(ctx.configPath) as Cfg;
  return cfg.servers?.[baseUrl(url)]?.agents?.[agent] ?? null;
}

/** Saves a token for one agent next to the login, in the same file (mode 600). extra: minted keys remember their id. */
export function saveAgentToken(ctx: Ctx, url: string, agent: AgentId, token: string, extra: { minted?: boolean; agent_id?: number } = {}): void {
  assertSafeUrl(url);
  const cfg = readUserConfig(ctx.configPath) as Cfg;
  const base = baseUrl(url);
  const server = cfg.servers?.[base] ?? {};
  cfg.servers = { ...(cfg.servers ?? {}), [base]: { ...server, agents: { ...(server.agents ?? {}), [agent]: { token, ...extra } } } };
  if (!cfg.default_url) cfg.default_url = base;
  writePrivate(ctx.configPath, JSON.stringify(cfg, null, 2) + '\n');
}

/** Forgets one agent's own key (uninstall). */
export function dropAgentToken(ctx: Ctx, url: string, agent: AgentId): void {
  const cfg = readUserConfig(ctx.configPath) as Cfg;
  const base = baseUrl(url);
  const agents = cfg.servers?.[base]?.agents;
  if (!agents?.[agent]) return;
  delete agents[agent];
  if (!Object.keys(agents).length) delete cfg.servers![base].agents;
  writePrivate(ctx.configPath, JSON.stringify(cfg, null, 2) + '\n');
}

function writePrivate(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  atomicWrite(file, text, 0o600);
  chmodSync(file, 0o600);
}

// ---------------------------------------------------------------- safe file edits

export class Refused extends Error {}

const lstatOrNull = (p: string): Stats | null => { try { return lstatSync(p); } catch { return null; } };

export const tilde = (ctx: Pick<Ctx, 'home'>, p: string) => {
  const r = relative(ctx.home, p);
  return r && !r.startsWith('..') && !r.startsWith(sep) ? `~/${r.split(sep).join('/')}` : p;
};

function atomicWrite(file: string, text: string, mode: number) {
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), mode);
  try { writeSync(fd, text); } catch (e) { closeSync(fd); unlinkSync(tmp); throw e; }
  closeSync(fd);
  try { chmodSync(tmp, mode); renameSync(tmp, file); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
}

/** The file's text, or null when it doesn't exist. Refuses symlinks and anything that isn't a regular file. */
function readTarget(file: string): { text: string | null; mode: number } {
  const st = lstatOrNull(file);
  if (!st) return { text: null, mode: 0o600 };
  if (st.isSymbolicLink()) throw new Refused('is a symlink, so CarryBrain will not edit it');
  if (!st.isFile()) throw new Refused('is not a regular file');
  return { text: readFileSync(file, 'utf8'), mode: st.mode & 0o777 };
}

export type Status = 'created' | 'updated' | 'unchanged' | 'removed' | 'refused' | 'manual' | 'absent';
export interface Change { file: string; status: Status; what: string; note?: string; manual?: string[] }

interface WriteOpts { dry: boolean; uninstall?: boolean; isEmpty?: (data: any) => boolean }

/** Writes next text for a file we may edit: one backup first, then an atomic write keeping the file's mode. */
function commit(ctx: Ctx, file: string, before: { text: string | null; mode: number }, next: string | null, o: WriteOpts): Status {
  if (next === before.text) return 'unchanged';
  const status: Status = next === null ? 'removed' : before.text === null ? 'created' : 'updated';
  if (o.dry) return status;
  if (next === null) { unlinkSync(file); return status; }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const bak = file + BACKUP_SUFFIX;
  if (before.text !== null && !lstatOrNull(bak)) copyFileSync(file, bak, constants.COPYFILE_EXCL);
  atomicWrite(file, next, before.text === null ? 0o600 : before.mode);
  return status;
}

const indentOf = (text: string | null): string | number => {
  const m = text ? /^[{[][^\S\n]*\n([ \t]+)\S/.exec(text) : null;
  return m ? m[1] : 2;
};

const plain = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Edits a JSON file through mutate(data) (returns true when it changed something). Refuses invalid JSON, a top level
 * that isn't an object, symlinks. Uninstall: back to the backup's exact bytes when the result equals it, and the file
 * is removed when we created it and nothing else is in it now.
 */
function editJson(ctx: Ctx, file: string, mutate: (data: Record<string, any>) => boolean, o: WriteOpts): Status {
  const before = readTarget(file);
  if (before.text === null && o.uninstall) return 'absent';
  let data: Record<string, any> = {};
  if (before.text !== null && before.text.trim()) {
    try { data = JSON.parse(before.text); } catch { throw new Refused('is not valid JSON, so CarryBrain will not edit it'); }
    if (!plain(data)) throw new Refused('is not a JSON object, so CarryBrain will not edit it');
  }
  if (!mutate(data)) return 'unchanged';
  let next: string | null = JSON.stringify(data, null, indentOf(before.text)) + '\n';
  if (o.uninstall) {
    const bak = lstatOrNull(file + BACKUP_SUFFIX)?.isFile() ? readFileSync(file + BACKUP_SUFFIX, 'utf8') : null;
    let bakData: unknown;
    try { bakData = bak === null ? undefined : JSON.parse(bak); } catch { bakData = undefined; }
    if (bak !== null && same(bakData, data)) next = bak;
    else if (bak === null && o.isEmpty?.(data)) next = null;
  }
  return commit(ctx, file, before, next, o);
}

/** Warns when a file holding a token can be read by other users. */
function modeWarning(ctx: Ctx, file: string): string | null {
  const st = lstatOrNull(file);
  if (!st || ctx.platform === 'win32') return null;
  const t = tilde(ctx, file);
  const arg = t.startsWith('~/') ? `~/${q(t.slice(2))}` : q(t);
  return st.mode & 0o077 ? `${t} holds the token and other users on this computer can read it. Run: chmod 600 ${arg}` : null;
}

// ---------------------------------------------------------------- hook entries (JSON)

const hookCmd = (ctx: Ctx, agent: string) => `${ctx.self} brief --hook ${agent}`;
const isOurs = (h: unknown) => plain(h) && typeof h.command === 'string' && OUR_HOOK.test(h.command);

/**
 * Claude-style hook lists: event -> [{matcher?, hooks:[{type, command, timeout}]}]. Adds our handler (its own group,
 * no matcher) or updates it in place; removes extra copies of it. Returns true when the list changed.
 */
function upsertGrouped(hooks: Record<string, any>, event: string, handler: Record<string, unknown>): boolean {
  if (hooks[event] !== undefined && !Array.isArray(hooks[event])) throw new Refused(`has a "${event}" that isn't a list`);
  const list: any[] = hooks[event] ?? [];
  let found = false;
  let changed = false;
  for (const group of list) {
    if (!plain(group) || !Array.isArray(group.hooks)) continue;
    for (let i = group.hooks.length - 1; i >= 0; i--) {
      if (!isOurs(group.hooks[i])) continue;
      if (found) { group.hooks.splice(i, 1); changed = true; continue; }
      found = true;
      if (!same(group.hooks[i], handler)) { group.hooks[i] = handler; changed = true; }
    }
  }
  const kept = list.filter((g) => !(plain(g) && Array.isArray(g.hooks) && g.hooks.length === 0 && changed));
  if (!found) { kept.push({ hooks: [handler] }); changed = true; }
  if (changed) hooks[event] = kept;
  return changed;
}

/** Removes our handlers from a grouped event list; drops groups and the event key that end up empty. */
function removeGrouped(hooks: Record<string, any>, event: string): boolean {
  const list = hooks[event];
  if (!Array.isArray(list)) return false;
  let changed = false;
  const kept = list.filter((group) => {
    if (!plain(group) || !Array.isArray(group.hooks)) return true;
    const before = group.hooks.length;
    group.hooks = group.hooks.filter((h: unknown) => !isOurs(h));
    if (group.hooks.length === before) return true;
    changed = true;
    return group.hooks.length > 0;
  });
  if (!changed) return false;
  if (kept.length) hooks[event] = kept; else delete hooks[event];
  return true;
}

/** Flat hook lists (Cursor, Copilot): event -> [{command, ...}]. */
function upsertFlat(hooks: Record<string, any>, event: string, handler: Record<string, unknown>): boolean {
  if (hooks[event] !== undefined && !Array.isArray(hooks[event])) throw new Refused(`has a "${event}" that isn't a list`);
  const list: any[] = hooks[event] ?? [];
  const ours = list.map((h, i) => (isOurs(h) ? i : -1)).filter((i) => i >= 0);
  if (ours.length === 1 && same(list[ours[0]], handler)) return false;
  if (ours.length) {
    list[ours[0]] = handler;
    for (const i of ours.slice(1).reverse()) list.splice(i, 1);
  } else list.push(handler);
  hooks[event] = list;
  return true;
}

function removeFlat(hooks: Record<string, any>, event: string): boolean {
  const list = hooks[event];
  if (!Array.isArray(list) || !list.some(isOurs)) return false;
  const kept = list.filter((h) => !isOurs(h));
  if (kept.length) hooks[event] = kept; else delete hooks[event];
  return true;
}

const hooksObject = (data: Record<string, any>, create: boolean): Record<string, any> | null => {
  if (data.hooks === undefined) { if (!create) return null; data.hooks = {}; }
  if (!plain(data.hooks)) throw new Refused('has a "hooks" that isn\'t an object');
  return data.hooks;
};

const emptyObj = (d: Record<string, any>) => Object.keys(d).length === 0;
const emptyVersioned = (d: Record<string, any>) => Object.keys(d).every((k) => (k === 'version' && d.version === 1) || (k === 'hooks' && plain(d.hooks) && emptyObj(d.hooks)));

// ---------------------------------------------------------------- per agent

export interface InstallOpts {
  dry: boolean; project?: boolean; inlineToken?: boolean; url?: string; token?: string;
  /** No login yet: ask this, then run signIn (carrybrain login's link flow). Unset: say how to sign in. */
  confirm?: (question: string) => Promise<boolean>;
  signIn?: () => Promise<number>;
  /** The computer's name in each agent's key ("Claude Code on <hostname>"). */
  hostname?: string;
  /** Codex: also put the line that sets CARRYBRAIN_MCP_TOKEN in the shell profile (asked first, see runInstall). */
  profile?: boolean;
}

interface Plan { agent: AgentInfo; changes: Change[]; notes: string[] }

/** One file change, with refusals turned into printed manual steps. */
function step(ctx: Ctx, file: string, what: string, run: () => Status, manual: () => string[]): Change {
  try {
    return { file, what, status: run() };
  } catch (e) {
    if (e instanceof Refused) return { file, what, status: 'refused', note: `${tilde(ctx, file)} ${e.message}.`, manual: manual() };
    throw e;
  }
}

const jsonBlock = (o: unknown) => JSON.stringify(o, null, 2).split('\n');
/** A token in printed output: its readable prefix only (cb_me_…), never a random character. */
export const masked = (token: string) => `${/^cb_[A-Za-z0-9]+_/.exec(token)?.[0] ?? ''}…`;

function claudeHooks(ctx: Ctx) {
  return {
    start: { type: 'command', command: hookCmd(ctx, 'claude-code'), timeout: 10 },
    compact: { type: 'command', command: hookCmd(ctx, 'claude-code-precompact'), timeout: 10 },
  };
}

const reEscape = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Is word in text as a whole token (not the start of a longer one)? */
const hasWhole = (text: string, word: string) => new RegExp(reEscape(word) + '(?![A-Za-z0-9_\\-./%])').test(text);

function installClaude(ctx: Ctx, s: Server, o: InstallOpts): Plan {
  const p = paths(ctx);
  const changes: Change[] = [];
  const notes: string[] = [];
  // The token goes to claude on stdin (add-json -), never in the arguments, where ps would show it.
  const entry = JSON.stringify({ type: 'http', url: s.mcpUrl, headers: { Authorization: `Bearer ${s.token}` } });
  const addArgs = ['mcp', 'add-json', '--scope', 'user', MCP_NAME, '-'];
  const manualAdd = [`claude mcp add --scope user --transport http ${MCP_NAME} ${s.mcpUrl} --header "Authorization: Bearer <your token>"`];
  const claude = ctx.which('claude');
  if (!claude) {
    changes.push({ file: '~/.claude.json', what: 'MCP server', status: 'manual', note: "The claude command isn't on PATH, so add the server yourself:", manual: manualAdd });
  } else {
    const got = ctx.run(claude, ['mcp', 'get', MCP_NAME]);
    const has = got.status === 0;
    // claude mcp get prints the URL and the whole header: compare the whole token, not a prefix.
    const current = has && hasWhole(got.stdout, s.mcpUrl) && hasWhole(got.stdout, `Bearer ${s.token}`);
    if (current) changes.push({ file: '~/.claude.json', what: 'MCP server (claude mcp)', status: 'unchanged' });
    else if (o.dry) changes.push({ file: '~/.claude.json', what: `MCP server: claude ${addArgs.join(' ')} (the token on stdin)`, status: has ? 'updated' : 'created' });
    else {
      let r = ctx.run(claude, addArgs, entry);
      // An older entry is removed only once claude has shown it takes the new one from stdin ("already exists"), so a
      // refusal (claude reads no stdin inside an agent session) never leaves the user with no server at all.
      if (r.status !== 0 && has && /already exists/i.test(`${r.stderr}\n${r.stdout}`)) {
        ctx.run(claude, ['mcp', 'remove', MCP_NAME, '--scope', 'user']);
        r = ctx.run(claude, addArgs, entry);
      }
      if (r.status !== 0) {
        const why = cleanText((r.stderr || r.stdout).trim().split('\n')[0] ?? '').split(s.token).join(masked(s.token)).slice(0, 300);
        changes.push({ file: '~/.claude.json', what: 'MCP server', status: 'refused', note: `claude mcp add-json failed: ${why}`,
          manual: ['Run carrybrain install claude-code in a terminal of its own (not inside an agent session), or add it yourself:', ...manualAdd] });
      } else changes.push({ file: '~/.claude.json', what: 'MCP server (claude mcp add-json --scope user)', status: has ? 'updated' : 'created' });
    }
    const warn = modeWarning(ctx, p.claudeJson);
    if (warn) notes.push(warn);
  }
  const h = claudeHooks(ctx);
  changes.push(step(ctx, p.claudeSettings, 'session-start hook and pre-compaction note', () => editJson(ctx, p.claudeSettings, (d) => {
    const hooks = hooksObject(d, true)!;
    const a = upsertGrouped(hooks, 'SessionStart', h.start);
    const b = upsertGrouped(hooks, 'PreCompact', h.compact);
    return a || b;
  }, { dry: o.dry }), () => [`Add to "hooks" in ${tilde(ctx, p.claudeSettings)}:`, ...jsonBlock({ SessionStart: [{ hooks: [h.start] }], PreCompact: [{ hooks: [h.compact] }] })]));
  return { agent: agentById('claude-code'), changes, notes };
}

function uninstallClaude(ctx: Ctx, o: InstallOpts): Plan {
  const p = paths(ctx);
  const changes: Change[] = [];
  const claude = ctx.which('claude');
  if (claude && ctx.run(claude, ['mcp', 'get', MCP_NAME]).status === 0) {
    if (!o.dry) ctx.run(claude, ['mcp', 'remove', MCP_NAME, '--scope', 'user']);
    changes.push({ file: '~/.claude.json', what: 'MCP server (claude mcp remove)', status: 'removed' });
  }
  changes.push(step(ctx, p.claudeSettings, 'hooks', () => editJson(ctx, p.claudeSettings, (d) => {
    const hooks = hooksObject(d, false);
    if (!hooks) return false;
    const a = removeGrouped(hooks, 'SessionStart');
    const b = removeGrouped(hooks, 'PreCompact');
    if ((a || b) && emptyObj(hooks)) delete d.hooks;
    return a || b;
  }, { dry: o.dry, uninstall: true, isEmpty: emptyObj }), () => [`Remove the hooks whose command runs "carrybrain brief --hook" from ${tilde(ctx, p.claudeSettings)}.`]));
  return { agent: agentById('claude-code'), changes, notes: [] };
}

// ---- Codex: config.toml (a marked block) and hooks.json

export function codexBlock(s: Server, inline: boolean): string {
  return [TOML_START, `[mcp_servers.${MCP_NAME}]`, `url = ${JSON.stringify(s.mcpUrl)}`,
    inline ? `http_headers = { "Authorization" = ${JSON.stringify(`Bearer ${s.token}`)} }` : `bearer_token_env_var = "${CODEX_TOKEN_ENV}"`,
    TOML_END].join('\n');
}

/** A carrybrain server the user added by hand (no markers): we leave it alone. */
const TOML_THEIRS = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*"?${MCP_NAME}"?\\s*[\\].]|^\\s*mcp_servers\\s*\\.\\s*"?${MCP_NAME}"?\\s*[.=]`, 'm');

/** A "carrybrain = …" key inside a [mcp_servers] table: adding our [mcp_servers.carrybrain] would define it twice. */
function tomlTableHasOurKey(src: string): boolean {
  let table = '';
  for (const line of src.split(/\r?\n/)) {
    const head = /^\s*\[\s*([^\]]*?)\s*\]/.exec(line);
    if (head) { table = head[1].replace(/\s+/g, ''); continue; }
    if (table === 'mcp_servers' && new RegExp(`^\\s*["']?${MCP_NAME}["']?\\s*[.=]`).test(line)) return true;
    if (new RegExp(`^\\s*mcp_servers\\s*=\\s*\\{.*\\b${MCP_NAME}\\b`).test(line) && table === '') return true;
  }
  return false;
}

/** The new config.toml text with our block added, replaced or (block=null) removed. Throws Refused on broken markers. */
export function applyTomlBlock(text: string | null, block: string | null, backup: string | null = null): string | null {
  const src = text ?? '';
  const s = src.indexOf(TOML_START.split(' (')[0]);
  const e = src.indexOf(TOML_END);
  if ((s < 0) !== (e < 0) || (s >= 0 && e < s)) throw new Refused('has an incomplete "# carrybrain:start / end" block. Fix it by hand');
  if (s >= 0) {
    const lineEnd = src.indexOf('\n', e);
    const after = lineEnd < 0 ? src.length : lineEnd + 1;
    if (block !== null) return src.slice(0, s) + block + '\n' + src.slice(after);
    // Remove the block and the blank line install put before it.
    let start = s;
    if (src.slice(0, start).endsWith('\n\n')) start -= 1;
    const out = src.slice(0, start) + src.slice(after);
    if (backup !== null && out.trimEnd() === backup.trimEnd()) return backup;
    return out === '' && text !== null && backup === null ? null : out;
  }
  if (block === null) return text;
  if (TOML_THEIRS.test(src) || tomlTableHasOurKey(src)) throw new Refused(`already has a [mcp_servers.${MCP_NAME}] you added. CarryBrain left it alone`);
  const sep = src === '' ? '' : src.endsWith('\n\n') ? '' : src.endsWith('\n') ? '\n' : '\n\n';
  return `${src}${sep}${block}\n`;
}

function editToml(ctx: Ctx, file: string, block: string | null, o: WriteOpts): Status {
  const before = readTarget(file);
  if (before.text === null && block === null) return 'absent';
  const bak = lstatOrNull(file + BACKUP_SUFFIX)?.isFile() ? readFileSync(file + BACKUP_SUFFIX, 'utf8') : null;
  return commit(ctx, file, before, applyTomlBlock(before.text, block, bak), o);
}

// ---- Codex's key in the shell profile: a marked block, like config.toml's, so uninstall removes exactly it.

/** The profile a new terminal reads, by $SHELL: zsh ~/.zshrc, bash ~/.bashrc (~/.bash_profile on macOS). Else null. */
export function shellProfile(ctx: Ctx): string | null {
  if (ctx.platform === 'win32') return null;
  const sh = (ctx.env.SHELL ?? '').split('/').pop();
  if (sh === 'zsh') return join(ctx.env.ZDOTDIR || ctx.home, '.zshrc');
  if (sh === 'bash') return join(ctx.home, ctx.platform === 'darwin' ? '.bash_profile' : '.bashrc');
  return null;
}
const profileCandidates = (ctx: Ctx) => [...new Set([join(ctx.env.ZDOTDIR || ctx.home, '.zshrc'), join(ctx.home, '.bash_profile'), join(ctx.home, '.bashrc')])];
/** No token in the profile: it reads the mode-600 file at each new shell. */
const profileLine = (ctx: Ctx) => `export ${CODEX_TOKEN_ENV}="$(cat ${tilde(ctx, join(dirname(ctx.configPath), MCP_TOKEN_FILE)).replace(/^~/, '$HOME')} 2>/dev/null)"`;
const profileBlock = (ctx: Ctx) => `${TOML_START}\n${profileLine(ctx)}\n${TOML_END}`;
/** True when the profile already has our block (install then keeps it current without asking again). */
export function profileHasBlock(ctx: Ctx): boolean {
  const f = shellProfile(ctx);
  if (!f) return false;
  try { return readFileSync(f, 'utf8').includes(TOML_START.split(' (')[0]); } catch { return false; }
}

function installCodex(ctx: Ctx, s: Server, o: InstallOpts): Plan {
  const p = paths(ctx);
  const changes: Change[] = [];
  const notes: string[] = [];
  const block = codexBlock(s, !!o.inlineToken);
  changes.push(step(ctx, p.codexConfig, 'MCP server', () => editToml(ctx, p.codexConfig, block, { dry: o.dry }),
    () => [`Add to ${tilde(ctx, p.codexConfig)}:`, ...codexBlock({ ...s, token: '<your token>' }, !!o.inlineToken).split('\n').slice(1, -1)]));
  if (o.inlineToken) {
    const warn = modeWarning(ctx, p.codexConfig);
    if (warn) notes.push(warn);
  } else {
    const tokenFile = join(dirname(ctx.configPath), MCP_TOKEN_FILE);
    const before = readTarget(tokenFile);
    const status: Status = before.text === s.token + '\n' ? 'unchanged' : before.text === null ? 'created' : 'updated';
    // Written directly (mode 600), with no .carrybrain.bak: a backup would keep an old token after uninstall.
    if (!o.dry && status !== 'unchanged') writePrivate(tokenFile, s.token + '\n');
    changes.push({ file: tokenFile, what: 'token for Codex (mode 600)', status });
    const profile = o.profile ? shellProfile(ctx) : null;
    if (profile) {
      const st = step(ctx, profile, `sets ${CODEX_TOKEN_ENV} for Codex`, () => editToml(ctx, profile, profileBlock(ctx), { dry: o.dry }),
        () => [`Add to ${tilde(ctx, profile)}:`, `  ${profileLine(ctx)}`]);
      changes.push(st);
      if (ctx.env[CODEX_TOKEN_ENV] !== s.token && st.status !== 'refused') notes.push('Open a new terminal before you start Codex, so it has the key.');
    } else if (ctx.env[CODEX_TOKEN_ENV] !== s.token) {
      notes.push(`Codex reads the token from ${CODEX_TOKEN_ENV}. Add this line to your shell profile, then restart Codex:`,
        `  export ${CODEX_TOKEN_ENV}="$(cat ${tilde(ctx, tokenFile)})"`,
        '  (Or run carrybrain install codex --inline-token to put the token in config.toml instead.)');
    }
  }
  const handler = { type: 'command', command: hookCmd(ctx, 'codex'), timeout: 10 };
  const hook = step(ctx, p.codexHooks, 'session-start hook', () => editJson(ctx, p.codexHooks, (d) => upsertGrouped(hooksObject(d, true)!, 'SessionStart', handler), { dry: o.dry }),
    () => [`Add to ${tilde(ctx, p.codexHooks)}:`, ...jsonBlock({ hooks: { SessionStart: [{ hooks: [handler] }] } })]);
  changes.push(hook);
  if (hook.status === 'created' || hook.status === 'updated') notes.push('Codex runs a new hook only after you trust it once: start Codex and run /hooks.');
  return { agent: agentById('codex'), changes, notes };
}

function uninstallCodex(ctx: Ctx, o: InstallOpts): Plan {
  const p = paths(ctx);
  const changes: Change[] = [];
  for (const f of profileCandidates(ctx)) {
    const c = step(ctx, f, `the ${CODEX_TOKEN_ENV} line`, () => editToml(ctx, f, null, { dry: o.dry, uninstall: true }),
      () => [`Remove the lines from "${TOML_START.split(' (')[0]}" to "${TOML_END}" in ${tilde(ctx, f)}.`]);
    if (c.status !== 'absent' && c.status !== 'unchanged') changes.push(c);
  }
  changes.push(step(ctx, p.codexConfig, 'MCP server', () => editToml(ctx, p.codexConfig, null, { dry: o.dry, uninstall: true }),
    () => [`Remove the lines from "${TOML_START.split(' (')[0]}" to "${TOML_END}" in ${tilde(ctx, p.codexConfig)}.`]));
  const tokenFile = join(dirname(ctx.configPath), MCP_TOKEN_FILE);
  if (lstatOrNull(tokenFile)?.isFile()) {
    if (!o.dry) unlinkSync(tokenFile);
    changes.push({ file: tokenFile, what: 'token for Codex', status: 'removed' });
  }
  changes.push(step(ctx, p.codexHooks, 'session-start hook', () => editJson(ctx, p.codexHooks, (d) => {
    let changed = false;
    const hooks = hooksObject(d, false);
    if (hooks) { changed = removeGrouped(hooks, 'SessionStart'); if (changed && emptyObj(hooks)) delete d.hooks; }
    // A file in the older shape (events at the top level) may hold our handler too.
    if (removeGrouped(d, 'SessionStart')) changed = true;
    return changed;
  }, { dry: o.dry, uninstall: true, isEmpty: emptyObj }), () => [`Remove the hook whose command runs "carrybrain brief --hook" from ${tilde(ctx, p.codexHooks)}.`]));
  return { agent: agentById('codex'), changes, notes: [] };
}

// ---- Cursor: ~/.cursor/mcp.json and hooks.json (user; --project also the repo's .cursor/hooks.json)

const cursorHook = (ctx: Ctx) => ({ command: hookCmd(ctx, 'cursor'), timeout: 10 });

function cursorHookEdit(ctx: Ctx, file: string, o: WriteOpts, remove: boolean): Status {
  return editJson(ctx, file, (d) => {
    if (d.version !== undefined && d.version !== 1) throw new Refused(`has "version": ${JSON.stringify(d.version)}, not 1`);
    if (remove) {
      const hooks = hooksObject(d, false);
      return !!hooks && removeFlat(hooks, 'sessionStart');
    }
    const fresh = d.version === undefined;
    if (fresh) d.version = 1;
    return upsertFlat(hooksObject(d, true)!, 'sessionStart', cursorHook(ctx)) || fresh;
  }, { ...o, isEmpty: emptyVersioned });
}

function projectRoot(ctx: Ctx): string {
  const { root } = findRepoRoot(ctx.cwd);
  return root;
}

function installCursor(ctx: Ctx, s: Server, o: InstallOpts): Plan {
  const p = paths(ctx);
  const changes: Change[] = [];
  const notes: string[] = [];
  const server = { url: s.mcpUrl, headers: { Authorization: `Bearer ${s.token}` } };
  changes.push(step(ctx, p.cursorMcp, 'MCP server', () => editJson(ctx, p.cursorMcp, (d) => {
    if (d.mcpServers !== undefined && !plain(d.mcpServers)) throw new Refused('has an "mcpServers" that isn\'t an object');
    d.mcpServers ??= {};
    if (same(d.mcpServers[MCP_NAME], server)) return false;
    d.mcpServers[MCP_NAME] = server;
    return true;
  }, { dry: o.dry }), () => [`Add to "mcpServers" in ${tilde(ctx, p.cursorMcp)}:`, ...jsonBlock({ [MCP_NAME]: { ...server, headers: { Authorization: 'Bearer <your token>' } } })]));
  const warn = modeWarning(ctx, p.cursorMcp);
  if (warn) notes.push(warn);
  const manual = (file: string) => () => [`Add to ${file}:`, ...jsonBlock({ version: 1, hooks: { sessionStart: [cursorHook(ctx)] } })];
  changes.push(step(ctx, p.cursorHooks, 'session-start hook', () => cursorHookEdit(ctx, p.cursorHooks, { dry: o.dry }, false), manual(tilde(ctx, p.cursorHooks))));
  if (o.project) {
    const file = join(projectRoot(ctx), '.cursor', 'hooks.json');
    changes.push(step(ctx, file, 'session-start hook (this repo, for cursor-agent)', () => cursorHookEdit(ctx, file, { dry: o.dry }, false), manual(file)));
  } else notes.push("The cursor-agent CLI reads only the repo's .cursor/hooks.json: run carrybrain install cursor --project in each repo where you use it.");
  return { agent: agentById('cursor'), changes, notes };
}

function uninstallCursor(ctx: Ctx, o: InstallOpts): Plan {
  const p = paths(ctx);
  const changes: Change[] = [];
  changes.push(step(ctx, p.cursorMcp, 'MCP server', () => editJson(ctx, p.cursorMcp, (d) => {
    if (!plain(d.mcpServers) || !(MCP_NAME in d.mcpServers)) return false;
    delete d.mcpServers[MCP_NAME];
    if (emptyObj(d.mcpServers)) delete d.mcpServers;
    return true;
  }, { dry: o.dry, uninstall: true, isEmpty: emptyObj }), () => [`Remove "${MCP_NAME}" from "mcpServers" in ${tilde(ctx, p.cursorMcp)}.`]));
  const files = [p.cursorHooks, ...(o.project ? [join(projectRoot(ctx), '.cursor', 'hooks.json')] : [])];
  for (const f of files) {
    changes.push(step(ctx, f, 'session-start hook', () => cursorHookEdit(ctx, f, { dry: o.dry, uninstall: true }, true),
      () => [`Remove the sessionStart hook whose command runs "carrybrain brief --hook" from ${f}.`]));
  }
  return { agent: agentById('cursor'), changes, notes: [] };
}

// ---- Gemini CLI: ~/.gemini/settings.json (mcpServers.httpUrl, hooks.SessionStart with a timeout in ms)

const geminiHook = (ctx: Ctx) => ({ name: MCP_NAME, type: 'command', command: hookCmd(ctx, 'gemini'), timeout: 10_000 });

function installGemini(ctx: Ctx, s: Server, o: InstallOpts): Plan {
  const p = paths(ctx);
  const server = { httpUrl: s.mcpUrl, headers: { Authorization: `Bearer ${s.token}` } };
  const notes: string[] = [];
  const change = step(ctx, p.geminiSettings, 'MCP server and session-start hook', () => editJson(ctx, p.geminiSettings, (d) => {
    if (d.mcpServers !== undefined && !plain(d.mcpServers)) throw new Refused('has an "mcpServers" that isn\'t an object');
    d.mcpServers ??= {};
    let changed = false;
    if (!same(d.mcpServers[MCP_NAME], server)) { d.mcpServers[MCP_NAME] = server; changed = true; }
    if (upsertGrouped(hooksObject(d, true)!, 'SessionStart', geminiHook(ctx))) changed = true;
    return changed;
  }, { dry: o.dry }), () => [`Add to ${tilde(ctx, p.geminiSettings)}:`, ...jsonBlock({ mcpServers: { [MCP_NAME]: { ...server, headers: { Authorization: 'Bearer <your token>' } } }, hooks: { SessionStart: [{ hooks: [geminiHook(ctx)] }] } })]);
  const warn = modeWarning(ctx, p.geminiSettings);
  if (warn) notes.push(warn);
  return { agent: agentById('gemini'), changes: [change], notes };
}

function uninstallGemini(ctx: Ctx, o: InstallOpts): Plan {
  const p = paths(ctx);
  return { agent: agentById('gemini'), notes: [], changes: [step(ctx, p.geminiSettings, 'MCP server and hook', () => editJson(ctx, p.geminiSettings, (d) => {
    let changed = false;
    if (plain(d.mcpServers) && MCP_NAME in d.mcpServers) { delete d.mcpServers[MCP_NAME]; if (emptyObj(d.mcpServers)) delete d.mcpServers; changed = true; }
    const hooks = hooksObject(d, false);
    if (hooks && removeGrouped(hooks, 'SessionStart')) { changed = true; if (emptyObj(hooks)) delete d.hooks; }
    return changed;
  }, { dry: o.dry, uninstall: true, isEmpty: emptyObj }), () => [`Remove "${MCP_NAME}" and our SessionStart hook from ${tilde(ctx, p.geminiSettings)}.`])] };
}

// ---- VS Code Copilot: our own hook file. Its MCP file isn't confirmed in the docs yet, so that part is printed.

const copilotFile = (ctx: Ctx) => ({ version: 1, hooks: { sessionStart: [{ type: 'command', command: hookCmd(ctx, 'vscode'), timeoutSec: 10 }] } });

function installVscode(ctx: Ctx, s: Server, o: InstallOpts): Plan {
  const p = paths(ctx);
  const changes: Change[] = [step(ctx, p.copilotHook, 'session-start hook', () => {
    const before = readTarget(p.copilotHook);
    return commit(ctx, p.copilotHook, before, JSON.stringify(copilotFile(ctx), null, 2) + '\n', { dry: o.dry });
  }, () => [`Create ${tilde(ctx, p.copilotHook)} with:`, ...jsonBlock(copilotFile(ctx))])];
  changes.push({ file: 'VS Code', what: 'MCP server', status: 'manual', note: 'Add the MCP server in VS Code (MCP: Add Server, HTTP), or run:',
    manual: [`code --add-mcp '${JSON.stringify({ name: MCP_NAME, type: 'http', url: s.mcpUrl, headers: { Authorization: 'Bearer <your token>' } })}'`] });
  return { agent: agentById('vscode'), changes, notes: [] };
}

function uninstallVscode(ctx: Ctx, o: InstallOpts): Plan {
  const p = paths(ctx);
  return { agent: agentById('vscode'), notes: existsSync(p.copilotHook) ? ['Remove the carrybrain server in VS Code yourself (MCP: List Servers).'] : [], changes: [step(ctx, p.copilotHook, 'session-start hook', () => {
    const before = readTarget(p.copilotHook);
    if (before.text === null) return 'absent';
    let d: any;
    try { d = JSON.parse(before.text); } catch { throw new Refused('is not valid JSON, so CarryBrain will not remove it'); }
    if (!JSON.stringify(d).match(/brief --hook/)) throw new Refused("wasn't written by CarryBrain, so it was left alone");
    return commit(ctx, p.copilotHook, before, null, { dry: o.dry });
  }, () => [`Delete ${tilde(ctx, p.copilotHook)}.`])] };
}

// ---- agents whose formats aren't confirmed: print the steps, change nothing

function manualSteps(ctx: Ctx, id: AgentId, s: Server | null): string[] {
  const url = s?.mcpUrl ?? '<your CarryBrain address>/mcp';
  const header = 'Authorization: Bearer <your token>';
  const rule = `House rule for its instructions: "${HOUSE_RULE}"`;
  switch (id) {
    case 'devin': return [`Add a remote MCP server in ~/.config/devin/mcp_config.json: {"mcpServers":{"${MCP_NAME}":{"url":"${url}","transport":"http","headers":{"Authorization":"Bearer <your token>"}}}}`,
      'Devin Desktop also runs the Claude Code hooks in ~/.claude/settings.json, so carrybrain install claude-code covers its session start.', rule];
    case 'cline': return [`In Cline, MCP Servers, Remote: name ${MCP_NAME}, type Streamable HTTP, URL ${url}, header ${header}.`, rule];
    case 'antigravity': return [`Add to ~/.gemini/config/mcp_config.json: {"mcpServers":{"${MCP_NAME}":{"serverUrl":"${url}","headers":{"Authorization":"Bearer <your token>"}}}}`, rule];
    case 'claude-desktop': return [`In Claude: Settings, Connectors, Add custom connector. URL ${url}, request header ${header}.`, rule];
    case 'grok': return [
      `Grok Bot (desktop): Connect apps, then Add a custom connector. Name ${MCP_NAME}, type Remote HTTPS, server URL ${url}, HTTP header ${header}.`,
      `Grok on grok.com: Connectors (grok.com/connectors), New Connector, Custom, with the URL ${url}?token=<your token> (it takes a URL and its own sign-in, no header).`,
      'grok.com refuses localhost and private addresses: CarryBrain needs a public https address there (hosted, or a tunnel).', rule];
    case 'openbot': return openbotSteps(s?.mcpUrl ?? null);
    default: return [];
  }
}

/**
 * OpenBot (openbot.run, github.com/nightly-labs/openbot) runs agent CLIs on this computer as teammates: Codex, Claude
 * Code, Gemini, Cursor, OpenCode and others. Read from its source (29 Nov 2026):
 *   - Codex teammates use ~/.codex (OpenBot adds its own MCP servers to yours), so carrybrain install codex covers them.
 *   - Claude Code teammates get only OpenBot's own MCP servers (strictMcpConfig), and load ~/.claude (CLAUDE.md, hooks)
 *     only when "Use my Claude Code setup" is on in OpenBot (off by default). With it on, the session-start hook from
 *     carrybrain install claude-code runs; to save, add CarryBrain in OpenBot's Connectors and MCP servers.
 *   - Every process OpenBot starts has OPENBOT_AGENT_PROCESS=1, so the hook reports those reads as "openbot".
 * The house rule in each teammate's instructions is the backup.
 */
export function openbotSteps(mcpUrl: string | null): string[] {
  const url = mcpUrl ?? '<your CarryBrain address>/mcp';
  return [
    'OpenBot runs Codex, Claude Code and other agent CLIs on this computer, and they use their own setup:',
    '  Codex teammates read ~/.codex, so carrybrain install codex covers them.',
    '  Claude Code teammates read ~/.claude only with "Use my Claude Code setup" on in OpenBot\'s settings: turn it on, and',
    '  carrybrain install claude-code covers their session start. To let them save, also add CarryBrain in OpenBot under',
    `  Connectors and MCP servers (a custom MCP server): URL ${url}, header Authorization: Bearer <your token>.`,
    "Then paste this line into each OpenBot teammate's instructions, with its own name, so it saves what it learns:",
    `  ${helperRule('Reviewer')}`,
  ];
}

// ---------------------------------------------------------------- one key per agent (spec 6.21)

/** The agent kind each installed agent gets on the server. */
const SERVER_KIND: Partial<Record<AgentId, string>> = { 'claude-code': 'claude_code', codex: 'codex', cursor: 'cursor', gemini: 'gemini', vscode: 'other' };

async function callJson(ctx: Ctx, url: string, token: string, method: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await ctx.fetch(url, {
    method, signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

/**
 * The key one agent is installed with. Its own key when it has one that still works; else a new one made with the
 * login key (POST /agent/agents, only a login from the link sign-in may), so each agent shows and can be revoked on its
 * own; else the login key, shared (a --token login can't make keys). Dry runs make nothing.
 */
/** The ids of the keys this login made that are still live; null when that can't be told (offline, an older server). */
async function liveKeys(ctx: Ctx, login: Server): Promise<Set<number> | null> {
  let r: { status: number; data: any };
  try { r = await callJson(ctx, `${login.url}/agent/agents`, login.token, 'GET'); } catch { return null; }
  if (r.status === 401) throw new Error('The server refused your login key (revoked?). Run carrybrain login again.');
  if (r.status !== 200 || !Array.isArray(r.data?.agents)) return null;
  return new Set(r.data.agents.map((x: any) => Number(x?.id)));
}

async function keyFor(ctx: Ctx, a: AgentInfo, o: InstallOpts, notes: string[], live: { ids?: Set<number> | null }): Promise<{ server: Server; change?: Change }> {
  const login = resolveServer(ctx, { url: o.url });
  const own = agentEntry(ctx, login.url, a.id);
  if (own?.token) {
    if (!own.minted || o.dry) return { server: { ...login, token: own.token } };
    // A key install made: still live? Asked with the login key, once per run, so the agent's own key isn't touched
    // (that would look like the agent reading the brain). Revoked (on the Connect page, or with the login key): made again.
    live.ids ??= await liveKeys(ctx, login);
    if (live.ids === null || live.ids.has(Number(own.agent_id))) return { server: { ...login, token: own.token } };
    dropAgentToken(ctx, login.url, a.id);
  }
  if (o.dry) return { server: login, change: { file: 'CarryBrain', what: `its own key "${a.name} on ${o.hostname ?? osHostname()}"`, status: 'created' } };
  let r: { status: number; data: any };
  try {
    r = await callJson(ctx, `${login.url}/agent/agents`, login.token, 'POST', { name: `${a.name} on ${cleanText(o.hostname ?? osHostname()).slice(0, 40)}`, kind: SERVER_KIND[a.id] ?? 'other' });
  } catch {
    // Offline (or the server is down): install still works with the login key; the next install gives it its own.
    const note = `Couldn't reach ${login.url} to make a key per agent, so this uses your login key for now. Run carrybrain install again later to give each agent its own.`;
    if (!notes.includes(note)) notes.push(note);
    return { server: login };
  }
  if (r.status === 401) throw new Error('The server refused your login key (revoked?). Run carrybrain login again.');
  if (r.status === 201 && typeof r.data?.token === 'string' && /^cb_[a-z0-9-]{1,64}_[A-Za-z0-9_-]{32,}$/.test(r.data.token)) {
    saveAgentToken(ctx, login.url, a.id, r.data.token, { minted: true, agent_id: Number(r.data.agent?.id) });
    return { server: { ...login, token: r.data.token }, change: { file: 'CarryBrain', what: `its own key "${cleanText(String(r.data.agent?.name ?? a.name)).slice(0, 80)}"; revoke it on the Connect page`, status: 'created' } };
  }
  if (r.data?.code === 'not_mint' || r.status === 404) {
    // A login made with --token (a key from the Connect page), or a server from before per-agent keys: share it.
    if (!notes.includes(SHARED_NOTE)) notes.push(SHARED_NOTE);
    return { server: login };
  }
  throw new Error(cleanText(String(r.data?.error ?? `The server answered ${r.status} when making a key for ${a.name}.`)).slice(0, 300));
}

const SHARED_NOTE = 'Every agent shares your login key (it was made with --token). Run carrybrain login to sign in with a link, then install again: each agent gets its own key you can revoke on its own.';

/** Uninstall: revokes the key install made for this agent (with the login key) and forgets it here. */
async function dropKey(ctx: Ctx, a: AgentInfo, o: InstallOpts): Promise<Change | null> {
  let login: Server;
  try { login = resolveServer(ctx, { url: o.url }); } catch { return null; }
  const own = agentEntry(ctx, login.url, a.id);
  if (!own?.token || !own.minted) return null;
  if (o.dry) return { file: 'CarryBrain', what: 'its own key (revoked on the server)', status: 'removed' };
  let revoked = false;
  if (Number.isInteger(own.agent_id)) {
    try { revoked = [200, 404].includes((await callJson(ctx, `${login.url}/agent/agents/${own.agent_id}`, login.token, 'DELETE')).status); } catch { revoked = false; }
  }
  dropAgentToken(ctx, login.url, a.id);
  return revoked
    ? { file: 'CarryBrain', what: 'its own key (revoked on the server)', status: 'removed' }
    : { file: 'CarryBrain', what: 'its own key', status: 'removed', note: `Couldn't reach the server to revoke it: revoke "${a.name}" on the Connect page.` };
}

// ---------------------------------------------------------------- the commands

const INSTALLERS: Partial<Record<AgentId, { install: (ctx: Ctx, s: Server, o: InstallOpts) => Plan; uninstall: (ctx: Ctx, o: InstallOpts) => Plan }>> = {
  'claude-code': { install: installClaude, uninstall: uninstallClaude },
  codex: { install: installCodex, uninstall: uninstallCodex },
  cursor: { install: installCursor, uninstall: uninstallCursor },
  gemini: { install: installGemini, uninstall: uninstallGemini },
  vscode: { install: installVscode, uninstall: uninstallVscode },
};

const VERB: Record<Status, [string, string]> = {
  created: ['created', 'would create'], updated: ['updated', 'would update'], unchanged: ['unchanged', 'unchanged'],
  removed: ['removed', 'would remove'], refused: ['not changed', 'not changed'], manual: ['do by hand', 'do by hand'], absent: ['not there', 'not there'],
};

function report(ctx: Ctx, plans: Plan[], dry: boolean): number {
  let bad = 0;
  for (const p of plans) {
    ctx.log(`${p.agent.name}`);
    for (const c of p.changes) {
      const mark = c.status === 'refused' ? '!' : c.status === 'manual' ? '>' : '✓';
      ctx.log(`  ${mark} ${VERB[c.status][dry ? 1 : 0].padEnd(12)} ${c.file.startsWith('/') ? tilde(ctx, c.file) : c.file}  (${c.what})`);
      if (c.note) ctx.log(`      ${c.note}`);
      if (c.manual) for (const l of c.manual) ctx.log(`      ${l}`);
      if (c.status === 'refused') bad++;
    }
    for (const n of p.notes) ctx.log(`  ${n}`);
  }
  return bad ? 1 : 0;
}

function pickAgents(ctx: Ctx, names: string[]): { auto: AgentInfo[]; manual: AgentInfo[] } {
  const chosen = names.length ? names.map(agentById) : AGENTS.filter((a) => detect(ctx, a.id));
  const uniq = [...new Map(chosen.map((a) => [a.id, a])).values()];
  return { auto: uniq.filter((a) => a.auto), manual: uniq.filter((a) => !a.auto) };
}

/** carrybrain install [agent...]. Returns the exit code. */
/** Has install's session-start hook for this agent (Claude Code, Codex)? */
export function hasOurHook(ctx: Ctx, id: AgentId): boolean {
  const p = paths(ctx);
  const read = (f: string): any => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
  const grouped = (list: unknown) => Array.isArray(list) && list.some((g: any) => Array.isArray(g?.hooks) && g.hooks.some(isOurs));
  if (id === 'claude-code') return grouped(read(p.claudeSettings)?.hooks?.SessionStart);
  if (id === 'codex') { const d = read(p.codexHooks); return grouped(d?.hooks?.SessionStart) || grouped(d?.SessionStart); }
  return false;
}

export async function runInstall(ctx: Ctx, names: string[], o: InstallOpts): Promise<number> {
  if (ctx.ephemeral) throw new Error(EPHEMERAL_MESSAGE);
  const { auto, manual } = pickAgents(ctx, names);
  // OpenBot's teammates are Codex and Claude Code sessions with their own setup: offer to connect those first.
  if (manual.some((a) => a.id === 'openbot') && !o.dry && !o.token && o.confirm) {
    const missing = (['codex', 'claude-code'] as AgentId[]).filter((id) => !auto.some((a) => a.id === id) && !hasOurHook(ctx, id));
    if (missing.length) {
      const list = missing.map((id) => agentById(id).name).join(' and ');
      if (await o.confirm(`OpenBot's teammates use ${list}'s own setup. Connect ${list} now too? (Y/n) `)) auto.push(...missing.map(agentById));
    }
  }
  if (!auto.length && !manual.length) {
    ctx.log("No agents found on this computer. Name one: carrybrain install claude-code (or codex, cursor, gemini, vscode).");
    return 1;
  }
  if (o.token && auto.length !== 1) throw new Error('--token is for one agent: carrybrain install <agent> --token <its token>.');
  // Not signed in yet: offer the link sign-in first (spec 6.19), then go on.
  if (auto.length && !o.token && !o.dry) {
    try { resolveServer(ctx, { url: o.url }); } catch (e) {
      if (!(e instanceof NotSignedIn)) throw e;
      if (!o.confirm || !o.signIn) throw e;
      if (!(await o.confirm("You're not signed in to CarryBrain on this computer. Sign in now with a link? (Y/n) "))) { ctx.log(e.message); return 1; }
      const code = await o.signIn();
      if (code !== 0) return code;
      ctx.log('');
    }
  }
  // Codex reads its key from an environment variable: offer to set it in the shell profile (no token in that file).
  if (auto.some((a) => a.id === 'codex') && !o.inlineToken && !o.dry && shellProfile(ctx)) {
    if (profileHasBlock(ctx)) o = { ...o, profile: true };
    else if (o.confirm && o.profile === undefined) {
      o = { ...o, profile: await o.confirm(`Codex reads its CarryBrain key from ${CODEX_TOKEN_ENV}. Add one line to ${tilde(ctx, shellProfile(ctx)!)} that sets it? (Y/n) `) };
    }
  }
  const plans: Plan[] = [];
  const keyNotes: string[] = [];
  const live: { ids?: Set<number> | null } = {};
  if (o.dry) ctx.log('Dry run: nothing is changed.\n');
  for (const a of auto) {
    let s: Server;
    let keyChange: Change | undefined;
    if (o.token) {
      s = resolveServer(ctx, { url: o.url, token: o.token, agent: a.id });
      if (!o.dry) {
        await checkToken(ctx, s);
        saveAgentToken(ctx, s.url, a.id, o.token);
      }
    } else ({ server: s, change: keyChange } = await keyFor(ctx, a, o, keyNotes, live));
    const plan = INSTALLERS[a.id]!.install(ctx, s, o);
    if (keyChange) plan.changes.unshift(keyChange);
    plans.push(plan);
  }
  for (const n of keyNotes) plans[plans.length - 1]?.notes.push(n);
  let server: Server | null = null;
  try { server = resolveServer(ctx, { url: o.url }); } catch { server = null; }
  for (const a of manual) {
    const what = a.id === 'openbot' ? 'through Codex and Claude Code (nothing of its own to change)' : 'by hand: CarryBrain does not edit its files yet';
    plans.push({ agent: a, notes: [], changes: [{ file: a.name, what, status: 'manual', manual: manualSteps(ctx, a.id, server) }] });
  }
  const code = report(ctx, plans, o.dry);
  const wrote = plans.some((p) => p.changes.some((c) => ['created', 'updated'].includes(c.status)));
  if (!o.dry && auto.length) {
    ctx.log(wrote ? '\nDone. Start a new session in each agent: it reads your brain first.' : '\nAlready installed. Nothing changed.');
  }
  return code;
}

/** carrybrain uninstall [agent...]: removes exactly what install added. */
export async function runUninstall(ctx: Ctx, names: string[], o: InstallOpts): Promise<number> {
  const chosen = names.length ? names.map(agentById) : AGENTS.filter((a) => a.auto);
  const all: Plan[] = [];
  for (const a of chosen.filter((x) => INSTALLERS[x.id])) {
    const p = INSTALLERS[a.id]!.uninstall(ctx, o);
    const key = await dropKey(ctx, a, o);
    if (key) p.changes.push(key);
    all.push(p);
  }
  // With no agent named, only the ones that had something of ours.
  const plans = all.filter((p) => names.length || p.changes.some((c) => c.status !== 'absent' && c.status !== 'unchanged'));
  if (!plans.length) ctx.log('Nothing of CarryBrain\'s is installed here.');
  if (o.dry) ctx.log('Dry run: nothing is changed.\n');
  const code = report(ctx, plans, o.dry);
  for (const a of chosen.filter((x) => !INSTALLERS[x.id])) ctx.log(`${a.name}: remove CarryBrain in its own settings (install changed nothing there).`);
  return code;
}

async function checkToken(ctx: Ctx, s: Server): Promise<void> {
  let res: Response;
  try {
    res = await ctx.fetch(`${s.url}/agent/brief?topic=__check__`, { headers: { Authorization: `Bearer ${s.token}` }, signal: AbortSignal.timeout(10_000) });
  } catch (e) { throw new Error(`Can't reach ${s.url}: ${(e as Error).message}`); }
  if (res.status === 401) throw new Error('The server refused that token (revoked, or for another server?).');
  if (!res.ok) throw new Error(`The server answered ${res.status}.`);
  await res.arrayBuffer();
}

/** carrybrain status: per agent, found / MCP / hook / file mode. */
export function runStatus(ctx: Ctx): number {
  const p = paths(ctx);
  let server = '';
  try { server = resolveServer(ctx, {}).url; } catch (e) { server = (e as Error).message; }
  ctx.log(`Server: ${server}`);
  const readJsonSafe = (f: string): any => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
  const hasGrouped = (d: any, event: string, top = false) => {
    const list = top ? d?.[event] : d?.hooks?.[event];
    return Array.isArray(list) && list.some((g: any) => Array.isArray(g?.hooks) && g.hooks.some(isOurs));
  };
  const rows: Array<[string, boolean, string, string]> = [];
  const claudeMcp = (() => { const c = ctx.which('claude'); return c ? (ctx.run(c, ['mcp', 'get', MCP_NAME]).status === 0 ? 'yes' : 'no') : 'claude not on PATH'; })();
  rows.push(['Claude Code', detect(ctx, 'claude-code'), claudeMcp, hasGrouped(readJsonSafe(p.claudeSettings), 'SessionStart') ? 'yes' : 'no']);
  const toml = (() => { try { return readFileSync(p.codexConfig, 'utf8'); } catch { return ''; } })();
  const codexHooks = readJsonSafe(p.codexHooks);
  rows.push(['Codex', detect(ctx, 'codex'), toml.includes(TOML_END) ? 'yes' : 'no', hasGrouped(codexHooks, 'SessionStart') || hasGrouped(codexHooks, 'SessionStart', true) ? 'yes (trust it once with /hooks)' : 'no']);
  const cm = readJsonSafe(p.cursorMcp);
  const ch = readJsonSafe(p.cursorHooks);
  rows.push(['Cursor', detect(ctx, 'cursor'), cm?.mcpServers?.[MCP_NAME] ? 'yes' : 'no', Array.isArray(ch?.hooks?.sessionStart) && ch.hooks.sessionStart.some(isOurs) ? 'yes' : 'no']);
  const gs = readJsonSafe(p.geminiSettings);
  rows.push(['Gemini CLI', detect(ctx, 'gemini'), gs?.mcpServers?.[MCP_NAME] ? 'yes' : 'no', hasGrouped(gs, 'SessionStart') ? 'yes' : 'no']);
  rows.push(['VS Code Copilot', detect(ctx, 'vscode'), 'set in VS Code', existsSync(p.copilotHook) ? 'yes' : 'no']);
  ctx.log(`\n${'Agent'.padEnd(17)}${'Found'.padEnd(7)}${'MCP'.padEnd(22)}Reads every session`);
  for (const [name, found, mcp, hook] of rows) ctx.log(`${name.padEnd(17)}${(found ? 'yes' : 'no').padEnd(7)}${mcp.padEnd(22)}${hook}`);
  // config.toml holds a token only with --inline-token (http_headers).
  const warns = [p.claudeJson, p.cursorMcp, ...(toml.includes('Bearer ') ? [p.codexConfig] : []), p.geminiSettings, ctx.configPath].map((f) => modeWarning(ctx, f)).filter(Boolean);
  for (const w of warns) ctx.log(`\n! ${w}`);
  return 0;
}

// ---------------------------------------------------------------- carrybrain brief --hook <agent>

/** Hook output must stay under Claude Code's 10,000 characters; the server caps the brief at 9,000 already. */
const HOOK_MAX = 9500;
export const HOOK_TIMEOUT_MS = 3000;
/** A brief is at most 9,000 characters; a longer answer isn't one (a hostile or broken server), so nothing is printed. */
export const HOOK_READ_MAX = 64 * 1024;

/**
 * Text from a server, made safe for a terminal or an agent's context: no control characters (ANSI escapes, carriage
 * returns, NUL) and no bidi overrides; newlines and tabs stay.
 */
export const cleanText = (t: string) => t.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '');

/** The body as text, or null when it is over max bytes (stops reading there). */
async function readCapped(res: Response, max: number): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { void reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Reads the hook's JSON from stdin, but never waits long (a terminal, or a host that keeps stdin open). */
export async function readHookInput(stdin: NodeJS.ReadStream = process.stdin, waitMs = 500): Promise<Record<string, unknown>> {
  if (stdin.isTTY) return {};
  return new Promise((done) => {
    let buf = '';
    const finish = () => {
      clearTimeout(t);
      stdin.removeAllListeners('data');
      stdin.removeAllListeners('end');
      stdin.pause();
      try { done(JSON.parse(buf)); } catch { done({}); }
    };
    const t = setTimeout(finish, waitMs);
    stdin.setEncoding('utf8');
    stdin.on('data', (c: string) => { buf += c; if (buf.length > 1_000_000) finish(); });
    stdin.on('end', finish);
    stdin.on('error', finish);
  });
}

/** What the hook prints for this agent, given the brief text. */
export function hookOutput(agent: string, text: string): string {
  const t = text.length > HOOK_MAX ? text.slice(0, HOOK_MAX) : text;
  if (agent === 'cursor') return JSON.stringify({ additional_context: t });
  if (agent === 'vscode') return JSON.stringify({ additionalContext: t });
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: t } });
}

/**
 * carrybrain brief --hook <agent>: prints the brief the way that agent's session-start hook expects, and ALWAYS
 * returns normally with nothing printed on any failure (no login, no network, a revoked token, a slow server), so
 * a session is never blocked. claude-code-precompact prints the pre-compaction note (no network).
 */
export async function runHookBrief(o: { agent: string; input: Record<string, unknown>; env?: NodeJS.ProcessEnv; fetch?: typeof fetch; configPath?: string; timeoutMs?: number }): Promise<string> {
  try {
    if (o.agent === 'claude-code-precompact') return PRECOMPACT_NOTE;
    const agent = agentById(o.agent);
    if (!agent.hook) return '';
    // The hook must not trip over CARRYBRAIN_TOKEN (which needs CARRYBRAIN_URL for sync): use the login only.
    const env = { ...(o.env ?? process.env) };
    delete env.CARRYBRAIN_TOKEN;
    const cwd = typeof o.input.cwd === 'string' && o.input.cwd ? o.input.cwd
      : Array.isArray(o.input.workspace_roots) && typeof o.input.workspace_roots[0] === 'string' ? o.input.workspace_roots[0] : process.cwd();
    let project: string | undefined;
    try {
      const { root, repoConfig } = findRepoRoot(cwd);
      project = (repoConfig?.project ?? basename(root)).trim() || undefined;
    } catch { project = undefined; }
    const ctx = defaultCtx({ env, configPath: o.configPath ?? userConfigPath(env), log: () => {}, self: 'carrybrain' });
    const s = resolveServer(ctx, { agent: agent.id });
    // A session OpenBot started (it sets OPENBOT_AGENT_PROCESS=1 for every agent it runs) counts as OpenBot's read,
    // so its row on the Connect page says "Reads every session" only when that really happened.
    const client = env.OPENBOT_AGENT_PROCESS === '1' ? 'openbot' : agent.id;
    const qs = new URLSearchParams({ format: 'text', via: 'hook', client });
    if (project) qs.set('project', project);
    const res = await (o.fetch ?? fetch)(`${s.url}/agent/brief?${qs}`, {
      headers: { Authorization: `Bearer ${s.token}` }, signal: AbortSignal.timeout(o.timeoutMs ?? HOOK_TIMEOUT_MS),
    });
    // Only a plain-text brief: a captive portal's or a proxy's HTML page never reaches the agent's context.
    if (!res.ok || !/^text\/plain\b/i.test(res.headers.get('content-type') ?? '')) { void res.body?.cancel().catch(() => {}); return ''; }
    const raw = await readCapped(res, HOOK_READ_MAX);
    const text = raw === null ? '' : cleanText(raw);
    return text.trim() ? hookOutput(agent.id, text) : '';
  } catch {
    return '';
  }
}

/** Exported for tests. */
export { BRIEF_CLOSING, paths as agentPaths };
