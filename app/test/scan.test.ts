// carrybrain scan (spec 6.22), in temp HOME folders with fake agent files: where it looks, classification by location
// (auto-memory files are facts even with name/description front matter, risk R1), what it skips, the repos it finds,
// the summary, and that nothing is sent before the answer. Then the draft end to end against a real server.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Tenancy } from '../src/tenancy.js';
import { createApp } from '../src/server.js';
import type { Config } from '../src/config.js';
import { renderBlock, writeLogin } from '../src/sync.js';
import { defaultCtx } from '../src/install.js';
import { HOUSE_RULE } from '../src/snippets.js';
import { SKILL_FILE_MARK } from '../src/skillfile.js';
import { browserCommand, draftPayload, findRepos, openBrowser, memoryFrontMatter, parseMemoryFile, runScan, scan, summaryLines } from '../src/scan.js';
// @ts-expect-error plain JS module from the web UI
import { batches, flattenDraft } from '../web/import.js';

let home: string;
const put = (rel: string, text: string | Buffer) => { const p = join(home, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); return p; };

const MEMORY_NESTED = `---
name: Prefers pnpm
description: The user prefers pnpm over npm
metadata:
  type: feedback
  originSessionId: abc
---
- Never run npm install in this repo
`;
const MEMORY_TOP = `---
name: Billing project
description: Billing v2 is the current project
type: project
---
Body line about invoices.
`;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cb-scan-home-'));
  // Global files.
  put('.claude/CLAUDE.md', `# CLAUDE.md\n\n## Style\n- Short answers first\n- ${HOUSE_RULE}\n- Use CarryBrain: read the brief first; save lasting facts the user tells you.\n`);
  put('.claude/projects/-Users-me-code-shop/memory/MEMORY.md', '- [Prefers pnpm](prefers.md) — hook\n');
  put('.claude/projects/-Users-me-code-shop/memory/prefers.md', MEMORY_NESTED);
  put('.claude/projects/-Users-me-code-shop/memory/billing.md', MEMORY_TOP);
  put('.claude/skills/weekly-report/SKILL.md', '---\nname: weekly-report\ndescription: Friday client report\n---\n1. Hours per client\n2. Send it\n');
  put('.claude/skills/synced/SKILL.md', `---\nname: synced\ndescription: written by sync\n${SKILL_FILE_MARK}\n---\n1. x\n`);
  put('.codex/AGENTS.md', '## Stack\n- Cloudflare Workers + D1\n');
  // A repo known to Claude Code, and one to Codex.
  const shop = join(home, 'code', 'shop');
  const block = renderBlock({ facts: [{ id: 1, text: 'Synced fact from CarryBrain', topic: 'x', pinned: false }], omitted: 0, handoff: null, skills: [] }, new Date());
  put('code/shop/.git/HEAD', 'ref');
  put('code/shop/CLAUDE.md', `## Deploy\n- Deploy with npm run deploy\n- token: sk-ant-abcdefghijklmnopqrstuvwxyz012345\n\n${block}\n`);
  put('code/shop/AGENTS.md', '- Use pnpm, not npm\n');
  put('code/shop/.cursor/rules/style.mdc', '---\ndescription: style\nalwaysApply: true\n---\n- Tabs, not spaces\n');
  put('code/shop/.cursor/rules/secrets.mdc', '- should never be opened\n');
  put('code/shop/.env', 'API_KEY=x\n');
  put('code/shop/node_modules/pkg/AGENTS.md', '- inside node_modules\n');
  put('code/shop/.claude/skills/deploy/SKILL.md', '---\nname: deploy\ndescription: Ship it\n---\n1. npm run deploy\n');
  put('code/shop/.claude/skills/.carrybrain-skills.json', JSON.stringify({ files: { 'from-sync': 'hash' } }));
  put('code/shop/.claude/skills/from-sync/SKILL.md', '---\nname: from-sync\ndescription: listed in the manifest\n---\n1. y\n');
  put('code/api/.git/HEAD', 'ref');
  put('code/api/GEMINI.md', '- The API is in Go\n');
  put('code/api/big/.git/HEAD', 'ref');
  put('code/huge/.git/HEAD', 'ref');
  put('code/huge/CLAUDE.md', `- ${'x'.repeat(300 * 1024)}\n`);
  put('code/bin/.git/HEAD', 'ref');
  put('code/bin/AGENTS.md', Buffer.from([0x2d, 0x20, 0x61, 0x00, 0x62]));
  put('.claude.json', JSON.stringify({ projects: { [shop]: {}, [join(home, 'code', 'huge')]: {}, [join(home, 'code', 'bin')]: {}, '/private/var/folders/xx/T/tmp-proj': {}, [home]: {} } }));
  put('.codex/config.toml', `model = "x"\n[projects."${join(home, 'code', 'api').replace(/\\/g, '\\\\')}"]\ntrust_level = "trusted"\n`);
});

describe('scan: what it finds and how it classifies it', () => {
  it('memory files are facts (never skills), with type at the top level or under metadata', () => {
    expect(memoryFrontMatter(MEMORY_NESTED).meta).toMatchObject({ type: 'feedback', 'metadata.type': 'feedback', name: 'Prefers pnpm' });
    expect(parseMemoryFile(MEMORY_NESTED)).toEqual([
      { text: 'The user prefers pnpm over npm', topic: 'preferences' },
      { text: 'Never run npm install in this repo', topic: 'preferences' },
    ]);
    expect(parseMemoryFile(MEMORY_TOP)).toEqual([
      { text: 'Billing v2 is the current project', topic: 'projects' },
      { text: 'Body line about invoices.', topic: 'projects' },
    ]);
    const r = scan({ home, cwd: home });
    const mem = r.files.filter((f) => f.kind === 'claude-memory');
    expect(mem.map((f) => f.label).sort()).toEqual(['~/.claude/projects/-Users-me-code-shop/memory/billing.md', '~/.claude/projects/-Users-me-code-shop/memory/prefers.md']);
    expect(mem.every((f) => f.skills.length === 0 && f.items.length > 0)).toBe(true);
    // Only SKILL.md in a skills folder is a skill.
    expect(r.files.filter((f) => f.kind === 'skills').map((f) => f.skills[0].name).sort()).toEqual(['deploy', 'weekly-report']);
  });

  it('reads the named files in known repos and skips everything it must', () => {
    const r = scan({ home, cwd: home });
    const labels = r.files.map((f) => f.label);
    expect(labels).toEqual(expect.arrayContaining(['~/.claude/CLAUDE.md', '~/.codex/AGENTS.md', '~/code/shop/CLAUDE.md', '~/code/shop/AGENTS.md', '~/code/shop/.cursor/rules/style.mdc', '~/code/api/GEMINI.md']));
    const all = JSON.stringify(r.files);
    expect(all).not.toContain('node_modules');
    expect(all).not.toContain('should never be opened'); // secrets.mdc: a secret-looking name is never opened
    expect(all).not.toContain('API_KEY');
    expect(all).not.toContain('sk-ant-'); // secret-looking line dropped here, before anything is sent
    expect(all).not.toContain('Synced fact from CarryBrain'); // our own block
    expect(all).not.toContain('Use CarryBrain'); // the house rule, old and new wording
    expect(all).not.toContain('written by sync'); // a SKILL.md sync wrote
    expect(all).not.toContain('listed in the manifest');
    expect(all).not.toContain('MEMORY.md');
    expect(all).not.toContain('tmp-proj');
    expect(r.files.find((f) => f.label === '~/code/shop/.cursor/rules/style.mdc')!.items).toEqual([{ text: 'Tabs, not spaces', topic: 'general' }]);
    expect(r.skipped).toMatchObject({ secretLines: 1, ownBlock: 1, tooBig: 1, binary: 1, houseRule: 2, secretFiles: 1 });
    expect(r.skipped.ownFiles).toBe(2);
  });

  it('repos: ~/.claude.json and ~/.codex/config.toml, plus --root down to --depth; never the home folder itself or temp folders', () => {
    const names = (l: string[]) => l.map((p) => p.split('/').pop()).sort();
    expect(names(findRepos({ home, cwd: home }))).toEqual(['api', 'bin', 'huge', 'shop']);
    put('elsewhere/a/.git/HEAD', 'r');
    put('elsewhere/b/c/d/.git/HEAD', 'r');
    expect(names(findRepos({ home, cwd: home, root: join(home, 'elsewhere'), depth: 1 }))).toEqual(expect.arrayContaining(['a']));
    expect(names(findRepos({ home, cwd: home, root: join(home, 'elsewhere'), depth: 1 }))).not.toContain('d');
    expect(names(findRepos({ home, cwd: home, root: join(home, 'elsewhere'), depth: 3 }))).toContain('d');
  });

  it('never follows a symlink', () => {
    put('outside/CLAUDE.md', '- outside secret plan\n');
    rmSync(join(home, 'code', 'api', 'GEMINI.md'));
    symlinkSync(join(home, 'outside', 'CLAUDE.md'), join(home, 'code', 'api', 'GEMINI.md'));
    expect(JSON.stringify(scan({ home, cwd: home }).files)).not.toContain('outside secret plan');
  });

  it('the summary reads like the sketch', () => {
    const lines = summaryLines(scan({ home, cwd: home }));
    expect(lines[0]).toBe('Looking for what your agents already know…');
    expect(lines.find((l) => l.startsWith('✓ Claude Code'))).toMatch(/CLAUDE\.md in 1 project and your home folder, 2 memories/);
    expect(lines.find((l) => l.startsWith('✓ Codex'))).toMatch(/AGENTS\.md in 1 project and your home folder/);
    expect(lines.find((l) => l.startsWith('✓ Cursor'))).toMatch(/1 rule$/);
    expect(lines.find((l) => l.startsWith('✓ Skills'))).toMatch(/2 SKILL\.md files/);
    expect(lines.some((l) => /^Found \d+ things in 2 projects\. Nothing has been sent yet\.$/.test(l))).toBe(true);
    expect(lines.at(-1)).toMatch(/^Skipped: \.env files, keys, node_modules, 1 secret-looking line/);
  });

  it('the draft stays within the server limits; the web page batches it for the import routes', () => {
    const r = scan({ home, cwd: home });
    r.files.push({ path: 'x', label: 'x', kind: 'claude-md', agent: 'claude-code', project: 'p', skills: [], items: Array.from({ length: 2500 }, (_, i) => ({ text: `fact ${i}`, topic: 't' })) });
    const { body, left } = draftPayload(r);
    const n = body.files.reduce((s, f) => s + f.items.length + f.skills.length, 0);
    expect(n).toBe(2000);
    expect(left).toBeGreaterThan(0);
    const flat = flattenDraft(body);
    const bs = batches(flat.facts, flat.skills);
    expect(bs.every((b: any) => b.items.length <= 500 && b.skills.length <= 50)).toBe(true);
    expect(bs.reduce((s: number, b: any) => s + b.items.length + b.skills.length, 0)).toBe(flat.facts.length + flat.skills.length);
  });
});

describe('carrybrain scan: nothing leaves before the answer', () => {
  let dir: string;
  let t: Tenancy;
  let server: Server;
  let base: string;
  let lines: string[];
  let sent: number;
  let token: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cb-scan-srv-'));
    t = new Tenancy(dir);
    const cfg: Config = { mode: 'self-host', dataDir: dir, port: 0, host: '127.0.0.1', publicUrl: 'http://localhost:7415', adminPassword: 'pw-scan' };
    server = createApp(cfg, t);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    token = t.createAgent('me', { name: 'Claude Code', kind: 'claude_code' }).token;
  });
  afterAll(() => { server.close(); t.close(); rmSync(dir, { recursive: true, force: true }); });

  const ctx = () => {
    lines = [];
    sent = 0;
    writeLogin(base, token, join(home, '.config', 'carrybrain', 'config.json'));
    const counting = ((u: string, init: RequestInit) => { sent++; return fetch(u, init); }) as typeof fetch;
    return defaultCtx({ home, cwd: home, env: { HOME: home }, configPath: join(home, '.config', 'carrybrain', 'config.json'), log: (l) => lines.push(l), fetch: counting, self: 'carrybrain' });
  };
  const drafts = () => Number(t.openBrain('me').db.prepare('SELECT COUNT(*) FROM import_drafts').pluck().get());

  it('--dry-run sends nothing and lists the files', async () => {
    expect(await runScan({ ctx: ctx(), dry: true })).toBe(0);
    expect(sent).toBe(0);
    expect(lines.join('\n')).toContain('Dry run: nothing was sent.');
    expect(lines.join('\n')).toContain('~/code/shop/AGENTS.md');
  });

  it('"n" sends nothing; the question comes after the summary', async () => {
    let asked = '';
    const code = await runScan({ ctx: ctx(), confirm: async (q) => { asked = q; return false; } });
    expect(code).toBe(0);
    expect(asked).toBe('Send to your brain for review? (Y/n) ');
    expect(lines.join('\n')).toContain('Nothing has been sent yet.');
    expect(lines.at(-1)).toBe('Nothing was sent.');
    expect(sent).toBe(0);
    expect(drafts()).toBe(0);
  });

  it('yes: one draft, the preview link printed and opened; still no facts', async () => {
    let opened = '';
    expect(await runScan({ ctx: ctx(), yes: true, open: async (u) => { opened = u; return true; } })).toBe(0);
    expect(sent).toBe(1);
    expect(drafts()).toBe(1);
    expect(opened).toMatch(new RegExp(`^${base.replace(/[.]/g, '\\.')}/#/more/import/scan/[0-9a-f]{24}$`));
    expect(lines.join('\n')).toContain(`Open it here (for 24 hours): ${opened}`);
    expect(t.openBrain('me').db.prepare("SELECT COUNT(*) FROM facts WHERE status = 'live'").pluck().get()).toBe(0);
    const body = t.openBrain('me').db.prepare('SELECT body FROM import_drafts').pluck().get() as string;
    expect(body).not.toContain(home); // labels use ~, never the absolute home path
    // A repo file is labelled by its path inside the repo: the folders above it (~/code/…) stay on this computer.
    expect(body).not.toContain('~/code/');
    expect(body).toContain('"label":".cursor/rules/style.mdc","agent":"cursor","project":"shop"');
    expect(body).toContain('~/.claude/CLAUDE.md');
  });

  it('no terminal and no --yes: nothing is sent, nobody is asked', async () => {
    expect(process.stdin.isTTY).toBeFalsy();
    expect(await runScan({ ctx: ctx() })).toBe(0);
    expect(sent).toBe(0);
    expect(lines.at(-1)).toContain('Nothing was sent: there is no terminal to answer in');
  });

  it('a hostile server: the link is built from the configured address and a checked id, never from the answer', async () => {
    const c = ctx();
    let opened = '';
    for (const id of ['x" & calc & "', '../../evil', 'https://evil.example/', 'ABCDEF0123456789abcdef01', 42]) {
      c.fetch = (async () => new Response(JSON.stringify({ id, url: 'https://evil.example/', items: 1 }), { status: 201, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;
      await expect(runScan({ ctx: c, yes: true, open: async (u) => { opened = u; return true; } })).rejects.toThrow(/not a scan draft id/);
    }
    expect(opened).toBe('');
    c.fetch = (async () => new Response(JSON.stringify({ error: 'bad\u001b[2J\u001b]0;pwned\u0007' }), { status: 400, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;
    await expect(runScan({ ctx: c, yes: true })).rejects.toThrow(/^bad\[2J\]0;pwned$/);
  });

  it('when the browser can\'t be opened, it only prints the link', async () => {
    t.openBrain('me').db.prepare('DELETE FROM import_drafts').run();
    await runScan({ ctx: ctx(), yes: true, open: async () => false });
    expect(lines.at(-1)).toBe('(Open the link above in your browser.)');
  });
});

describe('scan: opening the link and leaving the repo', () => {
  it('Windows opens the URL handler directly (no cmd.exe, so & and " in a URL mean nothing); only http(s) is opened', async () => {
    expect(browserCommand('https://a.example/#/x', 'win32')).toEqual(['rundll32.exe', ['url.dll,FileProtocolHandler', 'https://a.example/#/x']]);
    expect(browserCommand('https://a.example/', 'darwin')).toEqual(['open', ['https://a.example/']]);
    expect(browserCommand('https://a.example/', 'linux')).toEqual(['xdg-open', ['https://a.example/']]);
    for (const u of ['file:///etc/passwd', 'javascript:alert(1)', 'not a url', 'calc.exe']) expect(await openBrowser(u, 'linux')).toBe(false);
  });

  it('a symlinked folder in a repo can\'t lead the scan to files outside it', () => {
    const repo = join(home, 'code', 'shop');
    put('elsewhere/rules/leak.md', '- From outside the repo\n');
    symlinkSync(join(home, 'elsewhere'), join(repo, '.windsurf'));
    const r = scan({ home, cwd: repo });
    expect(JSON.stringify(r.files)).not.toContain('From outside the repo');
    expect(r.skipped.outside).toBe(1);
  });
});

describe('scan: memory folders get their project from the paths Claude Code knows', () => {
  it('an encoded folder that matches a known project is labelled with its name; others have none', () => {
    const shop = join(home, 'code', 'shop');
    put(`.claude/projects/${shop.replace(/[^A-Za-z0-9]/g, '-')}/memory/x.md`, '---\ndescription: Shop uses Stripe\ntype: project\n---\n');
    const mem = scan({ home, cwd: home }).files.filter((f) => f.kind === 'claude-memory');
    expect(mem.find((f) => f.items[0].text === 'Shop uses Stripe')!.project).toBe('shop');
    expect(mem.find((f) => f.items[0].text === 'The user prefers pnpm over npm')!.project).toBeNull();
  });
});
