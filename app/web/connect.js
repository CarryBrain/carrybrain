// Connect screen: the agents sharing the brain (cards), and the three-step connect flow.

import { api } from './api.js';
import { CLIENTS, ago, copyText, h, icon, loading, mark, plural, toast } from './ui.js';

export async function renderConnect(main, { rest }) {
  if (rest[0] === 'new') return renderFlow(main);
  main.replaceChildren(h('div', { class: 'page' }, loading('Loading your agents…')));
  const { agents } = await api.agents();
  const live = agents.filter((a) => !a.revoked_at);

  main.replaceChildren(h('div', { class: 'page' },
    h('div', { class: 'page-head' },
      h('h1', { class: 'page-title' }, 'Agents sharing your brain'),
      h('a', { class: 'btn btn-main', href: '#/connect/new' }, 'Connect an agent')),
    live.length ? null : h('p', { class: 'muted page-lede' }, 'No agents yet. Connect one and it hands over what it already knows.'),
    h('ul', { class: 'agent-grid' },
      live.map((a) => h('li', {}, agentCard(a))),
      h('li', {}, h('a', { class: 'agent-card agent-add', href: '#/connect/new' },
        icon('plus', 22), h('span', {}, live.length ? 'Connect another agent' : 'Connect your first agent'))))));

  // Keep "Active 2 min ago" honest while the screen is open (and visible: a hidden tab asks nothing).
  const timer = setInterval(async () => {
    if (document.hidden) return;
    try {
      const fresh = (await api.agents()).agents.filter((a) => !a.revoked_at);
      const grid = main.querySelector('.agent-grid');
      if (!grid || fresh.length !== live.length) return;
      grid.querySelectorAll(':scope > li:not(:last-child)').forEach((li, i) => li.replaceChildren(agentCard(fresh[i])));
    } catch { /* keep the last view */ }
  }, 30_000);
  return () => clearInterval(timer);
}

export function agentStatus(a) {
  if (a.revoked_at) return { cls: 'dot-off', text: `Revoked ${ago(a.revoked_at)}` };
  if (!a.last_seen_at) return { cls: 'dot-hollow', text: 'Not connected yet' };
  if (a.active) return { cls: 'dot-orange', text: `Active ${ago(a.last_seen_at)}` };
  return { cls: 'dot-grey', text: `Last active ${ago(a.last_seen_at)}` };
}

/** One activity line per card (spec 6.20), by priority: handoff left > handoff picked up > not reading > today's counts. */
export function activityLine(a) {
  if (!a.activity) return { text: `added ${plural(a.learned_count, 'thing')}` }; // a server from before phase 3a
  const parts = [];
  if (a.reads_today) parts.push(`read ${plural(a.reads_today, 'time')} today`);
  if (a.learned_today) parts.push(`learned ${plural(a.learned_today, 'thing')} today`);
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  const k = a.activity?.kind;
  if (k === 'handoff_left') return { text: [`Left a handoff ${ago(a.handoff_left_at)}`, ...parts].join(' · ') };
  if (k === 'handoff_picked_up') return { text: ['Picked up the handoff', ...parts].join(' · ') };
  if (k === 'not_reading') return { text: `Hasn't read the brain in ${plural(a.activity.days, 'day')}`, warn: true };
  if (k === 'counts') return { text: cap(parts.join(' · ')) };
  if (a.last_read_at) return { text: `Last read the brain ${ago(a.last_read_at)}` };
  return { text: a.last_seen_at ? "Hasn't read the brain yet" : 'Not connected yet' };
}

function agentCard(a) {
  const s = agentStatus(a);
  const act = activityLine(a);
  return h('article', { class: 'agent-card' },
    h('div', { class: 'agent-card-top' }, mark(a.kind, a.name, 'md'), a.scope === 'read' ? h('span', { class: 'chip chip-sm' }, 'Read only') : null),
    h('h2', { class: 'agent-name' }, a.name),
    // Before the first connection both lines would say "Not connected yet": show it once, as the status.
    act.text === s.text ? null : h('p', { class: `agent-activity${act.warn ? ' is-warn' : ''}` },
      act.warn ? h('span', { class: 'dot dot-orange', 'aria-hidden': 'true' }) : null, act.text),
    act.warn ? null : h('p', { class: 'agent-status' }, h('span', { class: `dot ${s.cls}`, 'aria-hidden': 'true' }), s.text));
}

// ---------------------------------------------------------------- the flow

const CODE_LABEL = { bash: 'Terminal', toml: 'TOML', json: 'JSON', text: 'Message' };

const FRESH = {
  client: null, otherName: '', created: null, baseline: null, connected: false, learned: 0, skills: 0, busy: false, connectedAt: 0, tried: false, tryInfo: null, slow: false,
  // Routines the other agents run (spec 6.15, round-3 pick B): offered once, after the agent connects.
  routines: null, moveSel: new Set(), moveDone: null,
};
const flow = { ...FRESH };
const resetFlow = () => Object.assign(flow, FRESH, { moveSel: new Set() });
const TRY_PATIENCE_MS = 2 * 60_000;
/** The connect flow polls every 2 s for this long, then every 15 s, until the agent shows up. */
const FAST_POLL_FOR_MS = 3 * 60_000;

function renderFlow(main) {
  let timer = null;
  let stopped = false;
  const card = h('section', { class: 'flow', 'aria-labelledby': 'flow-title' });
  main.replaceChildren(h('div', { class: 'page page-narrow' }, card));

  const name = () => flow.created?.agent.name ?? flow.client?.name ?? 'your agent';

  function paint() {
    const picked = !!flow.created;
    const title = h('h1', { class: 'flow-title', id: 'flow-title' }, picked ? `Connect ${name()}` : 'Connect an agent');
    card.replaceChildren(title,
      h('ol', { class: 'steps' },
        step(1, picked ? 'done' : 'current', 'Pick an agent', picked ? h('p', { class: 'step-sub' }, name()) : pickStep()),
        step(2, !picked ? 'todo' : flow.connected ? 'done' : 'current', picked ? `Add CarryBrain to ${name()}` : 'Copy one address', picked ? snippetStep() : null),
        step(3, flow.connected ? 'done' : picked ? 'current' : 'todo', `${picked ? name() : 'The agent'} hands over what it knows`, picked ? waitStep() : null),
        flow.connected ? step(4, flow.tried ? 'done' : 'current', flow.tried ? `${name()} read your brain` : 'Try it', tryStep()) : null),
      h('div', { class: 'flow-foot' },
        flow.connected
          ? h('a', { class: 'btn btn-main', href: '#/connect' }, 'Done')
          : picked
            ? h('a', { class: 'btn btn-outline', href: '#/connect' }, 'Finish later')
            : h('a', { class: 'btn btn-quiet', href: '#/connect' }, 'Cancel')));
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

  async function create(c) {
    flow.busy = true;
    flow.client = c;
    try {
      const { agents } = await api.agents();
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
    const isLocal = /\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(r.mcp_url);
    const copy = copyBtn;
    const showRule = s.house_rule_file || !s.code.includes(r.house_rule);
    return h('div', { class: 'snippet' },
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
      (s.client === 'grok_bot' || s.client === 'openbot') && isLocal ? h('div', { class: 'warn', role: 'note' },
        h('p', { class: 'warn-title' }, `${s.title} needs a public address`),
        h('p', {}, `${s.title} runs in the cloud, so it can't reach ${r.mcp_url}. Use the hosted version, or run scripts/tunnel.sh, which gives CarryBrain a public https address.`)) : null,
      !s.verified ? h('p', { class: 'fineprint' }, "Setup steps for this agent aren't confirmed yet.") : null,
      s.docs_url ? h('p', { class: 'fineprint' }, h('a', { href: s.docs_url, target: '_blank', rel: 'noopener' }, `${s.title} setup docs`)) : null);
  }

  function waitStep() {
    if (!flow.connected) {
      return h('p', { class: 'waiting', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), `Waiting for ${name()} to connect…`);
    }
    const learned = flow.skills
      ? `${name()} learned ${plural(flow.learned, 'fact')} and ${plural(flow.skills, 'skill')}`
      : `${name()} learned ${plural(flow.learned, 'thing')}`;
    return h('div', {},
      h('div', { class: 'learned', role: 'status' },
        h('p', { class: 'learned-big' }, flow.learned || flow.skills ? learned : `${name()} is connected`),
        h('p', { class: 'muted' }, flow.learned || flow.skills
          ? `and can now read everything your other agents know${flow.skills ? '. Its skills wait for your OK on the Brain page' : ''}`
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

  if (flow.created) { paint(); poll(); } else paint();
  return () => { stopped = true; clearTimeout(timer); resetFlow(); };
}
