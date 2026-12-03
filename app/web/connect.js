// Connect (spec 6.21; round-8 picks B, then A):
//   #/connect              B: "Connect an agent", one `carrybrain install` command, a row per agent with a pill:
//                          Reads every session (a session-start hook read the brief), Reads when asked, Not connected.
//   #/connect/<agent>      A: one agent: `carrybrain install <agent>`, two checks, "Waiting for the first session…"
//                          until the server sees a hook read (or the agent reads or saves some other way), then its
//                          real status: each connected key with its last read and saves, Read only, and Revoke.
//   #/connect/new[/<kind>] Other ways to connect: the manual flow (address, snippet, house rule, file sync).

import { api } from './api.js';
import { CLIENTS, ago, copyText, h, icon, loading, mark, plural, toast } from './ui.js';

/** The rows of page B. hook: `carrybrain install <id>` adds a session-start hook. prompt: reads only when asked. */
export const ROWS = [
  { id: 'claude-code', kind: 'claude_code', name: 'Claude Code', hook: true },
  { id: 'codex', kind: 'codex', name: 'Codex', hook: true, note: 'Codex asks you to trust a new hook once: start Codex and run /hooks.' },
  { id: 'cursor', kind: 'cursor', name: 'Cursor', hook: true, note: 'Using cursor-agent in a terminal? Also run carrybrain install cursor --project in each repo.' },
  { id: 'grok', kind: 'grok_bot', name: 'Grok Bot', prompt: true },
  // OpenBot runs Codex and Claude Code on this computer as teammates, with their own setup (src/install.ts
  // openbotSteps). Its hook reads are told apart by OPENBOT_AGENT_PROCESS, so "Reads every session" is only shown
  // once a session OpenBot started has read the brain.
  {
    id: 'openbot', kind: 'openbot', name: 'OpenBot', hook: true, via: ['claude-code', 'codex'], rule: true,
    lede: 'OpenBot runs Codex and Claude Code on this computer as teammates. They use their own setup, so this connects those two and gives you a line for each teammate.',
    checks: ['Connects Codex and Claude Code, which OpenBot runs', "Gives you a line for each teammate's instructions"],
    note: 'Claude Code teammates read your setup only with "Use my Claude Code setup" on in OpenBot. To let them save, also add CarryBrain under Connectors and MCP servers in OpenBot (Other ways to connect).',
    waiting: 'Waiting for a session OpenBot starts…',
  },
];
/** Shown once something of theirs is connected or has read through a hook. */
export const MORE_ROWS = [
  { id: 'gemini', kind: 'gemini', name: 'Gemini CLI', hook: true },
  { id: 'vscode', kind: 'vscode', name: 'VS Code Copilot', hook: true, note: 'Add the CarryBrain MCP server in VS Code too (Other ways to connect).' },
];
/** Agents that run in the cloud: they read when asked, and can only reach a public address. */
const PROMPT_KINDS = ['grok_bot', 'claude_ai', 'chatgpt', 'perplexity'];

/** An address only this computer or its network can reach (a cloud agent can't): localhost, a LAN IP, *.local. */
export function isPrivateAddress(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '[::1]' || host === '::1' || host === '0.0.0.0') return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/** "Grok Bot needs a public address": shown before anything to copy, so no key is made that can't be used. */
const publicWarning = (title, mcpUrl) => h('div', { class: 'warn', role: 'note' },
  h('p', { class: 'warn-title' }, `${title} needs a public address`),
  h('p', {}, `${title} runs in the cloud, so it can't reach ${mcpUrl}. Use the hosted version, or run scripts/tunnel.sh, which gives CarryBrain a public https address.`));

const live = (agents) => agents.filter((a) => !a.revoked_at);

/**
 * A row's pill. green: a live agent's session-start hook read the brief for this client. amber: connected without a
 * hook, or an agent that reads only when asked. Else not connected.
 */
export function rowStatus(row, agents, hooks = []) {
  const ids = new Set(live(agents).map((a) => a.id));
  const reads = hooks.filter((x) => x.client === row.id && ids.has(x.agent_id));
  if (row.hook && reads.length) {
    const last = reads.map((x) => x.last_at).sort().pop();
    return { state: 'every', text: 'Reads every session', last };
  }
  const mine = live(agents).filter((a) => a.kind === row.kind);
  // OpenBot: no session it started has read the brain yet, but the tools its teammates run do.
  if (row.via && hooks.some((x) => row.via.includes(x.client) && ids.has(x.agent_id))) return { state: 'via', text: 'Via Claude Code / Codex' };
  if (mine.some((a) => a.last_seen_at)) return { state: 'asked', text: 'Reads when asked' };
  // A key made for a cloud agent that never used it: the manual flow was left half way.
  if (row.prompt && mine.length) return { state: 'pending', text: 'Not finished' };
  return { state: 'off', text: 'Not connected' };
}

const pill = (s) => h('span', { class: `pill pill-${s.state}` }, ['off', 'via', 'pending'].includes(s.state) ? null : h('span', { class: 'pill-dot', 'aria-hidden': 'true' }), s.text);

/** A Copy button that says "Copied" for a moment. */
export function copyButton(text, label = 'Copy', cls = 'btn btn-copy') {
  return h('button', {
    type: 'button', class: cls,
    onclick: async (e) => {
      e.stopPropagation();
      e.preventDefault();
      const btn = e.currentTarget;
      let ok = false;
      try { ok = await copyText(typeof text === 'function' ? text() : text); } catch { ok = false; }
      if (ok) { btn.replaceChildren('Copied', icon('check', 14)); setTimeout(() => { if (btn.isConnected) btn.replaceChildren(label, icon('copy', 14)); }, 1600); }
      else toast('Copy did not work here. Select the text and copy it by hand.', { error: true });
    },
  }, label, icon('copy', 14));
}

/** A short command, word by word: a line may break between words, never inside one ("@carrybrain/cli", "--url"). */
const words = (text) => (text.length > 200 || text.includes('\n') ? text
  : text.split(/( +)/).map((p) => (p.trim() ? h('span', { class: 'cmd-word' }, p) : p)));

const command = (text, label, main = false) => h('div', { class: `cmd${main ? ' cmd-main' : ''}` },
  h('code', { class: 'cmd-text', 'aria-label': label ?? 'Command' }, words(text)),
  copyButton(text, 'Copy', main ? 'btn btn-copy btn-copy-main' : 'btn btn-copy'));

/** The one command for a new user: npx installs the CLI, signs in, connects every agent, offers the scan. */
export const setupCommand = (base) => (!base || base === 'https://app.carrybrain.com' ? 'npx @carrybrain/cli' : `npx @carrybrain/cli setup --url ${base}`);

/** The setup command with its Copy button, for pages outside Connect (the empty brain). */
export const setupBox = (base = location.origin) => command(setupCommand(base), 'Setup command', true);

export async function renderConnect(main, { rest }) {
  if (rest[0] === 'new') return renderFlow(main, rest[1]);
  const row = [...ROWS, ...MORE_ROWS].find((r) => r.id === rest[0]);
  if (row) return renderAgent(main, row);
  return renderList(main);
}

// ---------------------------------------------------------------- B: every agent

async function renderList(main) {
  main.replaceChildren(h('div', { class: 'page connect-page' }, loading('Loading your agents…')));
  let data = await api.agents();
  const list = h('ul', { class: 'conn-list', 'aria-label': 'Agents' });
  const firstRun = h('div', { class: 'first-run-slot' });

  function paint() {
    const agents = data.agents;
    firstRun.replaceChildren(...live(agents).filter(showFirstRun).map(firstRunCard));
    const extra = MORE_ROWS.filter((r) => rowStatus(r, agents, data.hooks).state !== 'off');
    const known = new Set([...ROWS, ...MORE_ROWS].map((r) => r.kind));
    // Agents of other kinds (Other, claude.ai, ChatGPT…): one row each, by name.
    // A carrybrain login key (can_mint) is a computer, not an agent you talk to: it is listed under More, not here.
    const others = live(agents).filter((a) => !known.has(a.kind) && !a.can_mint).map((a) => ({
      id: null, kind: a.kind, name: a.name, prompt: true, agent: a,
    }));
    list.replaceChildren(...[...ROWS, ...extra, ...others].map((r) => h('li', {}, rowEl(r, agents, data))));
  }

  function rowEl(r, agents, d) {
    const s = r.agent ? (r.agent.last_seen_at ? { state: 'asked', text: 'Reads when asked' } : { state: 'pending', text: 'Not finished' }) : rowStatus(r, agents, d.hooks);
    const mine = r.agent ? [r.agent] : live(agents).filter((a) => a.kind === r.kind);
    const newest = mine.slice().sort((a, b) => String(b.last_read_at ?? b.last_seen_at ?? '').localeCompare(String(a.last_read_at ?? a.last_seen_at ?? '')))[0];
    const act = newest ? activityLine(newest) : null;
    const sub = [
      mine.length > 1 ? `${mine.length} connected` : null,
      newest?.scope === 'read' ? 'Read only' : null,
      act && act.text !== 'Not connected yet' ? act.text : null,
    ].filter(Boolean).join(' · ');
    const body = [
      mark(r.kind === 'vscode' ? 'other' : r.kind, r.name, 'md'),
      h('span', { class: 'conn-text' }, h('span', { class: 'conn-name' }, r.name), sub ? h('span', { class: 'conn-sub' }, sub) : null),
      h('span', { class: 'conn-right' }, pill(s),
        (r.prompt || PROMPT_KINDS.includes(r.kind)) && s.state === 'asked' ? copyButton(() => d.read_prompt, 'Copy prompt', 'btn btn-copy conn-copy') : null),
    ];
    const href = r.id ? `#/connect/${r.id}` : '#/more';
    return h('a', { class: `conn-row is-${s.state}`, href, 'aria-label': `${r.name}: ${s.text}` }, ...body);
  }
  paint();

  const other = cliHelp(data, null);
  const step = (ico, n, text) => h('li', {}, icon(ico, 22), h('span', { class: 'connect-num', 'aria-hidden': 'true' }, String(n)), h('span', {}, text));
  main.replaceChildren(h('div', { class: 'page connect-page' },
    h('h1', { class: 'connect-title' }, 'Connect your agents'),
    h('p', { class: 'connect-lede' }, 'One command. It signs you in, connects every agent it finds, and brings in what they already know.'),
    h('div', { class: 'connect-cmd' }, command(setupCommand(data.public_url || location.origin), 'Setup command', true)),
    h('ol', { class: 'connect-steps', 'aria-label': 'What it does' },
      step('browser', 1, 'Approve the code in your browser'),
      step('code', 2, 'Connect Claude Code, Codex, Cursor'),
      step('database', 3, 'Bring in what they know')),
    firstRun,
    list,
    other));

  // Pills stay honest while the page is open (a visible tab only).
  const timer = setInterval(async () => {
    if (document.hidden) return;
    try { data = await api.agents(); paint(); } catch { /* keep the last view */ }
  }, 15_000);
  return () => clearInterval(timer);
}

// ---------------------------------------------------------------- first run (round 18, pick A with B's moment)

/** Ask a new agent this to see a first save land. */
export const FIRST_SAVE_ASK = 'Remember that I like short, direct answers.';

/** A new agent (connected in the last 3 days, not a computer's login key) until a day after its first save. */
export function showFirstRun(a, now = Date.now()) {
  if (!a.first_run || a.revoked_at || a.can_mint) return false;
  const at = a.first_run.first_save_at;
  return !at || now - Date.parse(at) < 86_400_000;
}

/**
 * The checklist: Connected · Read your brain · Saved its first things. Each step ticks off from the agent list
 * (refreshed every 15 s); the last one shows what it saved, or what to ask it.
 */
export function firstRunSteps(a) {
  const saves = a.first_run?.saves ?? [];
  const n = a.learned_count || saves.length;
  return [
    { done: true, text: 'Connected', when: a.created_at },
    { done: !!(a.first_brief_at || a.last_read_at), text: a.first_brief_at || a.last_read_at ? 'Read your brain' : 'Waiting for it to read your brain…', when: a.first_brief_at ?? a.last_read_at },
    { done: saves.length > 0, text: saves.length ? `Saved its first ${n === 1 ? 'thing' : `${Math.min(n, 99)} things`}` : 'Waiting for its first save…', when: a.first_run?.first_save_at },
  ];
}

function firstRunCard(a) {
  const steps = firstRunSteps(a);
  const saves = a.first_run?.saves ?? [];
  // Done: one quiet line ("Claude Code saved its first 6 things: … · See your brain"), so several new agents stay short.
  if (steps.every((x) => x.done)) {
    return h('section', { class: 'first-run is-done', 'aria-label': `${a.name}: working` },
      h('span', { class: 'first-run-tick', 'aria-hidden': 'true' }, icon('check', 14)),
      mark(a.kind, a.name, 'xs'),
      h('p', { class: 'first-run-line' }, h('strong', {}, a.name), ` ${steps[2].text.replace(/^Saved/, 'saved')}: `,
        h('span', { class: 'muted' }, saves.map((f) => f.text).join(' · '))),
      h('a', { class: 'first-run-link', href: '#/brain' }, 'See your brain'));
  }
  return h('section', { class: 'first-run', 'aria-label': `${a.name}: getting started` },
    h('div', { class: 'first-run-head' }, mark(a.kind, a.name, 'md'),
      h('div', {}, h('p', { class: 'first-run-name' }, a.name), h('p', { class: 'muted first-run-sub' }, 'Just connected'))),
    h('ol', { class: 'first-run-steps' }, steps.map((x) => h('li', { class: x.done ? 'is-done' : 'is-waiting' },
      x.done ? h('span', { class: 'first-run-tick', 'aria-hidden': 'true' }, icon('check', 14)) : h('span', { class: 'spinner', 'aria-hidden': 'true' }),
      h('span', {}, x.text, x.done && x.when ? h('span', { class: 'muted' }, ` · ${ago(x.when)}`) : null)))),
    saves.length
      ? h('ul', { class: 'first-run-saves', 'aria-label': `What ${a.name} saved` }, saves.map((f) => h('li', {}, mark(a.kind, a.name, 'xs'),
        h('span', { class: 'first-run-text' }, f.text), f.status === 'held' ? h('span', { class: 'chip chip-sm chip-wait' }, 'Needs a look') : null)))
      : h('div', { class: 'first-run-ask' },
        h('span', {}, 'Ask it: ', h('q', {}, FIRST_SAVE_ASK), ' It should show up here.'),
        copyButton(FIRST_SAVE_ASK, 'Copy', 'btn btn-copy')));
}

/**
 * "Other ways to connect" and the one-time CLI setup (spec 6.19, 6.21): npm install -g @carrybrain/cli, carrybrain login
 * (a code to approve in the browser, #/device), then carrybrain install. Fallbacks: a key made here for a computer
 * without a browser, and the manual flow. row: one agent (A), or null (B).
 */
function cliHelp(data, row) {
  const base = data.public_url || location.origin;
  const loginCmd = base === 'https://app.carrybrain.com' ? 'carrybrain login' : `carrybrain login --url ${base}`;
  const keyBox = h('div', { class: 'key-box' });
  const make = h('button', {
    type: 'button', class: 'btn btn-outline btn-sm',
    onclick: async () => {
      make.disabled = true;
      try {
        const name = row ? row.name : 'This computer';
        const same = live((await api.agents()).agents).filter((a) => a.name === name || a.name.startsWith(`${name} `)).length;
        const kind = row ? (CLIENTS.some((c) => c.kind === row.kind) ? row.kind : 'other') : 'other';
        const r = await api.addAgent(same ? `${name} ${same + 1}` : name, kind);
        const cmd = row && !row.via ? `carrybrain install ${row.id} --url ${base} --token ${r.token}` : `carrybrain login --url ${base} --token ${r.token}`;
        keyBox.replaceChildren(command(cmd, 'Sign-in command'),
          h('p', { class: 'fineprint once' }, icon('pin', 14), "You'll only see this once. It holds this agent's own key, so keep it private."));
        make.hidden = true;
      } catch (e) { toast(e.message, { error: true }); make.disabled = false; }
    },
  }, row && !row.via ? `Create a key for ${row.name}` : 'Create a sign-in key');
  return h('details', { class: 'other-ways' },
    h('summary', {}, 'Other ways to connect'),
    h('div', { class: 'other-body' },
      h('h2', { class: 'other-h' }, '1. Get the CLI'),
      h('p', { class: 'muted' }, 'Install it once with npm (Node 22 or newer). It gives you the carrybrain command. Or run npx @carrybrain/cli, which does all three steps.'),
      command('npm install -g @carrybrain/cli', 'Install the CLI'),
      h('p', { class: 'fineprint' }, 'Or build it from the repo: packages/cli in ',
        h('a', { href: 'https://github.com/carrybrain/carrybrain', target: '_blank', rel: 'noopener' }, 'github.com/carrybrain/carrybrain'), '.'),
      h('h2', { class: 'other-h' }, '2. Sign in once'),
      h('p', { class: 'muted' }, 'It shows a code and opens this site. Approve the computer there; no key to copy.'),
      command(loginCmd, 'Sign-in command'),
      h('h2', { class: 'other-h' }, '3. Connect your agents'),
      h('p', { class: 'muted' }, 'Finds your agents and gives each one its own key.'),
      command(row && row.id ? `carrybrain install ${row.id}` : 'carrybrain install', 'Install command'),
      row?.rule && (data.helper_rule || data.house_rule) ? h('div', {},
        h('h2', { class: 'other-h' }, `For each ${row.name} teammate`),
        h('p', { class: 'muted' }, "Paste this into each teammate's instructions, with its own name:"),
        command(data.helper_rule || data.house_rule, 'Teammate rule')) : null,
      h('h2', { class: 'other-h' }, 'No browser on that computer?'),
      h('p', { class: 'muted' }, row && !row.via
        ? `Make a key for ${row.name} here and run what you get:`
        : 'Make a key here and sign in with it. carrybrain install then uses it for every agent.'),
      make, keyBox,
      h('h2', { class: 'other-h' }, 'Without the CLI'),
      h('p', { class: 'muted' }, row?.via
        ? 'Add CarryBrain in OpenBot under Connectors and MCP servers: a custom MCP server with the address and a key. Its teammates then read your brain when they decide to.'
        : 'Add the address and key to the agent by hand, plus a house rule. It then reads your brain when it decides to.'),
      h('a', { class: 'btn btn-quiet btn-sm other-manual', href: `#/connect/new${row ? `/${row.kind}` : ''}` }, 'Connect by hand', icon('arrow', 16))));
}

// ---------------------------------------------------------------- A: one agent

/**
 * A cloud agent whose key was made but never used (the manual flow left half way). Its key was shown only once, so
 * finishing means a fresh key: Start over revokes the unused ones and opens the flow again.
 */
function startOver(row, data, then) {
  const unused = live(data.agents).filter((a) => a.kind === row.kind && !a.last_seen_at);
  const btn = h('button', {
    type: 'button', class: 'btn btn-main',
    onclick: async () => {
      btn.disabled = true;
      try { for (const a of unused) await api.revokeAgent(a.id); then(); } catch (e) { toast(e.message, { error: true }); btn.disabled = false; }
    },
  }, 'Start over');
  return h('div', {},
    h('p', { class: 'conn-step' }, `You made a key for ${row.name}, but it hasn't used it yet.`),
    h('p', { class: 'muted' }, 'Start over to get a new key and the steps again. The unused key is removed.'),
    btn);
}

async function renderAgent(main, row) {
  main.replaceChildren(h('div', { class: 'page page-narrow' }, loading()));
  let data = await api.agents();
  const opened = new Date().toISOString();
  const start = rowStatus(row, data.agents, data.hooks);
  const card = h('section', { class: 'flow conn-one', 'aria-labelledby': 'conn-one-title' });
  main.replaceChildren(h('div', { class: 'page page-narrow' },
    h('a', { class: 'import-back', href: '#/connect' }, icon('back', 16), 'All agents'), card));
  let timer = null;

  const reload = async () => { try { data = await api.agents(); paint(); } catch (e) { toast(e.message, { error: true }); } };

  function paint() {
    const s = rowStatus(row, data.agents, data.hooks);
    // This agent's keys (a carrybrain login key is the computer, listed under More). Seen: it read or saved already.
    const mine = live(data.agents).filter((a) => a.kind === row.kind && !a.can_mint);
    const seen = mine.some((a) => a.last_seen_at);
    const head = h('div', { class: 'conn-one-head' }, mark(row.kind === 'vscode' ? 'other' : row.kind, row.name, 'md'),
      h('h1', { class: 'flow-title', id: 'conn-one-title' }, seen || s.state === 'every' ? row.name : `Connect ${row.name}`));
    // Its real status, with Read only and Revoke (the same rows as More → Agents).
    const keys = mine.length ? h('ul', { class: 'more-list conn-keys', 'aria-label': `Your ${row.name} connections` },
      mine.map((a) => h('li', { class: 'more-row agent-row' }, agentRow(a, reload)))) : null;
    if (row.prompt) {
      card.replaceChildren(...[head,
        h('p', { class: 'conn-one-lede' }, `${row.name} runs in the cloud, so it can't load your brain by itself when a chat starts. It reads your brain when you ask.`),
        h('div', { class: 'conn-state' }, pill(s)),
        s.state === 'pending' ? null : keys,
        s.state === 'pending' ? startOver(row, data, () => { location.hash = `#/connect/new/${row.kind}`; })
        : s.state === 'off'
          ? h('a', { class: 'btn btn-main', href: `#/connect/new/${row.kind}` }, `Connect ${row.name}`)
          : h('div', {}, h('p', { class: 'conn-step' }, 'Start a chat with this, so it reads your brain first'), command(data.read_prompt, 'Prompt'),
            data.helper_rule ? h('div', { class: 'conn-helpers' },
              h('p', { class: 'conn-step' }, `Using several ${row.name} agents?`),
              h('p', { class: 'muted' }, `Send this to your main ${row.name} chat. It gives its other agents the connector and a rule, so each one reads your brain, saves what it learns, and shows by name in History.`),
              command(helperMessage(data.helper_rule), 'Message')) : null,
            h('p', { class: 'fineprint conn-note' }, h('a', { href: `#/connect/new/${row.kind}` }, `Connect another ${row.name}`)))].filter(Boolean));
      return;
    }
    // Waiting until a hook read shows up after this page opened (or one already did, before it).
    const connected = s.state === 'every';
    const fresh = connected && (start.state === 'every' || String(s.last) >= opened);
    const checks = row.checks ?? [`Adds CarryBrain to ${row.name}`, 'Loads your brain at the start of every session'];
    card.replaceChildren(...[head,
      row.lede ? h('p', { class: 'conn-one-lede' }, row.lede) : null,
      keys,
      h('p', { class: 'conn-step' }, 'Run this once in your terminal'),
      command(`carrybrain install ${row.id}`, 'Install command'),
      h('p', { class: 'fineprint conn-note' }, 'No carrybrain command yet? Run ', h('code', {}, setupCommand(data.public_url || location.origin)), ' instead: it installs it and connects every agent it finds.'),
      h('ul', { class: 'conn-checks' }, checks.map((c) => h('li', {}, icon('check', 18), c))),
      row.note ? h('p', { class: 'fineprint conn-note' }, row.note) : null,
      row.rule && (data.helper_rule || data.house_rule) ? h('div', {},
        h('p', { class: 'conn-step' }, "Paste this into each teammate's instructions, with its own name"),
        h('p', { class: 'fineprint conn-note' }, 'Each teammate then reads your brain, saves what it learns, and shows by name on your Brain page.'),
        command(data.helper_rule || data.house_rule, 'Teammate rule')) : null,
      h('p', { class: 'conn-step' }, `Start a new ${row.name} session`),
      connected && fresh
        ? h('p', { class: 'conn-done', role: 'status' }, h('span', { class: 'conn-done-mark' }, icon('check', 16)), `Connected · read your brain at session start${s.last ? ` (${ago(s.last)})` : ''}`)
        // Connected some other way (it read or saved through MCP): no "waiting", just what the command adds.
        : seen ? h('p', { class: 'conn-done', role: 'status' }, h('span', { class: 'conn-done-mark' }, icon('check', 16)),
          `Connected · reads when asked. Run the command above so it also reads your brain at the start of every session.`)
          : h('p', { class: 'waiting', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), row.waiting ?? 'Waiting for the first session…'),
      cliHelp(data, row)].filter(Boolean));
  }
  paint();

  const poll = () => {
    timer = setTimeout(async () => {
      if (!document.hidden) {
        try {
          const next = await api.agents();
          const sig = (d) => JSON.stringify([d.hooks, d.agents.map((a) => [a.id, a.last_seen_at, a.revoked_at, a.scope])]);
          const changed = sig(next) !== sig(data);
          data = next;
          // Repaint only on a change, so an open "Other ways" section and a shown key stay as they are.
          if (changed) {
            const open = card.querySelector('details.other-ways')?.open;
            const key = card.querySelector('.key-box')?.cloneNode(true);
            paint();
            if (open) card.querySelector('details.other-ways').open = true;
            if (key?.childNodes.length) card.querySelector('.key-box').replaceWith(key);
          }
        } catch { /* next tick */ }
      }
      poll();
    }, 3000);
  };
  if (!row.prompt) poll();
  return () => clearTimeout(timer);
}

export function agentStatus(a) {
  if (a.revoked_at) return { cls: 'dot-off', text: `Revoked ${ago(a.revoked_at)}` };
  if (!a.last_seen_at) return { cls: 'dot-hollow', text: 'Not connected yet' };
  if (a.active) return { cls: 'dot-orange', text: `Active ${ago(a.last_seen_at)}` };
  return { cls: 'dot-grey', text: `Last active ${ago(a.last_seen_at)}` };
}

/**
 * One agent's row (More → Agents, and its own Connect page): its status and activity, Read + write / Read only, and
 * Revoke behind a confirm. reload: repaints the list after a change.
 */
export function agentRow(a, reload) {
  const s = agentStatus(a);
  const act = a.revoked_at || !a.last_seen_at ? null : activityLine(a);
  const info = h('div', { class: 'more-row-text' },
    h('p', { class: 'more-row-title' }, a.name),
    h('p', { class: 'agent-status' }, h('span', { class: `dot ${s.cls}`, 'aria-hidden': 'true' }), s.text),
    act?.text ? h('p', { class: 'agent-activity' }, act.text) : null,
    a.revoked_at ? null : helpersLine(a));
  if (a.revoked_at) return [mark(a.kind, a.name, 'sm'), info, h('span', { class: 'status status-forgotten' }, 'revoked')];

  const setScope = async (scope) => {
    if (scope === a.scope) return;
    const before = a.scope;
    try {
      await api.updateAgent(a.id, { scope });
      toast(scope === 'read' ? `${a.name} can only read now.` : `${a.name} can read and write now.`, {
        undo: () => api.updateAgent(a.id, { scope: before }), onUndone: reload,
      });
      reload();
    } catch (e) { toast(e.message, { error: true }); }
  };
  const group = `scope-${a.id}`;
  const radio = (value, label) => h('label', { class: `seg-opt${a.scope === value ? ' is-on' : ''}` },
    h('input', { type: 'radio', name: group, value, checked: a.scope === value, onchange: () => setScope(value) }), label);
  const scope = h('fieldset', { class: 'seg' }, h('legend', { class: 'sr-only' }, `Access for ${a.name}`), radio('write', 'Read + write'), radio('read', 'Read only'));

  const actions = h('div', { class: 'agent-actions' }, scope);
  const revoke = h('button', {
    type: 'button', class: 'btn btn-quiet btn-sm btn-danger',
    onclick: () => {
      const confirmBox = h('div', { class: 'confirm', role: 'alertdialog', 'aria-label': `Revoke ${a.name}?` },
        h('p', {}, `Revoke ${a.name}? It loses access right away, and this can't be undone. What it saved stays in your brain.`),
        h('div', { class: 'confirm-actions' },
          h('button', {
            type: 'button', class: 'btn btn-outline btn-sm btn-danger',
            onclick: async () => {
              try { await api.revokeAgent(a.id); toast(`${a.name} is revoked.`); reload(); } catch (e) { toast(e.message, { error: true }); }
            },
          }, `Revoke ${a.name}`),
          h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: () => { confirmBox.remove(); revoke.hidden = false; revoke.focus(); } }, 'Cancel')));
      revoke.hidden = true;
      actions.after(confirmBox);
      confirmBox.querySelector('button').focus();
    },
  }, 'Revoke');
  actions.append(revoke);
  return [mark(a.kind, a.name, 'sm'), info, actions];
}

/**
 * Spec 7.9: the agents that named themselves on this key in the last 7 days ("Researcher · 4 saves, 2h ago"), so a
 * helper that only reads stands out. Nothing when none did.
 */
export function helpersLine(a) {
  const list = a.helpers ?? [];
  if (!list.length) return null;
  return h('ul', { class: 'agent-helpers', 'aria-label': `${a.name}'s agents, last 7 days` }, list.map((x) => h('li', {},
    h('span', { class: 'agent-helper-name' }, x.name),
    h('span', { class: x.saves_7d ? 'muted' : 'agent-helper-quiet' }, ` · ${helperText(x)}`))));
}

/** "4 saves, last 2h ago" or "reads, never saved". */
export function helperText(x) {
  if (!x.saves_7d) return `reads only · seen ${ago(x.last_at)}`;
  return `${plural(x.saves_7d, 'save')} · last ${ago(x.last_save_at ?? x.last_at)}`;
}

/** Spec 7.9: what to send an agent already connected, so its other agents (helpers) use CarryBrain too. */
export function helperMessage(rule) {
  return 'Set up CarryBrain for your other agents too (sub-agents, scheduled agents, teammates): give each one the CarryBrain ' +
    `connector you already use, and add this to its own instructions, with its own name: "${rule}" Then tell me which of your agents now use CarryBrain.`;
}

/** One activity line per card (spec 6.20), by priority: handoff left > handoff picked up > not reading > today's counts. */
export function activityLine(a) {
  if (!a.activity) return { text: `added ${plural(a.learned_count, 'thing')}` }; // a server from before phase 3a
  const parts = [];
  if (a.reads_today) parts.push(`read ${plural(a.reads_today, 'time')} today`);
  if (a.learned_today) parts.push(`saved ${plural(a.learned_today, 'thing')} today`);
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  const k = a.activity?.kind;
  if (k === 'handoff_left') return { text: [`Left a handoff ${ago(a.handoff_left_at)}`, ...parts].join(' · ') };
  if (k === 'handoff_picked_up') return { text: ['Picked up the handoff', ...parts].join(' · ') };
  if (k === 'not_reading') return { text: `Hasn't read the brain in ${plural(a.activity.days, 'day')}`, warn: true };
  if (k === 'counts') return { text: cap(parts.join(' · ')) };
  if (a.last_read_at) return { text: `Last read the brain ${ago(a.last_read_at)}` };
  return { text: a.last_seen_at ? "Hasn't read the brain yet" : 'Not connected yet' };
}

// ---------------------------------------------------------------- the flow

const CODE_LABEL = { bash: 'Terminal', toml: 'TOML', json: 'JSON', text: 'Message' };

const FRESH = {
  client: null, otherName: '', created: null, localWarn: null, baseline: null, connected: false, learned: 0, skills: 0, busy: false, connectedAt: 0, tried: false, tryInfo: null, slow: false,
  // Routines the other agents run (spec 6.15, round-3 pick B): offered once, after the agent connects.
  routines: null, moveSel: new Set(), moveDone: null,
};
const flow = { ...FRESH };
const resetFlow = () => Object.assign(flow, FRESH, { moveSel: new Set() });
const TRY_PATIENCE_MS = 2 * 60_000;
/** The connect flow polls every 2 s for this long, then every 15 s, until the agent shows up. */
const FAST_POLL_FOR_MS = 3 * 60_000;

function renderFlow(main, preKind) {
  let timer = null;
  let stopped = false;
  const card = h('section', { class: 'flow', 'aria-labelledby': 'flow-title' });
  main.replaceChildren(h('div', { class: 'page page-narrow' }, card));

  const name = () => flow.created?.agent.name ?? flow.client?.name ?? 'your agent';

  function paint() {
    // warned: a cloud agent picked on a private address. It is told first, and no key is made until it goes on.
    const warned = !flow.created && !!flow.localWarn;
    const picked = !!flow.created || warned;
    const title = h('h1', { class: 'flow-title', id: 'flow-title' }, picked ? `Connect ${name()}` : 'Connect an agent');
    card.replaceChildren(title,
      h('ol', { class: 'steps' },
        step(1, picked ? 'done' : 'current', 'Pick an agent', picked ? h('p', { class: 'step-sub' }, name()) : pickStep()),
        step(2, !picked ? 'todo' : flow.connected ? 'done' : 'current', picked ? `Add CarryBrain to ${name()}` : 'Copy one address', warned ? localStep() : picked ? snippetStep() : null),
        step(3, flow.connected ? 'done' : flow.created ? 'current' : 'todo', `${picked ? name() : 'The agent'} hands over what it knows`, flow.created ? waitStep() : null),
        flow.connected ? step(4, flow.tried ? 'done' : 'current', flow.tried ? `${name()} read your brain` : 'Try it', tryStep()) : null),
      h('div', { class: 'flow-foot' },
        flow.connected
          ? h('a', { class: 'btn btn-main', href: '#/connect' }, 'Done')
          : flow.created
            ? h('a', { class: 'btn btn-outline', href: '#/connect' }, 'Finish later')
            : h('a', { class: 'btn btn-quiet', href: '#/connect' }, 'Cancel')));
  }

  /** The warning, before any key: a cloud agent can't reach this address. Going on anyway makes the key. */
  function localStep() {
    const c = flow.localWarn.client;
    return h('div', { class: 'snippet local-warn' },
      publicWarning(c.name, flow.localWarn.mcpUrl),
      h('p', { class: 'muted' }, `Once CarryBrain has a public address, open this page there. Or go on if ${c.name} can reach it some other way.`),
      h('div', { class: 'inline-form' },
        h('button', { type: 'button', class: 'btn btn-outline', disabled: flow.busy, onclick: () => create(c, true) }, 'Continue anyway'),
        h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => { flow.localWarn = null; flow.client = null; paint(); } }, 'Pick another agent')));
  }

  function step(n, stateName, label, content) {
    const labels = { done: 'done', current: 'in progress', todo: 'not started' };
    return h('li', { class: `step step-${stateName}` },
      h('span', { class: 'step-mark', 'aria-hidden': 'true' }, stateName === 'done' ? icon('check', 16) : String(n)),
      h('div', { class: 'step-main' },
        h('h2', { class: 'step-label' }, label, h('span', { class: 'sr-only' }, ` (${labels[stateName]})`)),
        content));
  }

  function pickStep() {
    if (flow.client?.kind === 'other') {
      const input = h('input', { class: 'text-input', id: 'other-name', placeholder: 'For example Gemini or Perplexity', maxlength: 80 });
      input.value = flow.otherName;
      const go = () => { flow.otherName = input.value.trim(); create({ kind: 'other', name: flow.otherName || 'Other agent' }); };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
      setTimeout(() => input.focus());
      return h('div', { class: 'other-name' },
        h('label', { class: 'label', for: 'other-name' }, 'What is it called?'),
        h('div', { class: 'inline-form' }, input,
          h('button', { type: 'button', class: 'btn btn-outline', onclick: go, disabled: flow.busy }, 'Continue'),
          h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => { flow.client = null; paint(); } }, 'Back')));
    }
    return h('ul', { class: 'client-grid', 'aria-label': 'Agents' }, CLIENTS.map((c) => h('li', {},
      h('button', {
        type: 'button', class: 'client', disabled: flow.busy,
        onclick: () => { flow.client = c; if (c.kind === 'other') paint(); else create(c); },
      }, mark(c.kind, c.name, 'sm'), c.name))));
  }

  async function create(c, anyway = false) {
    flow.busy = true;
    flow.client = c;
    try {
      const { agents, public_url: pub } = await api.agents();
      const mcpUrl = `${pub || location.origin}/mcp`;
      if (!anyway && PROMPT_KINDS.includes(c.kind) && isPrivateAddress(mcpUrl)) {
        flow.localWarn = { client: c, mcpUrl };
        flow.busy = false;
        paint();
        card.querySelector('.warn')?.scrollIntoView?.({ block: 'nearest' });
        return;
      }
      flow.localWarn = null;
      const same = agents.filter((a) => !a.revoked_at && (a.name === c.name || a.name.startsWith(`${c.name} `))).length;
      flow.created = await api.addAgent(same ? `${c.name} ${same + 1}` : c.name, c.kind);
      flow.baseline = { last_seen_at: flow.created.agent.last_seen_at, learned_count: flow.created.agent.learned_count };
      paint();
      poll();
      card.querySelector('.copy-main')?.focus();
    } catch (e) {
      toast(e.message, { error: true });
    } finally { flow.busy = false; }
  }

  function snippetStep() {
    const r = flow.created;
    const s = r.snippets.find((x) => x.client === r.recommended_snippet) ?? r.snippets[0];
    // A cloud agent on a private address: the warning comes first, above anything to copy.
    const warn = PROMPT_KINDS.includes(r.agent.kind) && isPrivateAddress(r.mcp_url) ? publicWarning(s.title, r.mcp_url) : null;
    const copy = copyBtn;
    const showRule = s.house_rule_file || !s.code.includes(r.house_rule);
    if (s.chat_setup) {
      // One paste: the agent adds the connector, saves the house rule and reads the brief (which shows here as connected).
      return h('div', { class: 'snippet' },
        warn,
        h('p', { class: 'conn-step' }, `Paste this into a new ${s.title} chat`),
        h('p', { class: 'muted' }, `${s.title} adds the connector, keeps the rule for every chat, and reads your brain once to check it works.`),
        h('div', { class: 'code code-text' },
          h('div', { class: 'code-head' },
            h('span', {}, 'Message'),
            h('button', { type: 'button', class: 'btn btn-copy copy-main', onclick: copy(s.chat_setup, 'Copy') }, 'Copy')),
          h('pre', { tabindex: '0', 'aria-label': `Setup message for ${s.title}` }, h('code', {}, s.chat_setup))),
        h('p', { class: 'once' }, icon('pin', 14), "You'll only see this once. It holds this agent's own key, so keep it private."),
        s.helper_rule ? h('details', { class: 'file-sync' },
          h('summary', {}, `Using several ${s.title} agents?`),
          h('p', { class: 'muted' }, `The message asks ${s.title} to set up its other agents too. If one still doesn't save, give it the CarryBrain connector and paste this into its own instructions, with its name:`),
          h('div', { class: 'code code-text' },
            h('div', { class: 'code-head' },
              h('span', {}, 'Instructions'),
              h('button', { type: 'button', class: 'btn btn-copy', onclick: copy(s.helper_rule, 'Copy') }, 'Copy')),
            h('pre', { tabindex: '0', 'aria-label': 'Rule for each agent' }, h('code', {}, s.helper_rule)))) : null,
        h('details', { class: 'file-sync' },
          h('summary', {}, 'Set it up by hand instead'),
          s.steps.length ? h('ol', { class: 'snippet-steps' }, s.steps.map((t) => h('li', {}, t))) : null,
          h('div', { class: `code code-${s.language}` },
            h('div', { class: 'code-head' },
              h('span', {}, CODE_LABEL[s.language] ?? 'Setup'),
              h('button', { type: 'button', class: 'btn btn-copy', onclick: copy(s.code, 'Copy') }, 'Copy')),
            h('pre', { tabindex: '0', 'aria-label': `Setup for ${s.title}` }, h('code', {}, s.code))),
          showRule ? h('div', { class: 'rule' },
            h('p', { class: 'rule-label' }, 'House rule, for its instructions'),
            h('div', { class: 'code code-text' },
              h('div', { class: 'code-head' },
                h('span', {}, 'Instructions'),
                h('button', { type: 'button', class: 'btn btn-copy', onclick: copy(r.house_rule, 'Copy') }, 'Copy')),
              h('pre', { tabindex: '0', 'aria-label': 'House rule' }, h('code', {}, r.house_rule)))) : null),
        s.docs_url ? h('p', { class: 'fineprint' }, h('a', { href: s.docs_url, target: '_blank', rel: 'noopener' }, `${s.title} setup docs`)) : null);
    }
    return h('div', { class: 'snippet' },
      warn,
      s.steps.length ? h('ol', { class: 'snippet-steps' }, s.steps.map((t) => h('li', {}, t))) : null,
      h('div', { class: `code code-${s.language}` },
        h('div', { class: 'code-head' },
          h('span', {}, CODE_LABEL[s.language] ?? 'Setup'),
          h('button', { type: 'button', class: 'btn btn-copy copy-main', onclick: copy(s.code, 'Copy') }, 'Copy')),
        h('pre', { tabindex: '0', 'aria-label': `Setup for ${s.title}` }, h('code', {}, s.code))),
      h('p', { class: 'once' }, icon('pin', 14), "You'll only see this once. It holds this agent's own key, so keep it private."),
      showRule ? h('div', { class: 'rule' },
        h('p', { class: 'rule-label' }, s.house_rule_file ? `House rule, for ${s.house_rule_file}` : 'House rule, for its instructions'),
        h('div', { class: 'code code-text' },
          h('div', { class: 'code-head' },
            h('span', {}, s.house_rule_file ?? 'Instructions'),
            h('button', { type: 'button', class: 'btn btn-copy', onclick: copy(r.house_rule, 'Copy') }, 'Copy')),
          h('pre', { tabindex: '0', 'aria-label': 'House rule' }, h('code', {}, r.house_rule)))) : null,
      s.file_sync ? h('details', { class: 'file-sync' },
        h('summary', {}, s.file_sync.title),
        h('ol', { class: 'snippet-steps' }, s.file_sync.steps.map((t) => h('li', {}, t))),
        // No code: there is no CLI to run here yet (hosted), and the step says so.
        s.file_sync.code ? h('div', { class: 'code code-bash' },
          h('div', { class: 'code-head' },
            h('span', {}, CODE_LABEL[s.file_sync.language] ?? 'Terminal'),
            h('button', { type: 'button', class: 'btn btn-copy', onclick: copy(s.file_sync.code, 'Copy') }, 'Copy')),
          h('pre', { tabindex: '0', 'aria-label': 'File sync commands' }, h('code', {}, s.file_sync.code))) : null) : null,
      !s.verified ? h('p', { class: 'fineprint' }, "Setup steps for this agent aren't confirmed yet.") : null,
      s.docs_url ? h('p', { class: 'fineprint' }, h('a', { href: s.docs_url, target: '_blank', rel: 'noopener' }, `${s.title} setup docs`)) : null);
  }

  function waitStep() {
    if (!flow.connected) {
      return h('p', { class: 'waiting', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), `Waiting for ${name()} to connect…`);
    }
    const learned = flow.skills
      // "saved": every save it made, held ones too; the Brain page's banner counts what went live ("handed over").
      ? `${name()} saved ${plural(flow.learned, 'fact')} and ${plural(flow.skills, 'skill')}`
      : `${name()} saved ${plural(flow.learned, 'thing')}`;
    return h('div', {},
      h('div', { class: 'learned', role: 'status' },
        h('p', { class: 'learned-big' }, flow.learned || flow.skills ? learned : `${name()} is connected`),
        h('p', { class: 'muted' }, flow.learned || flow.skills
          ? `and can now read everything your other agents know${flow.skills ? '. Its skills are on the Brain page; anything flagged waits for your OK' : ''}`
          : 'It can now read everything your other agents know. What it hands over shows up here.')),
      moveStep());
  }

  /**
   * "Grok Bot runs 3 routines. Move any to OpenBot?" Shown once after the agent connects, when other agents own
   * routines. Moving waits for the new agent to set each one up; the old one is then told to stop.
   */
  function moveStep() {
    if (flow.moveDone) {
      return h('p', { class: 'move-done', role: 'status' }, icon('check', 18), flow.moveDone);
    }
    const list = flow.routines;
    if (!list?.length) return null;
    const owners = [...new Map(list.map((r) => [r.owner.agent_id, r.owner])).values()];
    const n = flow.moveSel.size;
    const question = owners.length === 1
      ? `${owners[0].name} runs ${plural(list.length, 'routine')}. Move any to ${name()}?`
      : `Your other agents run ${plural(list.length, 'routine')}. Move any to ${name()}?`;
    const btn = h('button', {
      type: 'button', class: 'btn btn-main btn-sm', disabled: n === 0,
      onclick: async () => {
        btn.disabled = true;
        try {
          const ids = [...flow.moveSel];
          const r = await api.moveRoutines(ids, flow.created.agent.id);
          flow.moveDone = `Moving ${plural(ids.length, 'routine')} to ${name()}. It finishes when ${name()} has set ${ids.length === 1 ? 'it' : 'them'} up; the Routines page shows when.`;
          toast(`Moving ${plural(ids.length, 'routine')} to ${name()}.`, {
            eventId: r.event_id, onUndone: () => { flow.moveDone = null; flow.moveSel = new Set(); loadRoutines().then(paint); },
          });
          paint();
          card.querySelector('.move-done')?.focus?.();
        } catch (e) { toast(e.message, { error: true }); btn.disabled = false; }
      },
    }, n ? `Move ${plural(n, 'routine')}` : 'Move routines');
    const stopWho = owners.length === 1 ? owners[0].name : 'the agent that ran it';
    return h('fieldset', { class: 'move-card' },
      h('legend', { class: 'move-q' }, question),
      h('ul', { class: 'move-list' }, list.map((r) => {
        const id = `move-${r.id}`;
        return h('li', {}, h('label', { class: 'move-opt', for: id },
          h('input', {
            type: 'checkbox', id, checked: flow.moveSel.has(r.id),
            onchange: (e) => { if (e.currentTarget.checked) flow.moveSel.add(r.id); else flow.moveSel.delete(r.id); paint(); card.querySelector(`#${id}`)?.focus(); },
          }),
          h('span', { class: 'move-when' }, r.schedule), h('span', { class: 'muted', 'aria-hidden': 'true' }, '·'),
          h('span', { class: 'move-name' }, r.name),
          owners.length > 1 ? h('span', { class: 'move-owner' }, mark(r.owner.kind, r.owner.name, 'xs'), r.owner.name) : null));
      })),
      h('div', { class: 'move-foot' },
        h('p', { class: 'fineprint' }, `${name()} sets it up, and ${stopWho} is asked to stop.`),
        h('div', { class: 'move-actions' },
          h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: () => { flow.routines = []; paint(); } }, 'Not now'),
          btn)));
  }

  async function loadRoutines() {
    try {
      const { routines } = await api.routines();
      const me = flow.created.agent.id;
      flow.routines = routines.filter((r) => r.owner.agent_id !== null && r.owner.agent_id !== me && !r.handoff_to);
    } catch { flow.routines = []; } // a server from before phase 3c
  }

  /**
   * "Try it" (after the hand-over): ask the agent a question the brain answers. It ticks itself off when the
   * server records a brain read after the first-connection brief (briefs_after_connect > 0).
   */
  function tryStep() {
    const info = flow.tryInfo;
    if (flow.tried) {
      const others = info?.others ?? [];
      return h('div', { class: 'tried', role: 'status' },
        h('p', { class: 'tried-line' }, icon('check', 18),
          info ? `It knows ${plural(info.total, 'thing')}${others.length ? ' from' : ''}` : 'It can use what your other agents know.',
          others.length ? h('span', { class: 'tried-from' }, others.map((o, i) =>
            h('span', { class: 'tried-agent' }, mark(o.kind, o.name, 'xs'), o.name, i < others.length - 2 ? ',' : i === others.length - 2 ? ' and' : ''))) : null));
    }
    const question = info?.hasStack === false ? 'What do you know about me?' : 'What do you know about my stack?';
    return h('div', { class: 'try' },
      h('p', { class: 'step-sub' }, `Ask ${name()}:`),
      h('div', { class: 'try-line' },
        h('code', { class: 'try-q' }, `“${question}”`),
        h('button', { type: 'button', class: 'btn btn-copy', onclick: copyBtn(question, 'Copy') }, 'Copy')),
      h('p', { class: 'waiting', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), `Waiting for ${name()} to read the brain…`),
      flow.slow ? h('div', { class: 'try-slow' },
        h('p', { class: 'muted' }, `Not yet. If ${name()} doesn't use CarryBrain, add the house rule to its instructions.`),
        h('div', { class: 'try-line' },
          h('code', { class: 'try-q' }, flow.created.house_rule),
          h('button', { type: 'button', class: 'btn btn-copy', onclick: copyBtn(flow.created.house_rule, 'Copy') }, 'Copy'))) : null);
  }

  /** A Copy button's click handler. The button is read before the await: e.currentTarget is null after it. */
  function copyBtn(text, label) {
    return async (e) => {
      const btn = e.currentTarget;
      let ok = false;
      try { ok = await copyText(text); } catch { ok = false; }
      if (ok) {
        btn.textContent = 'Copied';
        setTimeout(() => { if (btn.isConnected) btn.textContent = label; }, 1600);
      } else toast('Copy did not work here. Select the text and copy it by hand.', { error: true });
    };
  }

  async function loadTryInfo(agents) {
    try {
      const brain = await api.brain({});
      const me = flow.created.agent.id;
      const others = agents.filter((x) => x.id !== me && !x.revoked_at && x.learned_count > 0).map((x) => ({ name: x.name, kind: x.kind }));
      flow.tryInfo = { total: brain.total, hasStack: brain.topics.some((t) => t.topic === 'stack'), others };
    } catch { /* the step still works with the default question */ }
  }

  /**
   * Waits for the new agent: every 2 s until it connects (at most 3 minutes, then every 15 s), then every 10 s until
   * it reads the brain again ("Try it"). Nothing is asked while the tab is hidden.
   */
  function poll() {
    clearTimeout(timer);
    const started = Date.now();
    const every = () => (!flow.connected ? (Date.now() - started < FAST_POLL_FOR_MS ? 2000 : 15_000) : 10_000);
    const tick = async () => {
      if (flow.tried || stopped) return;
      if (!document.hidden) await check();
      if (!flow.tried && !stopped) timer = setTimeout(tick, every());
    };
    timer = setTimeout(tick, every());
  }

  async function check() {
    {
      try {
        const agents = (await api.agents()).agents;
        const a = agents.find((x) => x.id === flow.created.agent.id);
        if (!a) return;
        let dirty = false;
        const changed = a.last_seen_at !== flow.baseline.last_seen_at || a.learned_count !== flow.baseline.learned_count;
        const first = !flow.connected && changed;
        if (changed && (!flow.connected || a.learned_count !== flow.learned || (a.skills_count ?? 0) !== flow.skills)) {
          flow.connected = true;
          flow.learned = a.learned_count;
          flow.skills = a.skills_count ?? 0;
          if (first) { flow.connectedAt = Date.now(); await loadRoutines(); }
          dirty = true;
        }
        if (flow.connected && !flow.tried) {
          if (!flow.tryInfo || a.briefs_after_connect > 0) { await loadTryInfo(agents); dirty = true; }
          if (a.briefs_after_connect > 0) { flow.tried = true; dirty = true; }
          else if (!flow.slow && Date.now() - flow.connectedAt > TRY_PATIENCE_MS) { flow.slow = true; dirty = true; }
        }
        if (dirty) {
          paint();
          if (first) card.querySelector('.flow-foot .btn-main')?.focus();
        }
      } catch { /* try again on the next tick */ }
    }
  }

  if (flow.created) { paint(); poll(); } else {
    // #/connect/new/<kind> (from "Connect by hand"): that agent is picked already. The hash loses the kind first, so a
    // reload doesn't add a second agent.
    const pre = CLIENTS.find((c) => c.kind === preKind && c.kind !== 'other');
    if (pre) { history.replaceState(null, '', '#/connect/new'); create(pre); }
    paint();
  }
  return () => { stopped = true; clearTimeout(timer); resetFlow(); };
}
