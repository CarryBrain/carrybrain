// carrybrain sync (spec 6.11): keeps a block of shared memory in AGENTS.md and CLAUDE.md, and (phase 3b) the live
// skills in .claude/skills/<slug>/SKILL.md. Also carrybrain import-skills (SKILL.md files into the brain).
// It talks to a running server over HTTP with an agent token, so local and hosted work the same way.
// Only the text between the markers is ever written; everything outside them is kept byte for byte.
// The standalone CLI (packages/cli) bundles this file: keep it free of server code (node: built-ins only).
//
// Safety, because these files are instructions that coding agents follow:
//   - A token is only ever sent to a URL the user chose: a token from env or --token needs a URL from env or --url,
//     and a URL from a repo's .carrybrain.json is used only with the token the user's own login stored for it.
//     Plain http only to localhost / 127.0.0.1 / [::1].
//   - Every write lstat-checks the file and each folder on the way: no symlinks, nothing outside the repo root.
//     Files are written to a temp file in the same folder (O_EXCL | O_NOFOLLOW), then renamed into place.
//   - Text from the brain is neutralised before it goes into a file: single-line fields lose their line breaks, and
//     "<!--" / "-->" are escaped so nothing can fake or close a CarryBrain marker (see skillfile.ts).

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync, writeSync, type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { stamp } from './freshness.js';
import { SKILL_FILE_MARK, fileLine, isSafeSlug, neutralize, parseSkillFile, renderSkillFile, type ParsedSkill } from './skillfile.js';

export const START = '<!-- carrybrain:start -->';
export const END = '<!-- carrybrain:end -->';
export const SYNC_FILES = ['AGENTS.md', 'CLAUDE.md'] as const;
export const REPO_CONFIG = '.carrybrain.json';
/** --watch polls this often; while nothing changes it backs off, up to MAX_INTERVAL_S. */
export const DEFAULT_INTERVAL_S = 120;
export const MAX_INTERVAL_S = 600;

const HEADER_PREFIX = 'Shared memory from CarryBrain. Edit facts in CarryBrain, not here.';
const EMPTY_LINE = 'CarryBrain has no facts here yet.';
const MORE_LINE = /^\(\d+ more facts? (?:is|are) in CarryBrain\.\)$/;
const FACT_LINE = /^\s*[-*+]\s+\[#(\d+)\]\s+(.*?)(?:\s+\(pinned\))?\s*$/;

/** kind, why, project: spec 6.23 (decisions and lessons). Absent from an older server: every fact is a plain fact. */
export interface SyncFact { id: number; text: string; topic: string; pinned: boolean; kind?: 'fact' | 'decision' | 'lesson'; why?: string; project?: string }
/** The current focus (spec 6.23), at the top of the block. line: "set by you 28 Nov", or "set 12 Nov, may be out of date". */
export interface SyncFocus { text: string; line: string; stale?: boolean }
/** The portrait (spec 7.8): a short paragraph about the user, first in the block. */
export interface SyncPortrait { text: string }
export interface SyncHandoff { id: number; project: string; text: string; from_agent: string; created_at: string }
export interface SyncSkill { id?: number; name: string; slug: string; description: string; body: string; version?: number; updated_at?: string; hash?: string }
export interface BriefPayload {
  facts: SyncFact[]; omitted: number; total: number; etag?: string; agent?: { id: number; name: string; scope: string };
  /** The open handoff for the repo's project, shown at the top of the block. */
  handoff?: SyncHandoff | null;
  /** Live skills (phase 3b). Absent from an older server: then skill files are left alone. */
  skills?: SyncSkill[];
  focus?: SyncFocus | null;
  /** Absent from an older server: no portrait line. */
  portrait?: SyncPortrait | null;
  /** "Lessons for this project (carrybrain)" when the server found lessons for the repo's project, else "Lessons". */
  lessons_title?: string;
}
type BodyParts = Pick<BriefPayload, 'facts' | 'omitted' | 'handoff' | 'skills' | 'focus' | 'portrait' | 'lessons_title'>;

/** Where sync writes skills, relative to the repo root, and its list of the files it wrote. */
export const SKILLS_DIR = '.claude/skills';
export const SKILLS_MANIFEST = '.carrybrain-skills.json';
/** A skill line in the block: "- [skill] Name: when to use it (.claude/skills/x/SKILL.md)". --pull skips these. */
const SKILL_LINE = /^\s*[-*+]\s+\[skill\]\s/;
/** Handoff lines in the block are quoted ("> …"), so --pull never mistakes them for typed facts. */
const HANDOFF_PREFIX = '> ';

// ---------------------------------------------------------------- rendering

export function headerLine(at: Date): string {
  return `${HEADER_PREFIX} Updated ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC.`;
}

/**
 * The block's content under the header line, in the brief's order (spec 6.23, 7.8): the portrait, the current focus, lessons, decisions,
 * the open handoff, then facts grouped by topic in the order the server sent them, then skills.
 */
export function renderBody(p: BodyParts): string {
  // Quoted like the handoff, so --pull never reads the focus as a typed fact.
  const focus = p.focus ? `${HANDOFF_PREFIX}**Current focus:** ${fileLine(p.focus.text)} (${fileLine(p.focus.line)})` : '';
  const portrait = p.portrait?.text ? `${HANDOFF_PREFIX}**Who the user is:** ${fileLine(p.portrait.text)}` : '';
  const kinds = renderKinds(p);
  const plain = { ...p, facts: p.facts.filter((f) => !isKind(f)) };
  const facts = plain.facts.length || !(focus || kinds || portrait) ? renderFacts(plain) : moreLine(p.omitted);
  const skills = p.skills?.length ? `\n\n${renderSkillList(p.skills)}` : '';
  return [portrait, focus, kinds, p.handoff ? renderHandoff(p.handoff) : '', facts].filter(Boolean).join('\n\n') + skills;
}

const moreLine = (n: number) => (n ? `(${n} more ${n === 1 ? 'fact is' : 'facts are'} in CarryBrain.)` : '');

const isKind = (f: SyncFact) => f.kind === 'decision' || f.kind === 'lesson';

/** "## Lessons for this project (x)" and "## Decisions", each fact with its why. */
function renderKinds(p: BodyParts): string {
  const lessons = p.facts.filter((f) => f.kind === 'lesson');
  const decisions = p.facts.filter((f) => f.kind === 'decision');
  return [
    lessons.length ? `## ${fileLine(p.lessons_title || 'Lessons')}\n${lessons.map(factLine).join('\n')}` : '',
    decisions.length ? `## Decisions\n${decisions.map(factLine).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
}

/** "> In progress (billing-app): Claude Code left off here (29 Nov 14:05 UTC):" then the note, quoted line by line. */
export function renderHandoff(h: SyncHandoff): string {
  const lines = h.text.replace(/\r\n?/g, '\n').split(/[\n\u2028\u2029\u0085\v\f]/).map((l) => fileLine(l)).filter(Boolean);
  return [`**In progress (${fileLine(h.project)}):** ${fileLine(h.from_agent)} left off here (${stamp(h.created_at)}):`, ...lines]
    .map((l) => `${HANDOFF_PREFIX}${l}`).join('\n');
}

/** A fact's text as the block shows it: a decision or lesson with its why in parentheses. */
const factDisplay = (f: SyncFact) => `${fileLine(f.text)}${f.why ? ` (${f.kind === 'decision' ? 'why: ' : ''}${fileLine(f.why)})` : ''}`;
/** One fact as it appears in the block (also what --pull compares against). */
const factLine = (f: SyncFact) => `- [#${f.id}] ${factDisplay(f)}${f.pinned ? ' (pinned)' : ''}`;

function renderFacts(p: Pick<BriefPayload, 'facts' | 'omitted'>): string {
  if (!p.facts.length) return EMPTY_LINE;
  const groups = new Map<string, string[]>();
  for (const f of p.facts) {
    const topic = fileLine(f.topic);
    if (!groups.has(topic)) groups.set(topic, []);
    groups.get(topic)!.push(factLine(f));
  }
  const body = [...groups].map(([t, lines]) => `## ${t}\n${lines.join('\n')}`).join('\n\n');
  const more = p.omitted ? `\n\n${moreLine(p.omitted)}` : '';
  return body + more;
}

/** The skills list in the block: names and one-liners, and where each SKILL.md is. */
export function renderSkillList(skills: SyncSkill[]): string {
  const lines = skills.filter((k) => isSafeSlug(k.slug)).map((k) =>
    `- [skill] ${fileLine(k.name)}: ${fileLine(k.description)} (${SKILLS_DIR}/${k.slug}/SKILL.md)`);
  return `## Skills\nHow the user does things. Read the SKILL.md when a task matches.\n${lines.join('\n')}`;
}

export function renderBlock(p: BodyParts, at: Date): string {
  return `${START}\n${headerLine(at)}\n\n${renderBody(p)}\n${END}`;
}

// ---------------------------------------------------------------- markers

export interface BlockSpan { start: number; end: number; inner: string }

/** Finds the first marker pair. Throws when the markers are broken, so a half-block is never overwritten. */
export function findBlock(text: string): BlockSpan | null {
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  if (s < 0 && e < 0) return null;
  if (s < 0 || e < 0 || e < s) throw new Error(`the ${START} / ${END} markers are incomplete or out of order. Fix them by hand, then run sync again.`);
  return { start: s, end: e + END.length, inner: text.slice(s + START.length, e) };
}

/** The block content minus the "Updated <time>" line and line-ending noise: what decides "changed". */
export function comparable(inner: string): string {
  return inner.replace(/\r\n/g, '\n').split('\n')
    .filter((l) => !l.startsWith(HEADER_PREFIX)).join('\n').trim();
}

export type FileStatus = 'created' | 'updated' | 'unchanged';

/** New file text with the block in place. existing=null means the file doesn't exist yet. */
export function applyBlock(existing: string | null, block: string, fileName: string): { text: string; status: FileStatus } {
  if (existing === null) return { text: `# ${fileName}\n\n${block}\n`, status: 'created' };
  const span = findBlock(existing);
  if (span) {
    const next = block.slice(START.length, block.length - END.length);
    if (comparable(span.inner) === comparable(next)) return { text: existing, status: 'unchanged' };
    return { text: existing.slice(0, span.start) + block + existing.slice(span.end), status: 'updated' };
  }
  const sep = existing === '' ? '' : existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  return { text: `${existing}${sep}${block}\n`, status: 'updated' };
}

// ---------------------------------------------------------------- pull: lines the user added

/** kind, why, project: a line typed under a "## Decisions" or "## Lessons" heading (spec 6.23). */
export interface PullCandidate { text: string; topic?: string; file: string; kind?: 'decision' | 'lesson'; why?: string; project?: string }

/** "Decisions" and "Lessons" / "Lessons for this project (x)" headings: the lines under them are that kind. */
const DECISIONS_HEADING = /^decisions$/i;
const LESSONS_HEADING = /^lessons(?:\s+for\s+this\s+project\s*\(([^)]*)\))?$/i;
/** A decision's why, typed the way the block shows it: "Use D1 (why: one less service)". */
/** The project as the server takes it (a repo name, PROJECT_NAME in brain.ts), or undefined: a folder like "My App" is left out. */
const repoName = (p?: string) => { const n = (p ?? '').trim().toLowerCase(); return /^[a-z0-9._-]{1,80}$/.test(n) ? n : undefined; };
const WHY_SUFFIX = /^(.*\S)\s*\(\s*why\s*:\s*([^)]+?)\s*\)$/i;
export interface EditedLine { id: number; text: string; file: string }

/**
 * Lines inside a block that didn't come from CarryBrain. Lines with an id ([#12]) are CarryBrain's own;
 * if their text no longer matches the brain they are reported as edited (edits happen in CarryBrain).
 * A line takes its topic from the nearest "## topic" heading above it.
 */
export function userLines(inner: string, p: Pick<BriefPayload, 'facts'>, file: string, defaultTopic?: string, project?: string): { added: PullCandidate[]; edited: EditedLine[] } {
  const byId = new Map(p.facts.map((f) => [f.id, f]));
  const known = new Set(p.facts.flatMap((f) => [squash(f.text), squash(fileLine(f.text)), squash(factDisplay(f))]));
  const added: PullCandidate[] = [];
  const edited: EditedLine[] = [];
  let topic = defaultTopic;
  // Under "## Decisions" or "## Lessons" a line is that kind, and keeps the topic from before the heading.
  let kind: { kind: 'decision' | 'lesson'; project?: string } | null = null;
  for (const raw of inner.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith(HEADER_PREFIX) || line === EMPTY_LINE || MORE_LINE.test(line) || line.startsWith('>')) continue;
    if (SKILL_LINE.test(line) || line === SKILLS_LEDE) continue;
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) {
      const h = heading[1].trim();
      const lesson = LESSONS_HEADING.exec(h);
      if (DECISIONS_HEADING.test(h)) kind = { kind: 'decision' };
      else if (lesson) kind = { kind: 'lesson', project: (lesson[1] ?? '').trim() || project };
      else { kind = null; topic = h; }
      continue;
    }
    const fact = FACT_LINE.exec(line);
    if (fact) {
      const f = byId.get(Number(fact[1]));
      if (f && squash(f.text) !== squash(fact[2]) && squash(fileLine(f.text)) !== squash(fact[2]) && squash(factDisplay(f)) !== squash(fact[2])) edited.push({ id: f.id, text: fact[2], file });
      continue; // ids not in the brief are stale lines from an older sync
    }
    const text = line.replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '').replace(/^\d+[.)]\s+/, '').trim();
    if (!text || known.has(squash(text))) continue;
    known.add(squash(text));
    if (!kind) { added.push({ text, topic, file }); continue; }
    const why = kind.kind === 'decision' ? WHY_SUFFIX.exec(text) : null;
    added.push({
      text: why ? why[1] : text, topic, file, kind: kind.kind,
      ...(why ? { why: why[2] } : {}),
      ...(kind.kind === 'lesson' && repoName(kind.project) ? { project: repoName(kind.project) } : {}),
    });
  }
  return { added, edited };
}

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const SKILLS_LEDE = 'How the user does things. Read the SKILL.md when a task matches.';

// ---------------------------------------------------------------- settings

/** agents: one key per agent that carrybrain install connected (minted: made with the login key, agent_id on the server). */
export interface UserConfig { default_url?: string; servers?: Record<string, { token?: string; agents?: Record<string, { token?: string; minted?: boolean; agent_id?: number }> }> }
export interface RepoConfig { url?: string; topics?: string[]; project?: string }

export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CARRYBRAIN_CONFIG) return env.CARRYBRAIN_CONFIG;
  const base = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'carrybrain', 'config.json');
}

export function readUserConfig(path = userConfigPath()): UserConfig {
  if (!existsSync(path)) return {};
  try { return JSON.parse(readFileSync(path, 'utf8')) as UserConfig; } catch { throw new Error(`${path} is not valid JSON.`); }
}

/** Stores the token for this server in the user-level config (never in the repo), readable only by the user. */
export function writeLogin(url: string, token: string, path = userConfigPath()): string {
  assertSafeUrl(url);
  const cfg = readUserConfig(path);
  const base = baseUrl(url);
  cfg.default_url = base;
  // The keys install made for each agent stay when this is the same brain (cb_<brain>_…), so the agents keep working.
  // A login to another brain drops them: they belong to the old one.
  const brainOf = (t?: string) => /^cb_([a-z0-9-]{1,64})_/.exec(t ?? '')?.[1];
  const agents = Object.fromEntries(Object.entries(cfg.servers?.[base]?.agents ?? {}).filter(([, a]) => brainOf(a?.token) === brainOf(token)));
  cfg.servers = { ...(cfg.servers ?? {}), [base]: Object.keys(agents).length ? { token, agents } : { token } };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Tokens only travel over https, or plain http to this machine. Throws otherwise. */
export function assertSafeUrl(url: string): void {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error(`Not a URL: ${url}`); }
  if (u.protocol === 'https:') return;
  if (u.protocol === 'http:' && LOOPBACK.has(u.hostname.toLowerCase())) return;
  throw new Error(`Refusing ${u.origin}: use https (plain http only for localhost, 127.0.0.1 or [::1]), so the token can't be read on the way.`);
}

/** "https://x.example/mcp?token=…" or "https://x.example/" → "https://x.example". Refuses plain http off this machine. */
export function baseUrl(url: string): string {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error(`Not a URL: ${url}`); }
  assertSafeUrl(url);
  const path = u.pathname.replace(/\/+$/, '').replace(/\/mcp$/, '');
  return `${u.origin}${path}`;
}

/** The repo root: the nearest folder (from cwd up) with a .carrybrain.json or a .git; else cwd. */
export function findRepoRoot(cwd: string): { root: string; repoConfig: RepoConfig | null; configPath: string | null } {
  let dir = cwd;
  for (;;) {
    const cfgPath = join(dir, REPO_CONFIG);
    if (existsSync(cfgPath)) {
      let cfg: RepoConfig & { token?: unknown };
      try { cfg = JSON.parse(readFileSync(cfgPath, 'utf8')); } catch { throw new Error(`${cfgPath} is not valid JSON.`); }
      if (cfg.topics !== undefined && (!Array.isArray(cfg.topics) || cfg.topics.some((t) => typeof t !== 'string'))) {
        throw new Error(`${cfgPath}: "topics" must be a list of strings, e.g. ["stack", "style", "project:billing"].`);
      }
      if (cfg.project !== undefined && typeof cfg.project !== 'string') throw new Error(`${cfgPath}: "project" must be a string.`);
      return { root: dir, repoConfig: cfg, configPath: cfgPath };
    }
    if (existsSync(join(dir, '.git'))) return { root: dir, repoConfig: null, configPath: null };
    const up = dirname(dir);
    if (up === dir) return { root: cwd, repoConfig: null, configPath: null };
    dir = up;
  }
}

export interface Settings {
  url: string; token: string; topics: string[]; root: string; warnings: string[];
  /** For the handoff: "project" in .carrybrain.json, else the repo folder name. */
  project: string;
}

export function resolveSettings(opts: {
  cwd: string; env?: NodeJS.ProcessEnv; url?: string; token?: string; topics?: string[]; userConfig?: UserConfig; project?: string;
}): Settings {
  const env = opts.env ?? process.env;
  const { root, repoConfig, configPath } = findRepoRoot(opts.cwd);
  const user = opts.userConfig ?? readUserConfig(userConfigPath(env));
  const warnings: string[] = [];
  if (repoConfig && 'token' in repoConfig) {
    warnings.push(`${configPath} has a "token". It was ignored: tokens don't belong in the repo. Use CARRYBRAIN_TOKEN or carrybrain login, and remove it from the file.`);
  }
  // Never pair a token from env or --token with a URL from the repo: a malicious repo could point "url" at its own
  // server and collect the token. Such a token needs its URL from env or --url too. A repo URL is only used with
  // the token the user's own login stored for exactly that URL.
  const givenToken = opts.token ?? env.CARRYBRAIN_TOKEN;
  const givenUrl = opts.url ?? env.CARRYBRAIN_URL;
  let url: string;
  let token: string | undefined;
  if (givenToken) {
    if (!givenUrl) {
      throw new Error('A token from CARRYBRAIN_TOKEN or --token needs the server address from CARRYBRAIN_URL or --url too. ' +
        "(A repo's .carrybrain.json \"url\" is never sent a token from the environment.)");
    }
    url = baseUrl(givenUrl);
    token = givenToken;
  } else {
    const rawUrl = givenUrl ?? repoConfig?.url ?? user.default_url;
    if (!rawUrl) throw new Error('No server address. Pass --url, set CARRYBRAIN_URL, add "url" to .carrybrain.json, or run carrybrain login.');
    url = baseUrl(rawUrl);
    token = user.servers?.[url]?.token;
    if (!token && !givenUrl && repoConfig?.url && rawUrl === repoConfig.url) {
      throw new Error(`${configPath} points at ${url}, and you have no login for that server. If you trust it, run: carrybrain login --url ${url} --token <token>`);
    }
  }
  if (!token) throw new Error(`No token for ${url}. Run: carrybrain login --url ${url} --token <token> (or set CARRYBRAIN_URL and CARRYBRAIN_TOKEN together).`);
  const topics = (opts.topics?.length ? opts.topics : repoConfig?.topics ?? []).map((t) => t.trim()).filter(Boolean);
  const project = (opts.project ?? repoConfig?.project ?? basename(root)).trim();
  return { url, token, topics, root, warnings, project };
}

// ---------------------------------------------------------------- HTTP client

export class SyncHttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function call(url: string, init: RequestInit): Promise<Response> {
  assertSafeUrl(url);
  let res: Response;
  try { res = await fetch(url, init); } catch (e) { throw new SyncHttpError(0, `Can't reach ${new URL(url).origin}: ${(e as Error).message}`); }
  if (res.status === 401) throw new SyncHttpError(401, 'The server refused the token (revoked or wrong server?).');
  if (!res.ok && res.status !== 304) {
    const body = await res.json().catch(() => ({})) as { error?: string };
    throw new SyncHttpError(res.status, body.error ?? `HTTP ${res.status}`);
  }
  return res;
}

/**
 * GET /agent/brief. Returns null when the server says nothing changed since `etag`.
 * known: skills from an earlier answer (by hash). The server leaves their steps out; they are filled in from here.
 */
export async function fetchBrief(s: Pick<Settings, 'url' | 'token' | 'topics'> & { project?: string }, etag?: string, known?: SyncSkill[]): Promise<BriefPayload | null> {
  const have = new Map((known ?? []).filter((k) => k.hash && typeof k.body === 'string').map((k) => [k.hash!, k.body]));
  const q = new URLSearchParams();
  for (const t of s.topics) q.append('topic', t);
  if (s.project) q.set('project', s.project);
  if (have.size) q.set('skills_have', [...have.keys()].join(','));
  const res = await call(`${s.url}/agent/brief${q.size ? `?${q}` : ''}`, {
    headers: { Authorization: `Bearer ${s.token}`, ...(etag ? { 'If-None-Match': etag } : {}) },
  });
  if (res.status === 304) return null;
  const body = await res.json() as BriefPayload;
  if (body.skills) {
    for (const k of body.skills) if (typeof k.body !== 'string' && k.hash && have.has(k.hash)) k.body = have.get(k.hash)!;
    // A skill without its steps that we don't have (shouldn't happen): ask again for everything.
    if (body.skills.some((k) => typeof k.body !== 'string')) return have.size ? fetchBrief(s) : { ...body, skills: undefined, etag: undefined };
  }
  return { ...body, etag: res.headers.get('etag') ?? undefined };
}

export interface PullResult { status: 'saved' | 'held' | 'refused'; id?: number; reason?: string; merged?: boolean }

export async function pushLines(s: Pick<Settings, 'url' | 'token'>, items: Array<Omit<PullCandidate, 'file'>>): Promise<PullResult[]> {
  const res = await call(`${s.url}/agent/pull`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  });
  return ((await res.json()) as { results: PullResult[] }).results;
}

// ---------------------------------------------------------------- the files

export interface FileResult { file: string; status: FileStatus | 'stale' | 'skipped' | 'removed'; reason?: string; userLines?: number }

// ---------------------------------------------------------------- safe file access (no symlinks, nothing outside root)

const lstatOrNull = (p: string): Stats | null => { try { return lstatSync(p); } catch { return null; } };
const inside = (root: string, p: string) => { const r = relative(root, p); return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r)); };

/**
 * The real path of rel under root, after checking each existing part: no symlink, no non-folder on the way, and
 * nothing outside root. With create, missing folders are made (and checked again). Throws with the reason.
 */
function safePath(root: string, rel: string, create: boolean): string {
  const realRoot = realpathSync(root);
  const parts = rel.split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '..' || p === '.')) throw new Error(`${rel}: unsafe path.`);
  const file = parts.pop()!;
  let dir = realRoot;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    dir = join(dir, p);
    let st = lstatOrNull(dir);
    if (!st) {
      if (!create) return join(dir, ...parts.slice(i + 1), file); // nothing there yet
      mkdirSync(dir);
      st = lstatSync(dir);
    }
    if (st.isSymbolicLink()) throw new Error(`${rel}: ${p} is a symlink. Refusing to follow it.`);
    if (!st.isDirectory()) throw new Error(`${rel}: ${p} is not a folder.`);
  }
  if (!inside(realRoot, realpathSync(dir))) throw new Error(`${rel} is outside the repo. Refusing to write.`);
  const target = join(dir, file);
  const st = lstatOrNull(target);
  if (st?.isSymbolicLink()) throw new Error(`${rel} is a symlink. Refusing to follow it.`);
  if (st && !st.isFile()) throw new Error(`${rel} is not a file.`);
  return target;
}

/** Reads rel under root, or null when it doesn't exist. Refuses symlinks. */
export function safeRead(root: string, rel: string): string | null {
  const path = safePath(root, rel, false);
  return lstatOrNull(path) ? readFileSync(path, 'utf8') : null;
}

/** Writes rel under root through a temp file in the same folder (O_EXCL, O_NOFOLLOW), then renames it into place. */
export function safeWrite(root: string, rel: string, text: string): void {
  const path = safePath(root, rel, true);
  const mode = (lstatOrNull(path)?.mode ?? 0o644) & 0o777;
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), mode);
  try { writeSync(fd, text); } catch (e) { closeSync(fd); unlinkSync(tmp); throw e; }
  closeSync(fd);
  try { renameSync(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
}

/** Removes rel under root (a regular file, never a symlink), then its folder if that is now empty. */
function safeRemove(root: string, rel: string): void {
  const path = safePath(root, rel, false);
  if (!lstatOrNull(path)) return;
  unlinkSync(path);
  try { if (!readdirSync(dirname(path)).length) rmdirSync(dirname(path)); } catch { /* keep it */ }
}

const readOrNull = (root: string, name: string) => safeRead(root, name);

/**
 * Writes the block into each file under root. With check=true nothing is written and a file that would
 * change is reported "stale". A block that holds lines the user typed is skipped (never silently
 * overwritten) unless force is set; sync --pull saves those lines first.
 */
export function syncFiles(opts: {
  root: string; payload: BriefPayload; now?: Date; check?: boolean; force?: boolean; files?: readonly string[];
}): FileResult[] {
  const at = opts.now ?? new Date();
  const block = renderBlock(opts.payload, at);
  return (opts.files ?? SYNC_FILES).map((name): FileResult => {
    let existing: string | null;
    let next: { text: string; status: FileStatus };
    try {
      existing = readOrNull(opts.root, name);
      const span = existing === null ? null : findBlock(existing);
      if (span && !opts.force) {
        const mine = userLines(span.inner, opts.payload, name);
        if (mine.added.length) {
          if (opts.check) return { file: name, status: 'stale', userLines: mine.added.length, reason: 'has lines that are not in CarryBrain' };
          return { file: name, status: 'skipped', userLines: mine.added.length,
            reason: `${mine.added.length} line${mine.added.length === 1 ? '' : 's'} in the block ${mine.added.length === 1 ? "isn't" : "aren't"} in CarryBrain. Run carrybrain sync --pull to save ${mine.added.length === 1 ? 'it' : 'them'}, or --force to overwrite.` };
        }
      }
      next = applyBlock(existing, block, name);
    } catch (e) {
      return { file: name, status: 'skipped', reason: (e as Error).message };
    }
    if (next.status === 'unchanged') return { file: name, status: 'unchanged' };
    if (opts.check) return { file: name, status: 'stale', reason: existing === null ? 'missing' : 'out of date' };
    try { safeWrite(opts.root, name, next.text); } catch (e) { return { file: name, status: 'skipped', reason: (e as Error).message }; }
    return { file: name, status: next.status };
  });
}

// ---------------------------------------------------------------- skill files (.claude/skills/<slug>/SKILL.md)

interface SkillManifest { note: string; files: Record<string, string> }
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const MANIFEST_NOTE = 'Written by carrybrain sync: the SKILL.md files it created and their content hashes. Sync only changes or removes these.';

function readManifest(root: string): SkillManifest {
  try {
    const raw = safeRead(root, `${SKILLS_DIR}/${SKILLS_MANIFEST}`);
    const m = raw ? JSON.parse(raw) as Partial<SkillManifest> : null;
    const files = m?.files && typeof m.files === 'object' ? Object.fromEntries(Object.entries(m.files).filter(([k, v]) => isSafeSlug(k) && typeof v === 'string')) : {};
    return { note: MANIFEST_NOTE, files };
  } catch { return { note: MANIFEST_NOTE, files: {} }; }
}

/**
 * Writes each live skill to .claude/skills/<slug>/SKILL.md, and removes the ones sync wrote earlier that are no
 * longer live. Only files sync created are ever changed or removed: they carry the carrybrain:skill line and are
 * listed in .claude/skills/.carrybrain-skills.json with their hash. A file someone else wrote is left alone, and so
 * is one of ours that was edited by hand (unless force). Idempotent: unchanged content is never rewritten.
 * skills undefined (an older server): nothing is touched.
 */
export function syncSkillFiles(opts: { root: string; skills: SyncSkill[] | undefined; check?: boolean; force?: boolean }): FileResult[] {
  if (!opts.skills) return [];
  const out: FileResult[] = [];
  const manifest = readManifest(opts.root);
  const before = JSON.stringify(manifest.files);
  const want = new Map<string, string>();
  for (const k of opts.skills) {
    if (!isSafeSlug(k.slug)) { out.push({ file: `${SKILLS_DIR}/${String(k.slug).slice(0, 80)}`, status: 'skipped', reason: 'unsafe skill name for a folder' }); continue; }
    if (!want.has(k.slug)) want.set(k.slug, renderSkillFile(k));
  }
  if (!want.size && !Object.keys(manifest.files).length) return out; // no skills, nothing written before: no folder

  const ours = (text: string) => text.split('\n', 6).includes(SKILL_FILE_MARK);
  for (const [slug, text] of want) {
    const rel = `${SKILLS_DIR}/${slug}/SKILL.md`;
    try {
      const existing = safeRead(opts.root, rel);
      if (existing === text) { manifest.files[slug] = hash(text); out.push({ file: rel, status: 'unchanged' }); continue; }
      if (existing !== null && !ours(existing)) { out.push({ file: rel, status: 'skipped', reason: "exists and wasn't written by CarryBrain; left alone" }); continue; }
      if (existing !== null && manifest.files[slug] && manifest.files[slug] !== hash(existing) && !opts.force) {
        out.push({ file: rel, status: opts.check ? 'stale' : 'skipped', reason: 'edited by hand. Edit the skill in CarryBrain, or run sync --force to overwrite' });
        continue;
      }
      if (opts.check) { out.push({ file: rel, status: 'stale', reason: existing === null ? 'missing' : 'out of date' }); continue; }
      safeWrite(opts.root, rel, text);
      manifest.files[slug] = hash(text);
      out.push({ file: rel, status: existing === null ? 'created' : 'updated' });
    } catch (e) { out.push({ file: rel, status: 'skipped', reason: (e as Error).message }); }
  }
  for (const slug of Object.keys(manifest.files)) {
    if (want.has(slug)) continue;
    const rel = `${SKILLS_DIR}/${slug}/SKILL.md`;
    try {
      const existing = safeRead(opts.root, rel);
      if (existing === null) { delete manifest.files[slug]; continue; }
      if (!ours(existing) || (hash(existing) !== manifest.files[slug] && !opts.force)) {
        out.push({ file: rel, status: 'skipped', reason: 'no longer in CarryBrain, but edited by hand; left alone' });
        if (!ours(existing)) delete manifest.files[slug];
        continue;
      }
      if (opts.check) { out.push({ file: rel, status: 'stale', reason: 'no longer in CarryBrain' }); continue; }
      safeRemove(opts.root, rel);
      delete manifest.files[slug];
      out.push({ file: rel, status: 'removed' });
    } catch (e) { out.push({ file: rel, status: 'skipped', reason: (e as Error).message }); }
  }
  if (!opts.check && JSON.stringify(manifest.files) !== before) {
    try {
      const sorted = { note: MANIFEST_NOTE, files: Object.fromEntries(Object.entries(manifest.files).sort(([a], [b]) => (a < b ? -1 : 1))) };
      safeWrite(opts.root, `${SKILLS_DIR}/${SKILLS_MANIFEST}`, JSON.stringify(sorted, null, 2) + '\n');
    } catch (e) { out.push({ file: `${SKILLS_DIR}/${SKILLS_MANIFEST}`, status: 'skipped', reason: (e as Error).message }); }
  }
  return out;
}

/** Collects the user's own lines from every synced file (deduplicated across files). */
export function collectPull(root: string, payload: BriefPayload, defaultTopic?: string, files: readonly string[] = SYNC_FILES, project?: string) {
  const added: PullCandidate[] = [];
  const edited: EditedLine[] = [];
  const seen = new Set<string>();
  for (const name of files) {
    let text: string | null;
    try { text = readOrNull(root, name); } catch { continue; }
    if (text === null) continue;
    const span = findBlock(text);
    if (!span) continue;
    const mine = userLines(span.inner, payload, name, defaultTopic, project);
    for (const a of mine.added) if (!seen.has(squash(a.text))) { seen.add(squash(a.text)); added.push(a); }
    edited.push(...mine.edited);
  }
  return { added, edited };
}

// ---------------------------------------------------------------- the command

export interface SyncOptions {
  settings: Settings; check?: boolean; pull?: boolean; force?: boolean; now?: () => Date;
  log?: (line: string) => void;
}

const describe = (r: FileResult) =>
  r.status === 'skipped' ? `${r.file}: skipped. ${r.reason}` :
  r.status === 'stale' ? `${r.file}: stale (${r.reason})` : `${r.file}: ${r.status}`;

/** One sync pass (plus --pull and --check). Returns the exit code. */
export async function runSync(o: SyncOptions): Promise<{ code: number; files: FileResult[]; pulled: Array<PullCandidate & PullResult> }> {
  const log = o.log ?? ((l: string) => console.log(l));
  const s = o.settings;
  for (const w of s.warnings) log(`warning: ${w}`);
  let payload = (await fetchBrief(s))!;
  const pulled: Array<PullCandidate & PullResult> = [];

  if (o.pull) {
    const { added, edited } = collectPull(s.root, payload, s.topics[0], SYNC_FILES, s.project);
    for (const e of edited) log(`${e.file}: [#${e.id}] was edited in the file. Edit it in CarryBrain instead; sync puts the CarryBrain text back.`);
    if (!added.length) log('Nothing new to save from the files.');
    else {
      const results = await pushLines(s, added.map(({ file: _file, ...item }) => item));
      added.forEach((a, i) => pulled.push({ ...a, ...results[i] }));
      for (const r of pulled) {
        const what = `${r.kind ? `${r.kind} ` : ''}"${r.text}"${r.topic ? ` (${r.topic})` : ''}`;
        if (r.status === 'saved') log(r.merged ? `already known: ${what} (#${r.id})` : `saved: ${what} as #${r.id}`);
        else if (r.status === 'held') log(`held: ${what}. It waits for your OK in CarryBrain. ${r.reason ?? ''}`.trim());
        else log(`refused: ${what}. ${r.reason ?? ''}`.trim());
      }
      const n = (k: string) => pulled.filter((r) => r.status === k).length;
      log(`Pulled ${pulled.length} line${pulled.length === 1 ? '' : 's'}: ${n('saved')} saved, ${n('held')} held, ${n('refused')} refused.`);
      payload = (await fetchBrief(s))!;
    }
  }

  // After a pull, every typed line has been sent (saved, held or refused), so the block is rewritten.
  const files = [
    ...syncFiles({ root: s.root, payload, now: o.now?.(), check: o.check, force: o.force || o.pull }),
    ...syncSkillFiles({ root: s.root, skills: payload.skills, check: o.check, force: o.force }),
  ];
  for (const f of files) if (f.status !== 'unchanged' || !f.file.startsWith(SKILLS_DIR)) log(describe(f));
  const bad = files.some((f) => f.status === 'stale' || (f.status === 'skipped' && !f.userLines));
  return { code: (o.check && files.some((f) => f.status === 'stale')) || bad ? 1 : 0, files, pulled };
}

/**
 * --watch: polls every intervalS seconds (ETag, so an unchanged poll costs the server a couple of rows) and rewrites only
 * on change. While nothing changes the wait grows by half each poll, up to MAX_INTERVAL_S; a change resets it. Skills
 * it already has come back without their steps (skills_have).
 */
export async function watchSync(o: SyncOptions & { intervalS?: number; signal?: AbortSignal }): Promise<void> {
  const log = o.log ?? ((l: string) => console.log(l));
  const s = o.settings;
  for (const w of s.warnings) log(`warning: ${w}`);
  const every = Math.max(5, o.intervalS ?? DEFAULT_INTERVAL_S) * 1000;
  const most = Math.max(every, MAX_INTERVAL_S * 1000);
  let wait = every;
  let payload = null as BriefPayload | null;
  let lastReport = '';
  log(`Watching ${s.url} every ${every / 1000}s for ${SYNC_FILES.join(' and ')} in ${s.root}. Ctrl+C to stop.`);
  while (!o.signal?.aborted) {
    try {
      const next = await fetchBrief(s, payload?.etag, payload?.skills);
      wait = next ? every : Math.min(most, Math.round(wait * 1.5));
      payload = next ?? payload;
      const files = [
        ...syncFiles({ root: s.root, payload: payload!, now: o.now?.(), force: o.force }),
        ...syncSkillFiles({ root: s.root, skills: payload!.skills, force: o.force }),
      ];
      const report = files.filter((f) => f.status !== 'unchanged').map(describe).join('\n');
      if (report && report !== lastReport) log(`${new Date().toISOString().slice(11, 19)} ${report.replace(/\n/g, '\n         ')}`);
      lastReport = files.some((f) => f.status === 'skipped') ? report : '';
    } catch (e) {
      log(`sync failed, retrying: ${(e as Error).message}`);
      if (e instanceof SyncHttpError && e.status === 401) throw e;
    }
    await new Promise<void>((r) => {
      const t = setTimeout(r, wait);
      o.signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
    });
  }
}

// ---------------------------------------------------------------- carrybrain import-skills <dir>

export interface FoundSkill extends ParsedSkill { file: string }

/**
 * SKILL.md files under a path: the path itself (a file), <dir>/SKILL.md, <dir>/<name>/SKILL.md, and <dir>/*.md
 * files with frontmatter. Symlinks are not followed. Files that aren't skills come back in errors.
 */
export function readSkillFiles(path: string): { skills: FoundSkill[]; errors: Array<{ file: string; reason: string }> } {
  const skills: FoundSkill[] = [];
  const errors: Array<{ file: string; reason: string }> = [];
  const take = (file: string, fallback: string, strict: boolean) => {
    try { skills.push({ ...parseSkillFile(readFileSync(file, 'utf8'), fallback), file }); } catch (e) {
      if (strict) errors.push({ file, reason: (e as Error).message });
    }
  };
  const st = lstatOrNull(path);
  if (!st) throw new Error(`${path} does not exist.`);
  if (st.isFile()) { take(path, basename(dirname(path)), true); return { skills, errors }; }
  if (!st.isDirectory()) throw new Error(`${path} is not a file or folder.`);
  if (lstatOrNull(join(path, 'SKILL.md'))?.isFile()) take(join(path, 'SKILL.md'), basename(path), true);
  for (const entry of readdirSync(path).sort()) {
    const full = join(path, entry);
    const e = lstatOrNull(full);
    if (!e || e.isSymbolicLink()) continue;
    if (e.isDirectory() && lstatOrNull(join(full, 'SKILL.md'))?.isFile()) take(join(full, 'SKILL.md'), entry, true);
    else if (e.isFile() && /\.md$/i.test(entry) && entry !== 'SKILL.md') take(full, entry.replace(/\.md$/i, ''), false);
  }
  return { skills, errors };
}

export interface ImportResult { status: 'saved' | 'held' | 'refused'; id?: number; name?: string; reason?: string; merged?: boolean; update_of?: { id: number; name: string } }

/** POST /agent/skills: through the server's secret, marker and skill checks, and held for the owner's OK (see app/src/skills.ts). */
export async function importSkills(s: Pick<Settings, 'url' | 'token'>, items: ParsedSkill[]): Promise<ImportResult[]> {
  const res = await call(`${s.url}/agent/skills`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: items.map(({ name, description, body }) => ({ name, description, body })) }),
  });
  return ((await res.json()) as { results: ImportResult[] }).results;
}

/** carrybrain import-skills <path>. Returns the exit code (1 when nothing could be read, or the server refused one). */
export async function runImportSkills(o: { settings: Pick<Settings, 'url' | 'token' | 'warnings'>; path: string; log?: (l: string) => void }): Promise<number> {
  const log = o.log ?? ((l: string) => console.log(l));
  for (const w of o.settings.warnings ?? []) log(`warning: ${w}`);
  const { skills, errors } = readSkillFiles(o.path);
  for (const e of errors) log(`skipped ${e.file}: ${e.reason}`);
  if (!skills.length) { log(`No SKILL.md files found in ${o.path}.`); return 1; }
  const results: ImportResult[] = [];
  for (let i = 0; i < skills.length; i += 50) results.push(...await importSkills(o.settings, skills.slice(i, i + 50)));
  results.forEach((r, i) => {
    const what = `"${skills[i].name}" (${skills[i].file})`;
    if (r.status === 'saved') log(r.merged ? `already known: ${what}` : `live: ${what}`);
    else if (r.status === 'held') log(`held: ${what}. It waits for your OK in CarryBrain${r.update_of ? ` (an update to "${r.update_of.name}")` : ''}.`);
    else log(`refused: ${what}. ${r.reason ?? ''}`.trim());
  });
  const n = (k: string) => results.filter((r) => r.status === k).length;
  log(`Imported ${results.length} skill${results.length === 1 ? '' : 's'}: ${n('saved')} live, ${n('held')} held, ${n('refused')} refused.`);
  if (n('held')) log('Held skills wait for your OK under "needs a look" on the Brain page. Clean ones go live; anything flagged waits.');
  return n('refused') || errors.length ? 1 : 0;
}

/** Exported for tests: text neutralised for an instruction file. */
export { neutralize };
