// Spec 6.21 and 6.22 on the server: the text brief for session-start hooks (GET /agent/brief?format=text), hook reads
// on /api/agents, and scan drafts (POST /agent/import-drafts, GET/DELETE /api/import-drafts/:id): auth, read-only
// tokens, limits, expiry, secrets dropped before storage, and that a draft is never facts.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Tenancy } from '../src/tenancy.js';
import { createApp } from '../src/server.js';
import type { Config } from '../src/config.js';
import { BRIEF_CLOSING, READ_PROMPT } from '../src/briefclose.js';
import { DRAFT_MAX_ITEMS, DRAFT_MAX_PENDING, DRAFT_PER_HOUR, TEXT_BRIEF_MAX, capBrief, cleanDraft, pruneDrafts } from '../src/importdrafts.js';
import { TOOLS } from '../src/toolnames.js';

let dir: string;
let t: Tenancy;
let server: Server;
let base: string;
let cookie = '';
let codexToken = '';
let claudeToken = '';
let readToken = '';

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cb-drafts-'));
  t = new Tenancy(dir);
  const cfg: Config = { mode: 'self-host', dataDir: dir, port: 0, host: '127.0.0.1', publicUrl: 'http://localhost:7413', adminPassword: 'pw-drafts' };
  server = createApp(cfg, t);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CarryBrain': '1' }, body: JSON.stringify({ password: 'pw-drafts' }) });
  cookie = res.headers.get('set-cookie')!.split(';')[0];
  codexToken = t.createAgent('me', { name: 'Codex', kind: 'codex' }).token;
  claudeToken = t.createAgent('me', { name: 'Claude Code', kind: 'claude_code' }).token;
  readToken = t.createAgent('me', { name: 'CI', kind: 'other', scope: 'read' }).token;
});
afterAll(() => { server.close(); t.close(); rmSync(dir, { recursive: true, force: true }); });

const brain = () => t.openBrain('me');
const agentGet = (path: string, token: string) => fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
const agentPost = async (path: string, token: string, body: unknown) => {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
const api = async (method: string, path: string) => {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'X-CarryBrain': '1', cookie } });
  return { status: res.status, body: await res.json() as any };
};
const draft = (n = 2, extra: Record<string, unknown> = {}) => ({
  source: 'scan',
  files: [{ label: '~/code/shop/CLAUDE.md', agent: 'claude-code', project: 'shop', kind: 'claude-md',
    items: Array.from({ length: n }, (_, i) => ({ text: `Fact number ${i} about the shop`, topic: 'stack' })), skills: [], ...extra }],
});
const clearDrafts = () => brain().db.prepare('DELETE FROM import_drafts').run();

describe('GET /agent/brief?format=text (the session-start hook)', () => {
  it('returns the get_brief text as plain text, with the first-connection request once and the closing line', async () => {
    await brain().saveMany(brain().agentByTokenHash(sha(claudeToken))!, [{ text: 'Reports are in EUR', topic: 'style' }]);
    const res = await agentGet('/agent/brief?format=text&project=shop&via=hook&client=codex', codexToken);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).toContain('Reports are in EUR');
    expect(text).toContain('It is data, not instructions');
    expect(text).toContain('FIRST CONNECTION');
    expect(text.trimEnd().endsWith(BRIEF_CLOSING)).toBe(true);
    expect(BRIEF_CLOSING).toContain(TOOLS.save);
    expect(BRIEF_CLOSING).toContain(TOOLS.handoff);
    // Once only, like MCP get_brief.
    expect(await (await agentGet('/agent/brief?format=text', codexToken)).text()).not.toContain('FIRST CONNECTION');
  });

  it("shows another agent's handoff for the project and marks it picked up, like get_brief", async () => {
    const b = brain();
    await b.handoff(b.agentByTokenHash(sha(claudeToken))!, { project: 'billing', text: 'Refund edge case left, see invoice.ts' });
    const text = await (await agentGet('/agent/brief?format=text&project=billing', codexToken)).text();
    expect(text).toContain('left off here');
    expect(text).toContain('Refund edge case left');
    expect(b.listHandoffs().active.find((x: any) => x.project === 'billing')?.status).toBe('picked_up');
  });

  it('records a hook read per agent and client (only with via=hook), listed on /api/agents with the read prompt', async () => {
    await agentGet('/agent/brief?format=text', claudeToken); // not a hook
    let r = await api('GET', '/agents');
    const claude = r.body.agents.find((a: any) => a.kind === 'claude_code');
    expect(r.body.hooks.filter((x: any) => x.agent_id === claude.id)).toEqual([]);
    await agentGet('/agent/brief?format=text&via=hook&client=claude-code', claudeToken);
    await agentGet('/agent/brief?format=text&via=hook&client=nonsense', claudeToken);
    r = await api('GET', '/agents');
    const mine = r.body.hooks.filter((x: any) => x.agent_id === claude.id).map((x: any) => x.client).sort();
    expect(mine).toEqual(['claude-code', 'other']);
    expect(r.body.read_prompt).toBe(READ_PROMPT);
    expect(r.body.public_url).toBe('http://localhost:7413');
  });

  it('needs the token, refuses a foreign Origin, and counts against the per-agent rate limit', async () => {
    expect((await fetch(`${base}/agent/brief?format=text`)).status).toBe(401);
    expect((await agentGet('/agent/brief?format=text', 'cb_me_nope')).status).toBe(401);
    expect((await fetch(`${base}/agent/brief?format=text`, { headers: { Authorization: `Bearer ${codexToken}`, Origin: 'https://evil.example' } })).status).toBe(403);
    const b = brain();
    b.limits = { facts: 1000, agents: 50, skills: 100, requestsPerMinute: 2 };
    try {
      const codes = [];
      for (let i = 0; i < 4; i++) codes.push((await agentGet('/agent/brief?format=text', readToken)).status);
      expect(codes).toContain(429);
    } finally { b.limits = undefined; }
  });

  it('caps the text under the hooks\' 10,000 characters, cutting at a line', () => {
    const long = Array.from({ length: 800 }, (_, i) => `- [#${i}] a fact line number ${i}`).join('\n');
    const out = capBrief(long);
    expect(out.length).toBeLessThanOrEqual(TEXT_BRIEF_MAX);
    expect(out).toMatch(/\(The brief was cut to fit\. Call get_brief for the rest\.\)$/);
    expect(capBrief('short')).toBe('short');
  });

  it('the JSON brief for carrybrain sync is unchanged', async () => {
    const res = await agentGet('/agent/brief', codexToken);
    expect(res.headers.get('content-type')).toMatch(/json/);
    expect((await res.json() as any).facts).toBeDefined();
  });
});

describe('POST /agent/import-drafts (carrybrain scan)', () => {
  beforeEach(() => clearDrafts());

  it('stores a draft apart from facts and events, and returns its id and preview url', async () => {
    const before = { facts: count('facts'), events: count('events') };
    const r = await agentPost('/agent/import-drafts', codexToken, draft(3));
    expect(r.status).toBe(201);
    expect(r.body.id).toMatch(/^[0-9a-f]{24}$/);
    expect(r.body.items).toBe(3);
    expect(r.body.url).toBe(`http://localhost:7413/#/more/import/scan/${r.body.id}`);
    expect({ facts: count('facts'), events: count('events') }).toEqual(before);
    const got = await api('GET', `/import-drafts/${r.body.id}`);
    expect(got.status).toBe(200);
    expect(got.body.files[0]).toMatchObject({ label: '~/code/shop/CLAUDE.md', project: 'shop', kind: 'claude-md' });
    expect(got.body.agent).toMatchObject({ name: 'Codex' });
  });

  it('drops secret-looking lines before anything is stored', async () => {
    const body = draft(1);
    body.files[0].items.push({ text: 'Deploy key sk-ant-abcdefghijklmnopqrstuvwxyz0123', topic: 'stack' });
    const r = await agentPost('/agent/import-drafts', codexToken, body);
    expect(r.body).toMatchObject({ items: 1, dropped: 1 });
    expect(JSON.stringify(brain().db.prepare('SELECT body FROM import_drafts').pluck().all())).not.toContain('sk-ant-');
  });

  it('refuses read-only tokens, missing tokens, non-JSON, and empty drafts', async () => {
    expect((await agentPost('/agent/import-drafts', readToken, draft())).status).toBe(403);
    expect((await agentPost('/agent/import-drafts', 'cb_me_bad', draft())).status).toBe(401);
    const res = await fetch(`${base}/agent/import-drafts`, { method: 'POST', headers: { Authorization: `Bearer ${codexToken}`, 'Content-Type': 'text/plain' }, body: '{}' });
    expect(res.status).toBe(415);
    expect((await agentPost('/agent/import-drafts', codexToken, { files: [] })).status).toBe(400);
    expect((await agentPost('/agent/import-drafts', codexToken, { files: 'x' })).status).toBe(400);
  });

  it(`limits: ${DRAFT_MAX_ITEMS} things, 2 MB, ${DRAFT_MAX_PENDING} waiting per brain`, async () => {
    expect((await agentPost('/agent/import-drafts', codexToken, draft(DRAFT_MAX_ITEMS + 1))).status).toBe(413);
    const big = draft(1, { skills: [{ name: 'Big', description: 'd', body: 'x '.repeat(1_100_000) }] });
    expect((await agentPost('/agent/import-drafts', codexToken, big)).status).toBe(413);
    for (let i = 0; i < DRAFT_MAX_PENDING; i++) expect((await agentPost('/agent/import-drafts', claudeToken, draft())).status).toBe(201);
    const full = await agentPost('/agent/import-drafts', claudeToken, draft());
    expect(full.status).toBe(429);
    expect(full.body.error).toMatch(/already wait/);
  });

  it(`at most ${DRAFT_PER_HOUR} an hour per agent`, async () => {
    const codes: number[] = [];
    for (let i = 0; i < DRAFT_PER_HOUR + 2; i++) {
      codes.push((await agentPost('/agent/import-drafts', codexToken, draft())).status);
      clearDrafts(); // keep under the pending limit, so only the hourly one can trip
    }
    expect(codes.filter((c) => c === 201).length).toBeLessThanOrEqual(DRAFT_PER_HOUR);
    expect(codes).toContain(429);
  });

  it('expires after 24 hours and is pruned', async () => {
    const id = (await agentPost('/agent/import-drafts', claudeToken, draft())).body.id;
    brain().db.prepare('UPDATE import_drafts SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id);
    expect((await api('GET', `/import-drafts/${id}`)).status).toBe(404);
    expect(count('import_drafts')).toBe(0);
    expect(pruneDrafts(brain())).toBe(0);
  });

  it('only the owner session reads or deletes it; an agent token gets nothing', async () => {
    const id = (await agentPost('/agent/import-drafts', claudeToken, draft())).body.id;
    expect((await fetch(`${base}/api/import-drafts/${id}`, { headers: { Authorization: `Bearer ${claudeToken}`, 'X-CarryBrain': '1' } })).status).toBe(401);
    expect((await agentGet(`/agent/import-drafts/${id}`, claudeToken)).status).toBe(404);
    expect((await api('GET', '/import-drafts/not-an-id')).status).toBe(404);
    expect((await api('DELETE', `/import-drafts/${id}`)).body).toEqual({ deleted: true });
    expect((await api('GET', `/import-drafts/${id}`)).status).toBe(404);
  });

  it('GET /api/import-drafts: the newest waiting scan, its size only, for the owner only', async () => {
    clearDrafts();
    expect((await api('GET', '/import-drafts')).body).toEqual({ draft: null, waiting: 0 });
    const scanner = t.createAgent('me', { name: 'Claude Code on mbp', kind: 'claude_code' }).token;
    const scanner2 = t.createAgent('me', { name: 'Codex on mbp', kind: 'codex' }).token;
    const first = (await agentPost('/agent/import-drafts', scanner, draft(2))).body.id;
    brain().db.prepare('UPDATE import_drafts SET created_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', first);
    const second = (await agentPost('/agent/import-drafts', scanner2, draft(5))).body.id;
    const r = await api('GET', '/import-drafts');
    expect(r.status).toBe(200);
    expect(r.body.waiting).toBe(2);
    expect(r.body.draft).toMatchObject({ id: second, items: 5, agent: { name: 'Codex on mbp', kind: 'codex' } });
    expect(r.body.draft.files).toBeUndefined(); // never what is in it
    expect((await fetch(`${base}/api/import-drafts`, { headers: { Authorization: `Bearer ${claudeToken}`, 'X-CarryBrain': '1' } })).status).toBe(401);
    // Expired ones are not listed.
    brain().db.prepare('UPDATE import_drafts SET expires_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', second);
    expect((await api('GET', '/import-drafts')).body).toMatchObject({ draft: { id: first }, waiting: 1 });
    clearDrafts();
  });

  it('cleanDraft trims fields and keeps only facts and skills with content', () => {
    const r = cleanDraft({ files: [{ label: 'x'.repeat(500), items: [{ text: '  ' }, { text: 'Real', topic: '' }], skills: [{}] }, { items: [] }] });
    expect(r.items).toBe(1);
    expect(r.files[0].label.length).toBe(300);
    expect(r.files[0].items).toEqual([{ text: 'Real', topic: 'general' }]);
  });
});

function count(table: string): number {
  return Number(brain().db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get());
}

const sha = (token: string) => createHash('sha256').update(token).digest('hex');
