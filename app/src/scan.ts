// carrybrain scan (spec 6.22): finds what agents already know on this computer (CLAUDE.md, Claude Code's auto memory,
// AGENTS.md, Cursor rules, skills…), shows a summary, and only after "Send to your brain for review? (Y/n)" sends
// the candidates as a draft (POST /agent/import-drafts). The owner then previews and saves them in the browser, through
// the normal import. Nothing leaves the computer before that answer.
// The standalone CLI (packages/cli) bundles this file: node: built-ins only, no server code.
//
// Rules (docs/research-autoload-scan.md, section 2 and risk R1):
//   - Only named instruction files are opened, never arbitrary files. No symlinks, nothing over 256 KB, no binaries.
//   - Classified by LOCATION, not front matter: an auto-memory file with name/description is facts, not a skill. Only
//     SKILL.md in a skills folder is a skill.
//   - Skipped: CarryBrain's own block, SKILL.md files sync wrote, the house rule line, files install wrote, secret-looking
//     lines (the server's own secret rules) and secret-looking files.

import { spawn } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { detectSecret } from './rules.js';
import { SKILL_FILE_MARK } from './skillfile.js';
import { SKILLS_MANIFEST, findRepoRoot } from './sync.js';
import { cleanText, resolveServer, type Ctx } from './install.js';
// @ts-expect-error plain JS module, shared with the web UI's import (app/web/importparse.js)
import { parseMarkdown, parseSkill } from '../web/importparse.js';

export const MAX_FILE_BYTES = 256 * 1024;
export const DEFAULT_DEPTH = 3;
export const MAX_DEPTH = 6;
/** The server's draft limits (src/importdrafts.ts). */
export const SEND_MAX_ITEMS = 2000;
export const SEND_MAX_BYTES = 1_900_000;
/** A draft id, as the server makes them (src/importdrafts.ts DRAFT_ID). */
export const DRAFT_ID = /^[0-9a-f]{24}$/;

/** Folders never walked into. */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'vendor', '.venv', 'venv', 'target',
  'Library', '.cache', 'coverage', '.turbo', '__pycache__', '.Trash', 'Pods', '.gradle', '.idea']);
/** File names never opened, whatever folder they are in. */
const SECRET_NAME = /^\.env|secret|credential|password|\.pem$|\.key$|^id_|\.npmrc$|\.netrc$|\.git-credentials$/i;
/** install writes this line into the files it owns; scan skips them. */
export const INSTALL_MARK = 'carrybrain:installed';
const HOUSE_RULE_LINE = /^use carrybrain\s*:/i;

export type SourceKind = 'claude-memory' | 'claude-md' | 'agents-md' | 'cursor' | 'gemini' | 'devin' | 'copilot' | 'cline' | 'skills';
export const SOURCE_LABEL: Record<SourceKind, string> = {
  'claude-memory': 'Claude Code memory', 'claude-md': 'CLAUDE.md', 'agents-md': 'AGENTS.md', cursor: 'Cursor rules',
  gemini: 'GEMINI.md', devin: 'Devin rules', copilot: 'Copilot instructions', cline: 'Cline rules', skills: 'Skills',
};
const AGENT_OF: Record<SourceKind, string> = {
  'claude-memory': 'claude-code', 'claude-md': 'claude-code', 'agents-md': 'codex', cursor: 'cursor', gemini: 'gemini',
  devin: 'devin', copilot: 'vscode', cline: 'cline', skills: 'skills',
};

export interface ScanItem { text: string; topic: string }
export interface ScanSkill { name: string; description: string; body: string }
/** label: shown here (home as ~). sent: what the draft carries, the path inside its repo for repo files (no folders above it). */
export interface ScanFile { path: string; label: string; sent?: string; kind: SourceKind; agent: string; project: string | null; items: ScanItem[]; skills: ScanSkill[] }
export interface ScanResult {
  files: ScanFile[];
  repos: string[];
  skipped: { secretLines: number; ownBlock: number; ownFiles: number; tooBig: number; binary: number; secretFiles: number; houseRule: number; outside: number };
}

export interface ScanOptions { home: string; cwd: string; root?: string; depth?: number; env?: NodeJS.ProcessEnv }

// ---------------------------------------------------------------- small helpers

const lst = (p: string): Stats | null => { try { return lstatSync(p); } catch { return null; } };
const inside = (base: string, p: string) => { const r = relative(base, p); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };
/** The home folder shown as ~ (either spelling of it: repos are real paths, and a home folder can be a symlink). */
const tildeOf = (home: string, p: string): string => {
  for (const h of [home, real(home)]) if (inside(h, p) && p !== h) return `~/${relative(h, p).split(sep).join('/')}`;
  return p;
};
const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };

/** Regular files in dir (no symlinks), sorted, matching re. */
function filesIn(dir: string, re: RegExp): string[] {
  const st = lst(dir);
  if (!st?.isDirectory()) return [];
  try { return readdirSync(dir).sort().filter((n) => re.test(n) && lst(join(dir, n))?.isFile()).map((n) => join(dir, n)); } catch { return []; }
}

/** Subfolders of dir (no symlinks), sorted. */
function dirsIn(dir: string): string[] {
  const st = lst(dir);
  if (!st?.isDirectory()) return [];
  try { return readdirSync(dir).sort().filter((n) => lst(join(dir, n))?.isDirectory()).map((n) => join(dir, n)); } catch { return []; }
}

/** Files matching re under dir, down to depth levels, skipping SKIP_DIRS. */
function filesUnder(dir: string, re: RegExp, depth: number): string[] {
  const out = filesIn(dir, re);
  if (depth > 0) for (const d of dirsIn(dir)) if (!SKIP_DIRS.has(basename(d))) out.push(...filesUnder(d, re, depth - 1));
  return out;
}

// ---------------------------------------------------------------- which repos

/** Project paths from ~/.claude.json (the "projects" keys) and ~/.codex/config.toml ([projects."<path>"]). Never sent. */
export function knownRepos(home: string, env: NodeJS.ProcessEnv = {}): string[] {
  const out: string[] = [];
  const claudeJson = env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : join(home, '.claude.json');
  try {
    const st = lst(claudeJson);
    if (st?.isFile() && st.size < 50_000_000) {
      const d = JSON.parse(readFileSync(claudeJson, 'utf8'));
      if (d && typeof d.projects === 'object' && d.projects) out.push(...Object.keys(d.projects));
    }
  } catch { /* unreadable: skip */ }
  try {
    const toml = readFileSync(join(env.CODEX_HOME || join(home, '.codex'), 'config.toml'), 'utf8');
    for (const m of toml.matchAll(/^\s*\[\s*projects\s*\.\s*"((?:[^"\\]|\\.)*)"\s*\]/gm)) out.push(m[1].replace(/\\(["\\])/g, '$1'));
    for (const m of toml.matchAll(/^\s*\[\s*projects\s*\.\s*'([^']*)'\s*\]/gm)) out.push(m[1]);
  } catch { /* none */ }
  return out;
}

const TEMP_ROOTS = () => [tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'].map(real);

/** Keeps folders that exist, are under home (or the root), and aren't in a temp folder outside those. */
function allowedRepo(p: string, home: string, root?: string): boolean {
  if (!isAbsolute(p) || !lst(p)?.isDirectory()) return false;
  const rp = real(p);
  const bases = [real(home), ...(root ? [real(root)] : [])];
  if (!bases.some((b) => inside(b, rp))) return false;
  if (rp === real(home)) return false;
  return !TEMP_ROOTS().some((t) => inside(t, rp) && !bases.some((b) => inside(t, b)));
}

/** Folders with a .git under root, down to depth levels. */
function gitRepos(root: string, depth: number): string[] {
  const out: string[] = [];
  const walk = (dir: string, d: number) => {
    if (lst(join(dir, '.git'))) { out.push(dir); return; }
    if (d <= 0) return;
    for (const sub of dirsIn(dir)) if (!SKIP_DIRS.has(basename(sub)) && !basename(sub).startsWith('.')) walk(sub, d - 1);
  };
  walk(root, depth);
  return out;
}

export function findRepos(o: ScanOptions): string[] {
  const depth = Math.min(Math.max(o.depth ?? DEFAULT_DEPTH, 0), MAX_DEPTH);
  const root = o.root ? resolve(o.cwd, o.root) : undefined;
  const list: string[] = [];
  try { const r = findRepoRoot(o.cwd).root; if (lst(join(r, '.git')) || lst(join(r, '.carrybrain.json'))) list.push(r); } catch { /* none */ }
  for (const p of knownRepos(o.home, o.env)) if (allowedRepo(p, o.home, root)) list.push(p);
  if (root && lst(root)?.isDirectory()) list.push(...gitRepos(root, depth));
  const seen = new Set<string>();
  return list.map(real).filter((p) => (seen.has(p) ? false : (seen.add(p), true)));
}

// ---------------------------------------------------------------- reading files

type Skip = ScanResult['skipped'];

/** The file's text, or null (skipped: too big, binary, secret-looking name, written by install). */
function readCandidate(path: string, skipped: Skip): string | null {
  const st = lst(path);
  if (!st?.isFile()) return null;
  if (SECRET_NAME.test(basename(path))) { skipped.secretFiles++; return null; }
  if (st.size > MAX_FILE_BYTES) { skipped.tooBig++; return null; }
  let buf: Buffer;
  try { buf = readFileSync(path); } catch { return null; }
  if (buf.subarray(0, 8192).includes(0)) { skipped.binary++; return null; }
  const text = buf.toString('utf8');
  if (text.includes(INSTALL_MARK)) { skipped.ownFiles++; return null; }
  return text;
}

/** Keeps candidate lines that are not the house rule and don't look like secrets. */
function keep(items: ScanItem[], skipped: Skip): ScanItem[] {
  return items.filter((i) => {
    if (HOUSE_RULE_LINE.test(i.text)) { skipped.houseRule++; return false; }
    if (detectSecret(i.text)) { skipped.secretLines++; return false; }
    return true;
  });
}

const ownBlock = (text: string) => text.includes('<!-- carrybrain:start -->');

/** Front matter of a Claude Code memory file: top-level keys, and keys under "metadata:" (both seen). */
export function memoryFrontMatter(text: string): { meta: Record<string, string>; body: string } {
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(src);
  if (!m) return { meta: {}, body: src };
  const meta: Record<string, string> = {};
  let parent = '';
  for (const line of m[1].split('\n')) {
    const top = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (top) { parent = top[2] ? '' : top[1]; if (top[2]) meta[top[1]] = unq(top[2]); continue; }
    const sub = /^\s+([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (sub && parent) { const k = sub[1]; if (!(k in meta)) meta[k] = unq(sub[2]); meta[`${parent}.${k}`] = unq(sub[2]); }
  }
  return { meta, body: m[2] };
}
const unq = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, '$2');

const MEMORY_TOPIC: Record<string, string> = { user: 'about me', feedback: 'preferences', project: 'projects', reference: 'reference' };

/** One Claude Code memory topic file: the description plus the body lines, as facts. Never a skill (risk R1). */
export function parseMemoryFile(text: string): ScanItem[] {
  const { meta, body } = memoryFrontMatter(text);
  const type = (meta.type ?? meta['metadata.type'] ?? '').toLowerCase();
  const topic = MEMORY_TOPIC[type] ?? (type || 'general');
  const out: ScanItem[] = [];
  const desc = (meta.description ?? '').trim();
  if (desc) out.push({ text: desc, topic });
  for (const i of parseMarkdown(body, { defaultTopic: topic }) as ScanItem[]) {
    if (desc && i.text.toLowerCase() === desc.toLowerCase()) continue;
    out.push({ text: i.text, topic: i.topic === 'general' ? topic : i.topic });
  }
  return out;
}

/** Slugs listed in a skills folder's .carrybrain-skills.json (written by carrybrain sync). */
function syncedSlugs(skillsDir: string): Set<string> {
  try {
    const m = JSON.parse(readFileSync(join(skillsDir, SKILLS_MANIFEST), 'utf8'));
    return new Set(Object.keys(m?.files ?? {}));
  } catch { return new Set(); }
}

// ---------------------------------------------------------------- the scan

export function scan(o: ScanOptions): ScanResult {
  const home = o.home;
  const env = o.env ?? {};
  const skipped: Skip = { secretLines: 0, ownBlock: 0, ownFiles: 0, tooBig: 0, binary: 0, secretFiles: 0, houseRule: 0, outside: 0 };
  const files: ScanFile[] = [];
  const seen = new Set<string>();

  // A repo file must really be in its repo: a symlinked folder (.claude -> elsewhere) can't lead the scan out of it.
  const outside = (path: string, repo: string | null) => repo !== null && !inside(real(repo), real(path));
  const sentLabel = (path: string, repo: string | null) => (repo ? relative(repo, path).split(sep).join('/') : tildeOf(home, path));
  const facts = (path: string, kind: SourceKind, project: string | null, repo: string | null = null) => {
    if (seen.has(real(path))) return;
    if (outside(path, repo)) { if (lst(path)) skipped.outside++; return; }
    seen.add(real(path));
    const text = readCandidate(path, skipped);
    if (text === null) return;
    if (ownBlock(text)) skipped.ownBlock++;
    const items = keep(kind === 'claude-memory' ? parseMemoryFile(text) : parseMarkdown(text) as ScanItem[], skipped);
    if (items.length) files.push({ path, label: tildeOf(home, path), sent: sentLabel(path, repo), kind, agent: AGENT_OF[kind], project, items, skills: [] });
  };
  const skills = (skillsDir: string, project: string | null, repo: string | null = null) => {
    const synced = syncedSlugs(skillsDir);
    for (const d of dirsIn(skillsDir)) {
      const path = join(d, 'SKILL.md');
      if (!lst(path)?.isFile() || seen.has(real(path))) continue;
      if (outside(path, repo)) { skipped.outside++; continue; }
      seen.add(real(path));
      if (synced.has(basename(d))) { skipped.ownFiles++; continue; }
      const text = readCandidate(path, skipped);
      if (text === null) continue;
      if (text.split('\n', 8).some((l) => l.includes(SKILL_FILE_MARK) || l.includes('carrybrain:skill'))) { skipped.ownFiles++; continue; }
      const sk = parseSkill(text, basename(d)) as ScanSkill | null;
      if (!sk || !sk.description || !sk.body) continue;
      if (detectSecret(`${sk.name}\n${sk.description}\n${sk.body}`)) { skipped.secretLines++; continue; }
      files.push({ path, label: tildeOf(home, path), sent: sentLabel(path, repo), kind: 'skills', agent: skillsDir.includes('.codex') ? 'codex' : 'claude-code', project, items: [], skills: [sk] });
    }
  };

  // Home: the agents' own global files.
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const codexDir = env.CODEX_HOME || join(home, '.codex');
  facts(join(claudeDir, 'CLAUDE.md'), 'claude-md', null);
  for (const f of filesUnder(join(claudeDir, 'rules'), /\.md$/i, 2)) facts(f, 'claude-md', null);
  // Auto memory: ~/.claude/projects/<encoded>/memory/*.md. The folder name can't be decoded back to a path ("/", " "
  // and "." all become "-"), so it is matched against the encoded project paths Claude Code knows; no match, no
  // project label. MEMORY.md is only an index of the topic files.
  const encoded = new Map(knownRepos(home, env).map((p) => [p.replace(/[^A-Za-z0-9]/g, '-'), basename(p)]));
  for (const proj of dirsIn(join(claudeDir, 'projects'))) {
    const label = encoded.get(basename(proj)) ?? null;
    for (const f of filesIn(join(proj, 'memory'), /\.md$/i)) if (basename(f) !== 'MEMORY.md') facts(f, 'claude-memory', label);
  }
  skills(join(claudeDir, 'skills'), null);
  facts(join(codexDir, 'AGENTS.md'), 'agents-md', null);
  facts(join(codexDir, 'AGENTS.override.md'), 'agents-md', null);
  skills(join(codexDir, 'skills'), null);
  facts(join(home, '.gemini', 'GEMINI.md'), 'gemini', null);
  facts(join(home, '.devin', 'global_rules.md'), 'devin', null);
  for (const f of filesIn(join(home, 'Documents', 'Cline', 'Rules'), /\.md$/i)) facts(f, 'cline', null);

  // Each repo: the instruction files at known places, never anything else.
  const repos = findRepos(o);
  for (const repo of repos) {
    const name = basename(repo);
    const at = (...p: string[]) => join(repo, ...p);
    facts(at('CLAUDE.md'), 'claude-md', name, repo);
    facts(at('.claude', 'CLAUDE.md'), 'claude-md', name, repo);
    facts(at('CLAUDE.local.md'), 'claude-md', name, repo);
    for (const f of filesUnder(at('.claude', 'rules'), /\.md$/i, 2)) facts(f, 'claude-md', name, repo);
    skills(at('.claude', 'skills'), name, repo);
    facts(at('AGENTS.md'), 'agents-md', name, repo);
    for (const f of filesUnder(at('.cursor', 'rules'), /\.mdc?$/i, 2)) if (basename(f) !== 'carrybrain.mdc') facts(f, 'cursor', name, repo);
    facts(at('.cursorrules'), 'cursor', name, repo);
    facts(at('GEMINI.md'), 'gemini', name, repo);
    for (const f of filesIn(at('.devin', 'rules'), /\.md$/i)) facts(f, 'devin', name, repo);
    for (const f of filesIn(at('.windsurf', 'rules'), /\.md$/i)) facts(f, 'devin', name, repo);
    facts(at('.windsurfrules'), 'devin', name, repo);
    facts(at('.github', 'copilot-instructions.md'), 'copilot', name, repo);
    for (const f of filesIn(at('.github', 'instructions'), /\.instructions\.md$/i)) facts(f, 'copilot', name, repo);
    if (lst(at('.clinerules'))?.isDirectory()) for (const f of filesIn(at('.clinerules'), /\.md$/i)) facts(f, 'cline', name, repo);
    else facts(at('.clinerules'), 'cline', name, repo);
    for (const f of filesIn(at('memory-bank'), /\.md$/i)) facts(f, 'cline', name, repo);
  }
  return { files, repos, skipped };
}

// ---------------------------------------------------------------- the summary (round-8 pick C)

const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
const things = (r: ScanResult) => r.files.reduce((s, f) => s + f.items.length + f.skills.length, 0);
const projectsOf = (fs: ScanFile[]) => new Set(fs.map((f) => f.project).filter(Boolean)).size;

/** "✓ Claude Code    CLAUDE.md in 7 projects, 34 memories" and so on, then the totals and what was skipped. */
export function summaryLines(r: ScanResult): string[] {
  const of = (...kinds: SourceKind[]) => r.files.filter((f) => kinds.includes(f.kind));
  const inProjects = (fs: ScanFile[], what: string) => {
    const p = projectsOf(fs);
    const global = fs.some((f) => !f.project);
    return p ? `${what} in ${n(p, 'project')}${global ? ' and your home folder' : ''}` : `${what} in your home folder`;
  };
  const rows: Array<[string, string]> = [];
  const claude = of('claude-md');
  const mem = of('claude-memory');
  if (claude.length || mem.length) rows.push(['Claude Code', [claude.length ? inProjects(claude, 'CLAUDE.md') : null, mem.length ? n(mem.length, 'memory', 'memories') : null].filter(Boolean).join(', ')]);
  if (of('agents-md').length) rows.push(['Codex', inProjects(of('agents-md'), 'AGENTS.md')]);
  if (of('cursor').length) rows.push(['Cursor', n(of('cursor').length, 'rule')]);
  if (of('gemini').length) rows.push(['Gemini', inProjects(of('gemini'), 'GEMINI.md')]);
  if (of('devin').length) rows.push(['Devin', n(of('devin').length, 'rules file')]);
  if (of('copilot').length) rows.push(['Copilot', n(of('copilot').length, 'instructions file')]);
  if (of('cline').length) rows.push(['Cline', n(of('cline').length, 'rules file')]);
  if (of('skills').length) rows.push(['Skills', n(of('skills').length, 'SKILL.md file')]);
  const out = ['Looking for what your agents already know…'];
  for (const [name, what] of rows) out.push(`✓ ${name.padEnd(14)} ${what}`);
  if (!rows.length) out.push('Nothing found.');
  const p = projectsOf(r.files);
  out.push('', `Found ${n(things(r), 'thing')}${p ? ` in ${n(p, 'project')}` : ''}. Nothing has been sent yet.`);
  const s = r.skipped;
  const extra = [
    s.secretLines ? n(s.secretLines, 'secret-looking line') : null,
    s.ownBlock ? "CarryBrain's own block" : null,
    s.ownFiles ? n(s.ownFiles, 'file CarryBrain wrote', 'files CarryBrain wrote') : null,
    s.tooBig ? n(s.tooBig, 'file over 256 KB', 'files over 256 KB') : null,
    s.binary ? n(s.binary, 'binary file') : null,
    s.outside ? n(s.outside, 'file outside its repo (a symlinked folder)', 'files outside their repo (symlinked folders)') : null,
  ].filter(Boolean);
  out.push(`Skipped: .env files, keys, node_modules${extra.length ? `, ${extra.join(', ')}` : ''}`);
  return out;
}

// ---------------------------------------------------------------- send

export interface DraftPayload { source: 'scan'; files: Array<{ label: string; agent: string; project: string | null; kind: SourceKind; items: ScanItem[]; skills: ScanSkill[] }> }

/** The draft body, within the server's limits. left: things that didn't fit. */
export function draftPayload(r: ScanResult): { body: DraftPayload; left: number } {
  const files: DraftPayload['files'] = [];
  let count = 0;
  let bytes = 30;
  let left = 0;
  for (const f of r.files) {
    const entry = { label: f.sent ?? f.label, agent: f.agent, project: f.project, kind: f.kind, items: [] as ScanItem[], skills: [] as ScanSkill[] };
    for (const i of f.items) {
      const size = JSON.stringify(i).length + 1;
      if (count + 1 > SEND_MAX_ITEMS || bytes + size > SEND_MAX_BYTES) { left++; continue; }
      entry.items.push(i); count++; bytes += size;
    }
    for (const k of f.skills) {
      const size = JSON.stringify(k).length + 1;
      if (count + 1 > SEND_MAX_ITEMS || bytes + size > SEND_MAX_BYTES) { left++; continue; }
      entry.skills.push(k); count++; bytes += size;
    }
    if (entry.items.length || entry.skills.length) { files.push(entry); bytes += JSON.stringify(entry.label).length + 80; }
  }
  return { body: { source: 'scan', files }, left };
}

/** How a URL is opened: open (macOS), the URL handler through rundll32 (Windows, no cmd.exe), xdg-open (Linux). */
export function browserCommand(url: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  return platform === 'darwin' ? ['open', [url]] : platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
}

/** Opens an http(s) URL in the browser, never through a shell. false when that didn't work (or it isn't http(s)). */
export function openBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  try { if (!/^https?:$/.test(new URL(url).protocol)) return Promise.resolve(false); } catch { return Promise.resolve(false); }
  const [cmd, args] = browserCommand(url, platform);
  return new Promise((done) => {
    try {
      const p = spawn(cmd, args, { stdio: 'ignore', detached: true, shell: false, windowsHide: true });
      p.on('error', () => done(false));
      p.on('spawn', () => { p.unref(); done(true); });
    } catch { done(false); }
  });
}

/** Asks a yes/no question; Enter is yes. No terminal and no answer (end of input): no. */
export function ask(question: string, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<boolean> {
  return new Promise((done) => {
    const rl = createInterface({ input, output, terminal: false });
    let answered = false;
    output.write(question);
    rl.once('line', (l) => { answered = true; rl.close(); done(!/^\s*n/i.test(l)); });
    rl.once('close', () => { if (!answered) { output.write('\n'); done(false); } });
  });
}

export interface RunScanOptions {
  ctx: Ctx; root?: string; depth?: number; dry?: boolean; yes?: boolean; url?: string;
  confirm?: (q: string) => Promise<boolean>;
  open?: (url: string) => Promise<boolean>;
}

/** carrybrain scan. Returns the exit code. */
export async function runScan(o: RunScanOptions): Promise<number> {
  const { ctx } = o;
  if (o.depth !== undefined && (!Number.isInteger(o.depth) || o.depth < 0 || o.depth > MAX_DEPTH)) throw new Error(`--depth must be 0 to ${MAX_DEPTH}.`);
  const r = scan({ home: ctx.home, cwd: ctx.cwd, root: o.root, depth: o.depth, env: ctx.env });
  for (const l of summaryLines(r)) ctx.log(l);
  if (!things(r)) return 0;
  if (o.dry) {
    ctx.log('\nDry run: nothing was sent. These files would be read:');
    for (const f of r.files) ctx.log(`  ${f.label}  (${[f.items.length ? n(f.items.length, 'fact') : null, f.skills.length ? n(f.skills.length, 'skill') : null].filter(Boolean).join(', ')})`);
    return 0;
  }
  const server = resolveServer(ctx, { url: o.url });
  if (!o.yes) {
    ctx.log('');
    // No terminal (a pipe, CI, an agent running it): nobody can answer, so the answer is no. --yes is the only way round.
    if (!o.confirm && !process.stdin.isTTY) { ctx.log('Nothing was sent: there is no terminal to answer in. Run it in a terminal, or add --yes.'); return 0; }
    const yes = await (o.confirm ?? ((qq) => ask(qq)))('Send to your brain for review? (Y/n) ');
    if (!yes) { ctx.log('Nothing was sent.'); return 0; }
  }
  const { body, left } = draftPayload(r);
  let res: Response;
  try {
    res = await ctx.fetch(`${server.url}/agent/import-drafts`, {
      method: 'POST', headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(60_000),
    });
  } catch (e) { throw new Error(`Can't reach ${server.url}: ${(e as Error).message}`); }
  const out = await res.json().catch(() => ({})) as { id?: unknown; url?: string; error?: unknown; items?: number; dropped?: number };
  if (res.status === 401) throw new Error('The server refused the token (revoked, or for another server?).');
  if (!res.ok || !out.id) throw new Error(typeof out.error === 'string' ? cleanText(out.error).slice(0, 500) : `The server answered ${res.status}.`);
  // The link is built here from the configured server and a checked id, never taken from the answer: a hostile server
  // can't make the CLI open (or print) anything else.
  if (typeof out.id !== 'string' || !DRAFT_ID.test(out.id)) throw new Error('The server answered with an id that is not a scan draft id.');
  const url = `${server.url}/#/more/import/scan/${encodeURIComponent(out.id)}`;
  if (new URL(url).origin !== new URL(server.url).origin) throw new Error('Refusing to open a link off your CarryBrain server.');
  ctx.log(`\nSent ${n(out.items ?? 0, 'thing')} for review${left ? ` (${left} more didn't fit: scan again with --root or a smaller --depth)` : ''}. Nothing is saved until you say so.`);
  ctx.log(`Open it here (for 24 hours): ${url}`);
  // CARRYBRAIN_NO_OPEN=1 (CI, scripts): print the link only.
  const opened = ctx.env.CARRYBRAIN_NO_OPEN ? false : await (o.open ?? openBrowser)(url).catch(() => false);
  if (!opened) ctx.log('(Open the link above in your browser.)');
  return 0;
}

