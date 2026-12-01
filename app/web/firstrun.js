// First run (spec 7, round-11 pick 2B): "Setting up your brain". While the brain is empty, the Brain page offers two
// equal ways in (the terminal command, or one message for Grok Bot or another chat agent) and follows along: signed
// in, each agent connected, what the scan found, then "Try it", which ticks itself off when an agent reads the brain.
// Once anything is saved the normal Brain page shows (audit fix: the setup screen used to outstay its welcome).
// The helpers at the top have no DOM, so test/firstrun.test.ts runs them in Node.

import { api } from './api.js';
import { setupBox } from './connect.js';
import { copyText, h, icon, mark, plural, toast } from './ui.js';

/** The page asks again this often while the tab is visible. */
export const SETUP_POLL_MS = 3000;
/** A question every brain can answer, even one with few facts. */
export const TRY_PROMPT = 'What do you know about me?';
const COPIED = 'cb-firstrun-copied';

/** "Codex on mbp" -> { name: 'Codex', host: 'mbp' }. Names without " on " stay whole. */
export function splitAgentName(name) {
  const s = String(name ?? '');
  const i = s.lastIndexOf(' on ');
  return i > 0 ? { name: s.slice(0, i), host: s.slice(i + 4) } : { name: s, host: null };
}

/** The newest time an agent was seen reading: its last read, last call, or a session-start hook read. */
function lastActivity(agent, hooks) {
  const times = [agent.last_read_at, agent.last_seen_at, ...hooks.filter((x) => x.agent_id === agent.id).map((x) => x.last_at)];
  return times.filter(Boolean).sort().pop() ?? null;
}

/**
 * Where the setup is, from /api/agents, the newest waiting scan and the brain's size.
 *   signedIn   the computer's login key exists (carrybrain login), or an agent is connected some other way
 *   connected  live agent keys, oldest first (not the login key: that one is the computer, not an agent)
 *   read       the agent that read the brain after the Try it prompt was copied (copiedAt), or null
 */
export function setupState({ agents = [], hooks = [], draft = null, total = 0, copiedAt = null }) {
  const live = agents.filter((a) => !a.revoked_at);
  const login = live.find((a) => a.can_mint);
  const connected = live.filter((a) => !a.can_mint).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  let read = null;
  if (copiedAt) {
    const after = connected.map((a) => ({ a, at: lastActivity(a, hooks) })).filter((x) => x.at && x.at >= copiedAt);
    read = after.sort((x, y) => y.at.localeCompare(x.at))[0]?.a ?? null;
  }
  return { signedIn: !!login || connected.length > 0, viaLogin: !!login, connected, draft, total, read };
}

/**
 * Whether the Brain page shows the "Try it" line (round 15): only until any agent has read the brain (a brief, a file
 * sync or a session-start hook). A save alone is not a read, so the line still shows after the first save.
 */
export function tryItVisible({ agents = [], hooks = [] } = {}) {
  return !agents.some((a) => a.last_read_at) && !hooks.some((x) => x.last_at);
}

/** Whether the Brain page shows the first run: only while the brain is empty (nothing saved, waiting or handed off). */
export function showFirstRun({ empty }) {
  return !!empty;
}

// ---------------------------------------------------------------- storage (a blocked storage only loses the memory)

let copiedMem = null;
function readCopied() {
  try { return sessionStorage.getItem(COPIED) ?? copiedMem; } catch { return copiedMem; }
}
function writeCopied(iso) {
  copiedMem = iso;
  try { sessionStorage.setItem(COPIED, iso); } catch { /* memory only */ }
}

// ---------------------------------------------------------------- the page

/**
 * Draws the first run into main and keeps it current. agentsRes: /api/agents; data: /api/brain, both already loaded.
 * onNeeds(n): the "needs a look" count, for the tab's dot. onDone: the setup is finished (show the normal Brain page). Returns the cleanup.
 */
export function renderFirstRun(main, { agentsRes, data, onNeeds, onDone }) {
  let agents = agentsRes;
  let brain = data;
  let draft = null;
  let timer = null;
  let stopped = false;
  const card = h('section', { class: 'setup', 'aria-labelledby': 'setup-title' });
  main.replaceChildren(h('div', { class: 'page setup-page' }, card));

  function paint() {
    const s = setupState({ agents: agents.agents, hooks: agents.hooks, draft, total: brain.total, copiedAt: readCopied() });
    const base = agents.public_url || location.origin;
    const rows = [];
    if (s.signedIn) rows.push(row('done', null, 'Signed in'));
    for (const a of s.connected) {
      const { name, host } = splitAgentName(a.name);
      rows.push(row('done', mark(a.kind, name, 'sm'), h('span', {}, `${name} connected`, host ? h('span', { class: 'setup-host' }, ` on ${host}`) : null)));
    }
    if (s.signedIn && !s.connected.length) rows.push(row('current', null, 'Connecting your agents', null, 'Waiting…'));

    // What the scan found (or what the brain holds once it is saved).
    let found = null;
    if (s.draft) {
      found = h('div', { class: 'setup-found', role: 'status' },
        icon('layers', 26),
        h('p', { class: 'setup-found-text' }, `We found ${plural(s.draft.items, 'thing')} your agents already know`),
        h('a', { class: 'btn btn-main setup-found-btn', href: `#/more/import/scan/${encodeURIComponent(s.draft.id)}` }, 'Review them'));
    } else if (s.total > 0) {
      rows.push(row('done', null, `Your brain knows ${plural(s.total, 'thing')}`));
    } else if (s.connected.length) {
      rows.push(row('todo', null, 'Bring in what your agents already know',
        h('p', { class: 'setup-sub' }, 'Say yes when the terminal offers a scan, or run ', h('code', {}, 'carrybrain scan'),
          '. Or skip it: your agents save what lasts as you work.')));
    }

    const tryIt = s.connected.length ? tryStep(s) : null;
    // Not signed in yet: two equal ways in. A terminal, or one message for a chat agent (no terminal needed).
    const choices = s.signedIn ? null : h('div', { class: 'setup-choices' },
      h('section', { class: 'setup-choice', 'aria-labelledby': 'choice-cli' },
        h('h2', { class: 'setup-choice-title', id: 'choice-cli' }, 'Use agents in a terminal?'),
        h('p', { class: 'setup-sub' }, 'Claude Code, Codex, Cursor: run this once. It signs you in and connects each one.'),
        h('div', { class: 'setup-cmd' }, setupBox(base))),
      h('section', { class: 'setup-choice', 'aria-labelledby': 'choice-chat' },
        h('h2', { class: 'setup-choice-title', id: 'choice-chat' }, 'Use Grok Bot or another web or chat agent?'),
        h('p', { class: 'setup-sub' }, 'Copy one message into a new chat. It connects itself, no terminal needed.'),
        h('div', { class: 'setup-choice-actions' },
          h('a', { class: 'btn btn-main', href: '#/connect/new/grok_bot' }, 'Copy one message'),
          h('a', { class: 'setup-alt', href: '#/connect/new' }, 'Another chat agent'))));

    const focused = card.contains(document.activeElement) ? document.activeElement?.dataset?.focus : null;
    card.replaceChildren(...[ // a null would become the text "null"
      h('h1', { class: 'setup-title', id: 'setup-title' }, 'Setting up your brain'),
      h('p', { class: 'setup-lede' }, s.signedIn ? 'This page follows along as your agents connect.' : 'Connect your first agent. This page follows along.'),
      choices,
      rows.length ? h('ol', { class: 'setup-list' }, rows) : null,
      found, tryIt,
      h('div', { class: 'setup-foot' },
        h('a', { class: 'setup-alt', href: '#/connect' }, 'See every way to connect'))].filter(Boolean));
    if (focused) card.querySelector(`[data-focus="${focused}"]`)?.focus();
  }

  function row(state, logo, label, body = null, right = null) {
    const status = state === 'done'
      ? h('span', { class: 'setup-mark is-done', 'aria-hidden': 'true' }, icon('check', 16))
      : state === 'current'
        ? h('span', { class: 'setup-mark is-current', 'aria-hidden': 'true' }, h('span', { class: 'spinner' }))
        : h('span', { class: 'setup-mark is-todo', 'aria-hidden': 'true' });
    const said = { done: 'done', current: 'in progress', todo: 'optional' }[state];
    return h('li', { class: `setup-row is-${state}` },
      status,
      h('div', { class: 'setup-row-main' },
        h('p', { class: 'setup-row-head' }, logo, h('span', { class: 'setup-label' }, label, h('span', { class: 'sr-only' }, ` (${said})`)),
          right ? h('span', { class: 'setup-right' }, right) : null),
        body));
  }

  function tryStep(s) {
    const only = s.connected.length === 1 ? splitAgentName(s.connected[0].name).name : null;
    const copied = readCopied();
    let status;
    if (s.read) {
      const who = splitAgentName(s.read.name).name;
      status = h('p', { class: 'conn-done setup-read', role: 'status' }, h('span', { class: 'conn-done-mark' }, icon('check', 16)),
        mark(s.read.kind, who, 'xs'), `${who} read your brain`);
    } else if (copied) {
      status = h('p', { class: 'waiting', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }),
        `Waiting for ${only ?? 'an agent'} to read your brain…`);
    }
    const copy = h('button', {
      type: 'button', class: 'btn btn-copy', 'data-focus': 'try-copy',
      onclick: async () => {
        let ok = false;
        try { ok = await copyText(TRY_PROMPT); } catch { ok = false; }
        if (!ok) { toast('Copy did not work here. Select the text and copy it by hand.', { error: true }); return; }
        // A read must come after this moment to count, so a session-start read from before doesn't tick it off.
        if (!s.read) writeCopied(new Date(Date.now() - 2000).toISOString());
        paint();
        const again = card.querySelector('[data-focus="try-copy"]');
        if (again) { again.replaceChildren('Copied', icon('check', 14)); again.focus(); setTimeout(() => { if (again.isConnected) again.replaceChildren('Copy', icon('copy', 14)); }, 1600); }
      },
    }, 'Copy', icon('copy', 14));
    return h('section', { class: 'setup-try', 'aria-labelledby': 'setup-try-title' },
      h('h2', { class: 'setup-try-title', id: 'setup-try-title' }, 'Try it'),
      h('div', { class: 'cmd setup-try-cmd' }, h('code', { class: 'cmd-text', 'aria-label': 'Prompt' }, TRY_PROMPT), copy),
      h('p', { class: 'setup-sub' }, `Paste it into ${only ?? 'any connected agent'}. We'll show it reading your brain here.`),
      status);
  }

  async function tick() {
    if (stopped) return;
    if (!document.hidden) {
      try {
        const [a, b, d] = await Promise.all([api.agents(), api.brain({}), api.latestDraft()]);
        if (stopped) return;
        agents = a; brain = b; draft = d.draft;
        onNeeds?.(b.needs_a_look);
        // Something is saved: the Brain page takes over (with its one-time "Try it" line).
        if (!showFirstRun({ empty: isEmpty(b) })) { stopped = true; onDone(); return; }
        paint();
      } catch { /* next tick */ }
    }
    if (!stopped) timer = setTimeout(tick, SETUP_POLL_MS);
  }
  const onVisible = () => { if (!document.hidden && !stopped) { clearTimeout(timer); void tick(); } };
  document.addEventListener('visibilitychange', onVisible);
  paint();
  void tick();
  return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); };
}

/** Nothing in the brain at all: no facts, nothing to review, no handoff, skills or routines. */
export const isEmpty = (data, handoffs = { active: [] }) =>
  data.total === 0 && !data.portrait && !data.needs_a_look && !(handoffs.active ?? []).length && !data.skills_count && !data.routines_count;
