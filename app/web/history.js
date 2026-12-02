// History (spec 7.10, round-17 pick A, with C's detail panel): what your agents and you added and changed, newest
// first, grouped by day. Filter chips per agent and You, a search over fact text, one line per change with Undo, and
// the day's reads folded into one grey line. A fact's row opens the Brain page's fact panel (full text, who said it,
// earlier versions); any other row opens in place. 50 rows a page, "Show older" for the next.

import { api } from './api.js';
import { openDetail } from './brain.js';
import { errorBox, h, icon, loading, mark, toast, topicLabel } from './ui.js';
import { dayTitle, groupByDay, mergeReads, readsText, whoText } from './historyview.js';

const OBJECT_LABEL = { skill: 'Skill', routine: 'Routine', handoff: 'Handoff', focus: 'Focus', portrait: 'Portrait', decision: 'Decision', lesson: 'Lesson' };

const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export async function renderHistory(main) {
  const state = { agent: '', q: '', rows: [], reads: [], next: null, agents: [], loading: false };
  const drawerRoot = h('div', { class: 'drawer-root' });
  const chips = h('div', { class: 'needs-chips hist-chips', role: 'group', 'aria-label': 'Show changes by' });
  const search = h('input', { type: 'search', class: 'search-input', placeholder: 'Search history…', 'aria-label': 'Search history', autocomplete: 'off' });
  const list = h('div', { class: 'hist-list', 'aria-live': 'polite' });
  const more = h('div', { class: 'hist-more' });

  main.replaceChildren(h('div', { class: 'page hist' },
    h('h1', { class: 'page-title' }, 'History'),
    h('p', { class: 'muted section-lede-lg hist-lede' }, 'What your agents and you added and changed.'),
    h('div', { class: 'hist-tools' }, chips, h('label', { class: 'search hist-search' }, icon('search'), search)),
    list, more, drawerRoot));
  list.replaceChildren(loading());

  async function load(append = false) {
    if (state.loading) return;
    state.loading = true;
    try {
      const page = await api.history({ before: append ? state.next : undefined, agent: state.agent || undefined, q: state.q || undefined });
      state.rows = append ? [...state.rows, ...page.rows] : page.rows;
      state.reads = append ? mergeReads(state.reads, page.reads) : page.reads;
      state.next = page.next;
      state.agents = page.agents;
      paint();
    } catch (e) {
      list.replaceChildren(errorBox(e.message, () => load(append)));
    } finally { state.loading = false; }
  }

  function paintChips() {
    const chip = (value, label, kind) => h('button', {
      type: 'button', class: `needs-chip${state.agent === value ? ' is-on' : ''}`, 'aria-pressed': String(state.agent === value),
      onclick: () => { if (state.agent === value) return; state.agent = value; load(); },
    }, kind ? mark(kind, label, 'xs') : null, label);
    chips.replaceChildren(chip('', 'All'), ...state.agents.map((a) => chip(String(a.id), a.name, a.kind)), chip('you', 'You', 'user'));
  }

  function paint() {
    paintChips();
    const days = groupByDay(state.rows, state.reads);
    if (!days.length) {
      list.replaceChildren(h('p', { class: 'empty-note' }, state.q || state.agent
        ? 'Nothing matches.'
        : 'Nothing yet. When an agent saves something, it shows here.'));
    } else {
      list.replaceChildren(...days.map((d) => h('section', { class: 'hist-day', 'aria-label': dayTitle(d.key) },
        h('h2', { class: 'hist-day-title' }, dayTitle(d.key)),
        d.rows.length ? h('ul', { class: 'hist-rows' }, d.rows.map(rowView)) : null,
        d.reads.length ? h('p', { class: 'hist-reads' }, icon('book', 16), readsText(d.reads)) : null)));
    }
    more.replaceChildren(state.next ? h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: () => load(true) }, 'Show older') : '');
  }

  function rowView(r) {
    const label = r.object === 'fact' ? (r.topic ? topicLabel(r.topic) : null)
      : r.object === 'decision' || r.object === 'lesson' ? OBJECT_LABEL[r.object]
      : OBJECT_LABEL[r.object] ?? null;
    const undo = r.undoable ? h('button', {
      type: 'button', class: 'link-btn hist-undo', 'aria-label': `Undo: ${whoText(r)} ${r.verb}`,
      onclick: async (e) => {
        e.stopPropagation();
        try { await api.undo(r.id); toast('Undone.'); load(); } catch (err) { toast(err.message, { error: true }); }
      },
    }, 'Undo') : r.undone ? h('span', { class: 'hist-undone' }, 'undone') : null;
    const textEl = h('span', { class: 'hist-text' }, r.text ?? '');
    const li = h('li', { class: `hist-row${r.undone ? ' is-undone' : ''}` });
    const open = () => {
      if (r.fact_id && ['fact', 'decision', 'lesson'].includes(r.object)) return openDetail(drawerRoot, r.fact_id, li.querySelector('.hist-main'), load);
      li.classList.toggle('is-open');
    };
    const btn = h('button', { type: 'button', class: 'hist-main', onclick: open, disabled: !r.text },
      r.who ? mark(r.who.kind, r.who.name, 'xs') : mark('user', 'You', 'xs'),
      h('span', { class: 'hist-who' }, r.who ? r.who.name : 'You', r.who?.helper ? h('span', { class: 'hist-helper' }, ` · ${r.who.helper}`) : null),
      h('span', { class: 'hist-verb' }, r.verb),
      textEl,
      h('span', { class: 'hist-tags' },
        r.waiting ? h('span', { class: 'chip chip-sm chip-wait' }, 'Needs a look') : null,
        label ? h('span', { class: 'chip chip-sm hist-tag' }, label) : null),
      h('time', { class: 'hist-time', datetime: r.at }, time(r.at)));
    li.replaceChildren(btn, undo ?? h('span', { class: 'hist-undone' }));
    return li;
  }

  let timer = null;
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { state.q = search.value.trim(); load(); }, 250);
  });
  await load();
  return () => clearTimeout(timer);
}
