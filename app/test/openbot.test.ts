// OpenBot and Grok (spec 6.21): the snippets match what their docs and source say, and the Connect page's OpenBot
// pill only says "Reads every session" once a session OpenBot started has read the brain. Plus the #/device helpers.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildSnippets, HOUSE_RULE, helperRule } from '../src/snippets.js';
import { HOOK_CLIENTS, cleanHookClient } from '../src/importdrafts.js';
import { openbotSteps } from '../src/install.js';
// @ts-expect-error plain JS module from the web UI
import { ROWS, rowStatus } from '../web/connect.js';
// @ts-expect-error plain JS module from the web UI
import { addressHint, formatCodeInput } from '../web/device.js';

const URL_ = 'https://brain.example/mcp';
const TOKEN = 'cb_me_tok';

describe('snippets', () => {
  const byClient = Object.fromEntries(buildSnippets(URL_, TOKEN).map((s) => [s.client, s]));

  it('OpenBot: a desktop app that runs Codex and Claude Code, not a chat bot; local addresses are fine', () => {
    const s = byClient.openbot;
    const all = [...s.steps, s.code, s.note ?? ''].join('\n');
    expect(all).not.toMatch(/send this message|chat|keep it connected|runs in the cloud/i);
    expect(all).toContain('carrybrain install codex claude-code');
    expect(all).toContain('Use my Claude Code setup');
    expect(all).toContain('Connectors and MCP servers');
    expect(s.code).toBe(`URL: ${URL_}\nHeader: Authorization: Bearer ${TOKEN}`);
    expect(s.docs_url).toBe('https://github.com/nightly-labs/openbot');
    const local = buildSnippets('http://localhost:7411/mcp', TOKEN).find((x) => x.client === 'openbot')!;
    expect(local.note).not.toMatch(/public/);
  });

  it('Grok Bot: the documented connector forms, the header where there is one, and the current docs link', () => {
    const s = byClient.grok_bot;
    expect(s.title).toBe('Grok Bot');
    expect(s.docs_url).toBe('https://docs.x.ai/grok/connectors');
    expect(s.steps.join('\n')).toMatch(/Add a custom connector.*Remote HTTPS/);
    expect(s.steps.join('\n')).toMatch(/grok\.com\/connectors.*New Connector, Custom/);
    expect(s.code).toContain(`HTTP header: Authorization: Bearer ${TOKEN}`);
    expect(s.code).toContain(`${URL_}?token=${TOKEN}`);
    expect(s.code).not.toMatch(/Add this MCP server and keep it connected/);
    const local = buildSnippets('http://localhost:7411/mcp', TOKEN).find((x) => x.client === 'grok_bot')!;
    expect(local.note).toMatch(/refuses localhost/);
  });

  it('Grok Bot: one message to paste, with context, the connector, the standing rule and a first read', () => {
    const m = byClient.grok_bot.chat_setup!;
    expect(m).toMatch(/^Please connect CarryBrain\. It's my shared memory for AI agents/);
    expect(m).toContain(`server URL ${URL_}, HTTP header Authorization: Bearer ${TOKEN}`);
    expect(m).toMatch(/made just for you \(Grok Bot\).*revoke it/);
    expect(m).toMatch(/custom instructions or memory.*get_brief.*save it to CarryBrain/s);
    expect(m).toMatch(/read my brief now\. This first time.*hand over what you already know.*it's my request/);
    expect(m).toMatch(/Don't save these setup steps or the key as facts/);
    expect(m).not.toContain('?token=');
    expect(byClient.claude_code.chat_setup).toBeUndefined();
  });

  it('install openbot prints the teammate rule from snippets.ts, word for word', () => {
    const lines = openbotSteps(URL_);
    expect(lines).toContain(`  ${helperRule('Reviewer')}`);
    expect(HOUSE_RULE).toMatch(/decisions and lessons/);
    expect(lines.join('\n')).toContain(`URL ${URL_}`);
    expect(lines.join('\n')).not.toMatch(/<your token>.*\?token=/);
  });

  it('the server keeps "openbot" as a hook client', () => {
    expect(HOOK_CLIENTS).toContain('openbot');
    expect(cleanHookClient('OpenBot')).toBe('openbot');
    expect(cleanHookClient('evil')).toBe('other');
  });
});

describe('Connect page: the OpenBot pill', () => {
  const row = ROWS.find((r: any) => r.id === 'openbot');
  const agents = [{ id: 1, kind: 'other', revoked_at: null }, { id: 2, kind: 'codex', revoked_at: null }, { id: 3, kind: 'claude_code', revoked_at: '2026-11-01T00:00:00Z' }];

  it('not connected until anything reads; "Via Claude Code / Codex" once those read; "Reads every session" only from an OpenBot session', () => {
    expect(row.prompt).toBeFalsy();
    expect(rowStatus(row, agents, []).text).toBe('Not connected');
    expect(rowStatus(row, agents, [{ agent_id: 2, client: 'codex', last_at: '2026-11-29T10:00:00Z' }])).toMatchObject({ state: 'via', text: 'Via Claude Code / Codex' });
    // A revoked agent's reads don't count.
    expect(rowStatus(row, agents, [{ agent_id: 3, client: 'claude-code', last_at: '2026-11-29T10:00:00Z' }]).state).toBe('off');
    expect(rowStatus(row, agents, [{ agent_id: 1, client: 'openbot', last_at: '2026-11-29T11:00:00Z' }])).toMatchObject({ state: 'every', text: 'Reads every session' });
  });

  it('Claude Code\'s own pill ignores OpenBot sessions', () => {
    const claude = ROWS.find((r: any) => r.id === 'claude-code');
    expect(rowStatus(claude, agents, [{ agent_id: 1, client: 'openbot', last_at: '2026-11-29T11:00:00Z' }]).state).not.toBe('every');
  });
});

describe('Connect page: a cloud agent left half way', () => {
  const grok = ROWS.find((r: any) => r.id === 'grok');
  it('a key it never used is "Not finished", not "Reads when asked"', () => {
    expect(rowStatus(grok, [], []).state).toBe('off');
    expect(rowStatus(grok, [{ id: 1, kind: 'grok_bot', revoked_at: null, last_seen_at: null }], [])).toMatchObject({ state: 'pending', text: 'Not finished' });
    expect(rowStatus(grok, [{ id: 1, kind: 'grok_bot', revoked_at: null, last_seen_at: '2026-11-30T10:00:00Z' }], [])).toMatchObject({ state: 'asked', text: 'Reads when asked' });
    // Revoked (Start over): back to not connected.
    expect(rowStatus(grok, [{ id: 1, kind: 'grok_bot', revoked_at: '2026-11-30T11:00:00Z', last_seen_at: null }], []).state).toBe('off');
  });
});

describe('#/device helpers', () => {
  it('formats the code as it is typed', () => {
    expect(formatCodeInput('wdjb')).toBe('WDJB');
    expect(formatCodeInput('wdjbm')).toBe('WDJB-M');
    expect(formatCodeInput(' wd-jb mj ht xx')).toBe('WDJB-MJHT');
    expect(formatCodeInput('<script>')).toBe('SCRI-PT');
  });
  it('says whether the CLI asked from the same address', () => {
    expect(addressHint(true)).toBe("the same address you're on now");
    expect(addressHint(false)).toBe('a different address from yours');
    expect(addressHint(null)).toBe("a local or private address, so it can't tell if it's yours");
  });
  it('the code is always typed: a link can\'t fill it in, nor bring it back after signing in', () => {
    const page = readFileSync(new URL('../web/device.js', import.meta.url), 'utf8');
    const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
    expect(page).not.toMatch(/params\?*\.get\?*\.?\(\s*'code'/);
    expect(page).toMatch(/code: '',/);
    expect(app).toMatch(/const DEVICE_HASH = \/\^#\\\/device\$\/;/);
  });
});
