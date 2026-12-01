// Routines (spec 6.15; round-3 pick A): what happens when, and which agent does it. CarryBrain never runs them.
// A table of When / Routine / Agent / "Move to…", with a note when two agents run the same routine ("Fix" keeps one).
// Moving waits for the new agent to set it up ("Moving to OpenBot…"); every action can be undone from the toast.

import { api } from './api.js';
import { rerender, setNeedsALook } from './app.js';
import { paintSidebar } from './brain.js';
import { paintBar } from './review.js';
import { ago, h, icon, loading, mark, toast } from './ui.js';

export async function renderRoutines(main) {
  main.replaceChildren(h('div', { class: 'page' }, loading('Loading routines…')));
  const [brain, data, agentsRes] = await Promise.all([api.brain({ lean: true }), api.routines(), api.agents()]);
  setNeedsALook(brain.needs_a_look);
  const agents = agentsRes.agents.filter((a) => !a.revoked_at);

  const sidebar = h('nav', { class: 'topics', 'aria-label': 'Topics' });
  paintSidebar(sidebar, brain, null, 'routines');
  const bar = h('div', { class: 'needs-slot' });
  // Round 14: only the routines that wait, at the top (the Brain page lists everything).
  paintBar(bar, brain.routines_held ?? 0, rerender, { only: 'routines' });

  const notes = h('div', { class: 'dup-notes' }, data.duplicates.map((d) => dupNote(d)));
  const body = data.routines.length ? routineTable(data.routines, agents) : h('div', { class: 'list-empty' },
    h('p', { class: 'list-empty-title' }, 'No routines yet.'),
    h('p', { class: 'muted' }, 'Agents list their scheduled tasks when they connect. Anything flagged waits for your OK first.'));

  main.replaceChildren(h('div', { class: 'brain' }, sidebar,
    h('section', { class: 'brain-main', 'aria-labelledby': 'routines-title' },
      bar,
      h('div', { class: 'section-head' },
        h('div', {}, h('h1', { class: 'brain-title', id: 'routines-title', tabindex: '-1' }, 'Routines'),
          h('p', { class: 'section-lede-lg' }, 'What happens when, and which agent does it. CarryBrain never runs them.'))),
      notes,
      body)));
  return null;
}

/** "Two agents run the Weekly client report · Fix": Fix asks which agent keeps it. */
function dupNote(d) {
  const n = d.agents.length;
  const who = n === 2 ? 'Two agents' : `${n} agents`;
  const panel = h('div', { class: 'dup-fix', hidden: true });
  const fix = h('button', {
    type: 'button', class: 'link-btn', 'aria-expanded': 'false',
    onclick: () => {
      if (!panel.hidden) { panel.hidden = true; fix.setAttribute('aria-expanded', 'false'); return; }
      const group = `keep-${d.routine_ids[0]}`;
      let pick = d.agents[0].routine_id;
      const keep = h('button', { type: 'submit', class: 'btn btn-main btn-sm' }, `Keep with ${d.agents[0].name}`);
      const form = h('form', {
        onsubmit: async (e) => {
          e.preventDefault();
          keep.disabled = true;
          try {
            const r = await api.routineAction(pick, 'keep_only');
            const keeper = d.agents.find((a) => a.routine_id === pick).name;
            toast(`${keeper} keeps it. The other ${n === 2 ? 'agent is' : 'agents are'} told to stop.`, { eventId: r.event_id, onUndone: rerender });
            rerender();
          } catch (err) { toast(err.message, { error: true }); keep.disabled = false; }
        },
      },
      h('fieldset', { class: 'dup-choice' },
        h('legend', {}, 'Which agent keeps it?'),
        d.agents.map((a, i) => h('label', { class: 'dup-opt' },
          h('input', {
            type: 'radio', name: group, value: String(a.routine_id), checked: i === 0,
            onchange: () => { pick = a.routine_id; keep.textContent = `Keep with ${a.name}`; },
          }),
          mark(a.kind, a.name, 'xs'), a.name))),
      h('div', { class: 'dup-actions' }, keep,
        h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: () => { panel.hidden = true; fix.setAttribute('aria-expanded', 'false'); fix.focus(); } }, 'Cancel')));
      panel.replaceChildren(form);
      panel.hidden = false;
      fix.setAttribute('aria-expanded', 'true');
      form.querySelector('input')?.focus();
    },
  }, 'Fix');
  return h('div', { class: 'dup-note', role: 'note' },
    h('p', { class: 'dup-line' }, h('span', { class: 'dot dot-orange', 'aria-hidden': 'true' }),
      h('span', {}, `${who} run “${d.name}” ${d.schedule.toLowerCase().startsWith('every') ? d.schedule.charAt(0).toLowerCase() + d.schedule.slice(1) : `at ${d.schedule}`}`),
      h('span', { class: 'muted', 'aria-hidden': 'true' }, '·'), fix),
    panel);
}

function routineTable(routines, agents) {
  return h('div', { class: 'routine-wrap' }, h('table', { class: 'routine-table' },
    h('caption', { class: 'sr-only' }, 'Routines: when, what, and which agent runs it'),
    h('thead', {}, h('tr', {},
      h('th', { scope: 'col' }, 'When'), h('th', { scope: 'col' }, 'Routine'), h('th', { scope: 'col' }, 'Agent'),
      h('th', { scope: 'col' }, h('span', { class: 'sr-only' }, 'Actions')))),
    h('tbody', {}, routines.map((r) => routineRow(r, agents)))));
}

function routineRow(r, agents) {
  const moving = r.handoff_to;
  const recent = r.moved_from && Date.now() - Date.parse(r.moved_from.at) < 7 * 86_400_000;
  const agentCell = h('td', { class: 'rt-agent', 'data-label': 'Agent' },
    h('span', { class: 'rt-agent-name' }, mark(r.owner.kind, r.owner.name, 'sm'), r.owner.name),
    moving ? h('span', { class: 'rt-sub rt-moving', role: 'status' },
      h('span', { class: 'spinner', 'aria-hidden': 'true' }), `Moving to ${moving.name}…`,
      h('button', {
        type: 'button', class: 'link-btn', 'aria-label': `Cancel moving ${r.name}`,
        onclick: async () => {
          try {
            const res = await api.routineAction(r.id, 'cancel_move');
            toast(`${r.name} stays with ${r.owner.name}.`, { eventId: res.event_id, onUndone: rerender });
            rerender();
          } catch (e) { toast(e.message, { error: true }); }
        },
      }, 'Cancel'))
      : recent ? h('span', { class: 'rt-sub' }, `Moved from ${r.moved_from.name} ${ago(r.moved_from.at)}` +
        (r.stop ? (r.stop.told_at ? ` · ${r.stop.name} was told to stop` : ` · ${r.stop.name} is told to stop on its next read`) : ''))
        : null);

  const targets = agents.filter((a) => a.id !== r.owner.agent_id);
  const select = h('select', {
    class: 'move-select', 'aria-label': `Move ${r.name} to another agent`,
    onchange: async (e) => {
      const to = Number(e.currentTarget.value);
      if (!to) return;
      e.currentTarget.disabled = true;
      const target = agents.find((a) => a.id === to);
      try {
        const res = await api.moveRoutines([r.id], to);
        toast(`Moving ${r.name} to ${target.name}. ${r.owner.name} keeps running it until ${target.name} has set it up.`, { eventId: res.event_id, onUndone: rerender });
        rerender();
      } catch (err) { toast(err.message, { error: true }); rerender(); }
    },
  },
  h('option', { value: '', selected: true }, 'Move to…'),
  targets.map((a) => h('option', { value: String(a.id), disabled: moving?.agent_id === a.id }, a.name)));

  const remove = h('button', {
    type: 'button', class: 'icon-btn icon-btn-sm', 'aria-label': `Remove ${r.name} from the list`, title: 'Remove from the list',
    onclick: async () => {
      try {
        const res = await api.routineAction(r.id, 'forget');
        toast(`Removed ${r.name}. ${r.owner.name} is told to stop running it.`, { eventId: res.event_id, onUndone: rerender });
        rerender();
      } catch (e) { toast(e.message, { error: true }); }
    },
  }, icon('x', 14));

  return h('tr', {},
    h('td', { class: 'rt-when', 'data-label': 'When', title: r.cron ? `cron: ${r.cron}` : null }, r.schedule),
    h('td', { class: 'rt-name', 'data-label': 'Routine' }, h('span', {}, r.name),
      r.skill ? h('a', { class: 'rt-sub rt-skill', href: r.skill.live ? `#/skills/${r.skill.id}` : r.skill.waiting ? '#/skills' : null },
        `uses ${r.skill.name}`, r.skill.waiting ? h('span', { class: 'rt-waiting' }, ' (waiting for your OK)') : null) : null),
    agentCell,
    h('td', { class: 'rt-actions' }, targets.length ? select : null, remove));
}
