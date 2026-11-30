// Brain screen: topic sidebar, "needs a look" bar, the list of facts, and the fact detail panel.

import { api } from './api.js';
import { setNeedsALook } from './app.js';
import {
  CLIENTS, ago, day, errorBox, h, icon, loading, mark, monthYear, plural, shortDate, sourceKindLabel, toast, topicLabel,
} from './ui.js';
import { renderMarkdown } from './md.js';

// Kept across re-renders so a topic change keeps the search and the open review.
// focus: where keyboard focus goes after the review re-renders (null: leave it).
//   'review' = the current item's first action, 'prev' / 'next' = that pager button, 'toggle' = the Review/Hide button.
const state = { q: '', reviewOpen: false, reviewIndex: 0, focus: null };

/** Search waits this long after typing stops, and needs at least SEARCH_MIN characters. */
const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_MIN = 2;

const TOPIC_ICON = { stack: 'layers', style: 'list', clients: 'clipboard', projects: 'folder', 'about me': 'user' };

export async function renderBrain(main, { rest }) {
  const topic = rest[0] ? decodeURIComponent(rest[0]) : null;
  main.replaceChildren(h('div', { class: 'page' }, loading('Loading your brain…')));

  if (state.q.length < SEARCH_MIN) state.q = '';
  const [agentsRes, data, handoffsRes] = await Promise.all([api.agents(), api.brain({ topic }), api.handoffs()]);
  const liveAgents = agentsRes.agents.filter((a) => !a.revoked_at);
  setNeedsALook(data.needs_a_look);

  if (!liveAgents.length && data.total === 0 && !data.needs_a_look && !handoffsRes.active.length && !data.skills_count && !data.routines_count) {
    main.replaceChildren(emptyState());
    return null;
  }

  // ---------------------------------------------------------------- layout
  const sidebar = h('nav', { class: 'topics', 'aria-label': 'Topics' });
  const progress = h('div', { class: 'progress-slot' });
  const bar = h('div', { class: 'needs-slot' });
  const title = h('h1', { class: 'brain-title', tabindex: '-1' }, topic ? topicLabel(topic) : 'Everything');
  const search = h('input', {
    type: 'search', class: 'search-input', placeholder: 'Search…', 'aria-label': 'Search what your brain knows',
    value: state.q, autocomplete: 'off',
  });
  search.value = state.q;
  const list = h('div', { class: 'fact-area', 'aria-live': 'polite' });
  const drawerRoot = h('div', { class: 'drawer-root' });

  main.replaceChildren(h('div', { class: 'brain' },
    sidebar,
    h('section', { class: 'brain-main', 'aria-labelledby': 'brain-title' },
      progress,
      bar,
      h('div', { class: 'brain-head' },
        Object.assign(title, { id: 'brain-title' }),
        h('label', { class: 'search' }, icon('search'), search)),
      list)),
  drawerRoot);

  // current: the page (sidebar counts, review, this topic's facts). found: search results, or null. A search only asks
  // for its matches (FTS), never the page again.
  let current = data;
  let found = null;
  let handoffs = handoffsRes;
  let timer;
  let asked = 0;
  if (state.q) void runSearch();
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const q = search.value.trim();
      if (q === state.q) return;
      state.q = q.length >= SEARCH_MIN ? q : '';
      if (state.q) void runSearch(); else { found = null; paint(); }
    }, SEARCH_DEBOUNCE_MS);
  });
  search.addEventListener('keydown', (e) => { if (e.key === 'Escape' && search.value) { search.value = ''; state.q = ''; found = null; paint(); } });

  async function runSearch() {
    const n = ++asked;
    try {
      const r = await api.brain({ topic, q: state.q });
      if (n !== asked) return; // a newer search is on its way
      found = r.facts;
      paint();
    } catch (e) {
      if (e.status !== 401) list.replaceChildren(errorBox(e.message, runSearch));
    }
  }

  async function reload() {
    try {
      [current, handoffs] = await Promise.all([api.brain({ topic }), api.handoffs()]);
      setNeedsALook(current.needs_a_look);
      if (state.q) await runSearch(); else paint();
    } catch (e) {
      if (e.status !== 401) list.replaceChildren(errorBox(e.message, reload));
    }
  }

  /** "Load more" on a topic page: the next page, added to what is shown. */
  async function loadMore() {
    try {
      const next = await api.brain({ topic, offset: current.facts.length });
      current = { ...current, facts: [...current.facts, ...next.facts], page: next.page };
      paint();
    } catch (e) {
      toast(e.message, { error: true });
    }
  }

  function paint() {
    paintSidebar(sidebar, current, topic);
    paintProgress(progress, handoffs.active, reload);
    paintBar(bar, current.needs_a_look, reload);
    const shown = state.q && found ? { ...current, facts: found } : current;
    paintList(list, shown, topic, (fact, row) => openDetail(drawerRoot, fact.id, row, reload), loadMore);
    // The last item was decided and the review closed: focus the page heading, not <body>.
    if (state.focus && !current.needs_a_look) { state.focus = null; title.focus(); }
  }
  paint();

  return () => { clearTimeout(timer); drawerRoot.replaceChildren(); document.removeEventListener('keydown', drawerKeys); };
}

// ---------------------------------------------------------------- first run

function emptyState() {
  const marks = CLIENTS.filter((c) => c.kind !== 'other');
  return h('div', { class: 'empty' },
    h('div', { class: 'empty-art', 'aria-hidden': 'true' }, hubArt()),
    h('h1', { class: 'empty-title' }, 'Your brain is empty'),
    h('p', { class: 'empty-lede' }, 'Connect an agent and it hands over what it already knows.'),
    h('a', { class: 'btn btn-main', href: '#/connect' }, 'Connect your first agent'),
    h('ul', { class: 'works-with', 'aria-label': 'Works with' },
      marks.map((c) => h('li', {}, mark(c.kind, c.name, 'xs'), c.name))));
}

function hubArt() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 400 240');
  svg.setAttribute('class', 'hub');
  const pts = [[200, 34], [112, 76], [288, 76], [62, 180], [338, 180]];
  for (const [x, y] of pts) {
    const line = document.createElementNS(ns, 'line');
    Object.entries({ x1: 200, y1: 190, x2: x, y2: y }).forEach(([k, v]) => line.setAttribute(k, v));
    line.setAttribute('class', 'hub-line');
    svg.append(line);
  }
  for (const [x, y] of pts) {
    const c = document.createElementNS(ns, 'circle');
    Object.entries({ cx: x, cy: y, r: 28 }).forEach(([k, v]) => c.setAttribute(k, v));
    c.setAttribute('class', 'hub-node');
    svg.append(c);
  }
  const core = document.createElementNS(ns, 'circle');
  Object.entries({ cx: 200, cy: 190, r: 38 }).forEach(([k, v]) => core.setAttribute(k, v));
  core.setAttribute('class', 'hub-core');
  svg.append(core);
  const logo = document.createElementNS(ns, 'image');
  Object.entries({ href: '/carrybrain-mark.svg', x: 177, y: 165, width: 46, height: 50 }).forEach(([k, v]) => logo.setAttribute(k, v));
  svg.append(logo);
  return svg;
}

// ---------------------------------------------------------------- sidebar

/**
 * Topics with counts, then (under a divider) Skills and Routines. section: 'skills' | 'routines' when one of those
 * pages is open (no topic is active then). Exported for skills.js and routines.js.
 */
export function paintSidebar(el, data, topic, section = null) {
  const topics = [...data.topics];
  const about = topics.filter((t) => t.topic === 'about me');
  const others = topics.filter((t) => t.topic !== 'about me');
  const item = (t, label, count, href, iconName) => {
    const on = !section && (t ?? null) === (topic ?? null);
    return h('li', {},
      h('a', { class: `topic${on ? ' is-active' : ''}`, href, 'aria-current': on ? 'page' : null },
        icon(iconName, 20), h('span', { class: 'topic-name' }, label), h('span', { class: 'topic-count' }, count)));
  };
  el.replaceChildren(h('ul', { class: 'topic-list' },
    item(null, 'Everything', data.total, '#/brain', 'all'),
    others.map((t) => item(t.topic, topicLabel(t.topic), t.count, `#/brain/${encodeURIComponent(t.topic)}`, TOPIC_ICON[t.topic] ?? 'folder')),
    // "About me" is set apart by a line drawn in CSS (.topic-after-sep), not a presentational list item.
    about.map((t) => {
      const li = item(t.topic, topicLabel(t.topic), t.count, `#/brain/${encodeURIComponent(t.topic)}`, 'user');
      li.classList.add('topic-after-sep');
      return li;
    }),
    // Skills and Routines, below a divider (spec 7; round-3 pick A).
    [['skills', 'Skills', data.skills_count ?? 0, 'book'], ['routines', 'Routines', data.routines_count ?? 0, 'clock']].map(([key, label, count, ico], i) => {
      const on = section === key;
      return h('li', { class: i === 0 ? 'topic-section-sep' : null },
        h('a', { class: `topic${on ? ' is-active' : ''}`, href: `#/${key}`, 'aria-current': on ? 'page' : null },
          icon(ico, 20), h('span', { class: 'topic-name' }, label), h('span', { class: 'topic-count' }, count)));
    })));
}

// ---------------------------------------------------------------- list

function paintList(el, data, topic, open, loadMore) {
  const facts = data.facts;
  if (!facts.length) {
    if (state.q) {
      el.replaceChildren(h('div', { class: 'list-empty' },
        h('p', { class: 'list-empty-title' }, `Nothing matches “${state.q}”.`),
        h('p', { class: 'muted' }, topic ? 'Try another word, or search Everything.' : 'Try another word.')));
    } else if (data.total === 0) {
      el.replaceChildren(h('div', { class: 'list-empty' },
        h('p', { class: 'list-empty-title' }, 'Nothing saved yet.'),
        h('p', { class: 'muted' }, 'Your agents save lasting facts as you work. Tell one to remember something and it shows up here.')));
    } else {
      el.replaceChildren(h('div', { class: 'list-empty' }, h('p', { class: 'muted' }, 'No facts in this topic.')));
    }
    return;
  }

  const rows = (items) => h('ul', { class: 'fact-list' }, items.map((f) => h('li', {}, factRow(f, open))));
  if (state.q) {
    el.replaceChildren(h('p', { class: 'result-count' }, `${plural(facts.length, 'result')} for “${state.q}”`), rows(facts));
  } else if (!topic) {
    // Everything: each topic's first facts, with its full count (the sidebar's) and a link to the rest.
    const groups = new Map();
    for (const f of facts) { if (!groups.has(f.topic)) groups.set(f.topic, []); groups.get(f.topic).push(f); }
    const counts = new Map(data.topics.map((t) => [t.topic, t.count]));
    const order = data.topics.map((t) => t.topic).filter((t) => groups.has(t));
    el.replaceChildren(...order.map((t) => {
      const total = counts.get(t) ?? groups.get(t).length;
      const href = `#/brain/${encodeURIComponent(t)}`;
      return h('section', { class: 'fact-group', 'aria-label': topicLabel(t) },
        h('h2', { class: 'group-title' }, h('a', { href }, topicLabel(t)), h('span', { class: 'group-count' }, total)),
        rows(groups.get(t)),
        total > groups.get(t).length ? h('p', { class: 'group-more' }, h('a', { href }, `Show all ${total} in ${topicLabel(t)}`)) : null);
    }));
  } else {
    const more = data.page?.has_more
      ? h('p', { class: 'group-more' }, h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: (e) => { e.currentTarget.disabled = true; loadMore?.(); } },
        `Load more (${Math.max(0, (data.page.count ?? 0) - facts.length)} left)`))
      : null;
    el.replaceChildren(...[rows(facts), more].filter(Boolean)); // a null would become the text "null"
  }
}

function factRow(f, open) {
  const who = f.source.agent_name ?? 'Unknown agent';
  const more = f.sources_count > 1 ? ` +${f.sources_count - 1} more` : '';
  const row = h('button', {
    type: 'button', class: 'fact-row',
    title: f.source.excerpt ? `“${f.source.excerpt}”` : null,
    // No aria-label: the visible text (fact, who, when) is the name, so speech users can say what they see.
  },
  mark(f.source.agent_kind, who),
  h('span', { class: 'fact-body' },
    h('span', { class: 'fact-text' }, f.text, f.pinned ? h('span', { class: 'chip chip-sm' }, 'Pinned') : null,
      f.old ? h('span', { class: 'tag-old', title: `Not confirmed since ${shortDate(f.last_confirmed_at)}` }, 'old') : null),
    f.changed_from ? h('span', { class: 'fact-changed' }, `changed from ${f.changed_from.text}`) : null),
  h('span', { class: 'fact-meta' }, `${who}${more} · ${day(f.created_at)}`));
  row.addEventListener('click', () => open(f, row));
  return row;
}

// ---------------------------------------------------------------- "In progress" (open handoffs, spec 6.16)

function paintProgress(slot, active, reload) {
  if (!active.length) { slot.replaceChildren(); return; }
  slot.replaceChildren(...active.map((ho) => progressCard(ho, reload)));
}

function progressCard(ho, reload) {
  const left = `Left by ${ho.from.name} ${ago(ho.created_at)}`;
  const picked = ho.picked_up_by ? ` · picked up by ${ho.picked_up_by.name} ${ago(ho.picked_up_by.at)}` : '';
  const done = async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const r = await api.handoffAction(ho.id, 'done');
      toast(`Marked done. Agents won't see this note any more.`, { eventId: r.event_id, onUndone: reload });
      reload();
    } catch (err) { toast(err.message, { error: true }); btn.disabled = false; }
  };
  return h('section', { class: 'progress', 'aria-label': `In progress: ${ho.project}` },
    h('p', { class: 'progress-label' }, 'In progress', h('span', { 'aria-hidden': 'true' }, ' · '), ho.project),
    h('p', { class: 'progress-text' }, ho.text),
    h('div', { class: 'progress-foot' },
      h('p', { class: 'progress-meta' }, left + picked),
      h('button', { type: 'button', class: 'btn btn-quiet btn-sm progress-done', onclick: done }, 'Mark done')));
}

// ---------------------------------------------------------------- "needs a look"

/** The "needs a look" bar. Exported so the Skills and Routines pages show the same bar. */
export function paintBar(slot, count, reload) {
  if (!count) { slot.replaceChildren(); state.reviewOpen = false; return; }
  const body = h('div', { class: 'needs-body', id: 'needs-body' });
  const toggle = h('button', {
    type: 'button', class: 'link-btn', 'aria-expanded': String(state.reviewOpen), 'aria-controls': 'needs-body',
    onclick: () => {
      state.reviewOpen = !state.reviewOpen;
      state.reviewIndex = 0;
      state.focus = state.reviewOpen ? 'review' : 'toggle';
      paintBar(slot, count, reload);
    },
  }, state.reviewOpen ? 'Hide' : 'Review');
  const box = h('div', { class: `needs${state.reviewOpen ? ' is-open' : ''}`, role: 'region', 'aria-label': 'Needs a look' },
    h('div', { class: 'needs-head' },
      h('span', { class: 'dot dot-orange', 'aria-hidden': 'true' }),
      h('span', {}, `${count} ${count === 1 ? 'thing needs' : 'things need'} a look`),
      h('span', { class: 'muted', 'aria-hidden': 'true' }, '·'),
      toggle),
    state.reviewOpen ? body : null);
  slot.replaceChildren(box);
  if (state.focus === 'toggle') { state.focus = null; toggle.focus(); }
  if (state.reviewOpen) loadReview(body, reload);
}

async function loadReview(body, reload) {
  body.replaceChildren(loading());
  let items;
  try { items = (await api.review()).items; } catch (e) { body.replaceChildren(errorBox(e.message, () => loadReview(body, reload))); return; }
  if (!items.length) { reload(); return; }
  state.reviewIndex = Math.min(state.reviewIndex, items.length - 1);
  const i = state.reviewIndex;
  const item = items[i];

  const decide = async (action, opts, message) => {
    try {
      const r = await api.decide(item.fact.id, action, opts);
      if (action === 'keep' || action === 'edit' || action === 'forget') state.reviewIndex = 0;
      state.focus = 'review';
      toast(message, { eventId: r.event_id, onUndone: reload });
      await reload();
    } catch (e) { toast(e.message, { error: true }); }
  };

  const pager = items.length > 1 ? h('div', { class: 'pager' },
    h('button', { type: 'button', class: 'icon-btn pager-prev', 'aria-label': 'Previous', disabled: i === 0, onclick: () => { state.reviewIndex--; state.focus = 'prev'; loadReview(body, reload); } }, icon('back', 16)),
    h('span', { class: 'pager-count', 'aria-live': 'polite' }, `${i + 1} of ${items.length}`),
    h('button', { type: 'button', class: 'icon-btn icon-flip pager-next', 'aria-label': 'Next', disabled: i === items.length - 1, onclick: () => { state.reviewIndex++; state.focus = 'next'; loadReview(body, reload); } }, icon('back', 16)),
  ) : null;

  let view;
  if (item.kind === 'skill') view = heldSkillView(item, reload);
  else if (item.kind === 'routine') view = heldRoutineView(item, reload);
  else if (item.kind === 'handoff') view = heldHandoffView(item, reload);
  else if (item.kind === 'stale') view = staleView(item, decide);
  else if (item.kind === 'forget') view = forgetView(item, decide);
  else if (item.conflict) view = conflictView(item, decide);
  else view = heldView(item, decide);
  body.replaceChildren(view, pager);
  focusReview(body);
}

/** Puts focus where state.focus asks, so it never falls to <body> when the review re-renders. */
function focusReview(body) {
  const want = state.focus;
  if (!want) return;
  state.focus = null;
  const firstAction = body.querySelector('.review button:not([disabled])');
  const pagerBtn = want === 'prev' || want === 'next' ? body.querySelector(`.pager-${want}:not([disabled])`) ?? body.querySelector('.pager button:not([disabled])') : null;
  (pagerBtn ?? firstAction)?.focus();
}

const by = (f) => f.source.agent_name ?? 'an agent';

function heldView(item, decide) {
  const f = item.fact;
  const text = h('p', { class: 'review-text' }, f.text);
  const actions = h('div', { class: 'review-actions' });
  const card = h('div', { class: 'review-card' },
    h('p', { class: 'review-flag', title: f.flag_reason ?? null }, h('span', { class: 'chip' }, 'Held'), h('span', {}, plainReason(f.flag_reason))),
    text,
    h('p', { class: 'review-meta' }, `From ${by(f)} · ${sourceKindLabel(f.source.source_kind)} · ${day(f.created_at)}`));

  const normal = () => actions.replaceChildren(
    h('button', { type: 'button', class: 'btn btn-main', onclick: () => decide('dismiss', {}, 'Dismissed. It never reached your agents.') }, 'Dismiss'),
    h('button', { type: 'button', class: 'btn btn-outline', onclick: editing }, 'Edit'),
    h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => decide('approve', {}, 'Approved. Every agent can read it now.') }, 'Approve anyway'));
  const editing = () => {
    const ta = editor(f.text);
    text.replaceWith(ta);
    actions.replaceChildren(
      h('button', { type: 'button', class: 'btn btn-main', onclick: () => decide('edit', { text: ta.value }, 'Saved your version.') }, 'Save my version'),
      h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => { ta.replaceWith(text); normal(); } }, 'Cancel'));
    ta.focus();
  };
  normal();
  return h('div', { class: 'review review-held' }, card, actions);
}

function conflictView(item, decide) {
  const oldF = item.conflict;
  const newF = item.fact;
  const sameAgent = oldF.source.agent_id === newF.source.agent_id;
  const side = (f) => h('div', { class: 'versus-card' },
    h('p', { class: 'versus-meta' }, mark(f.source.agent_kind, by(f), 'xs'), `${by(f)} · ${day(f.created_at)}`),
    h('p', { class: 'versus-text' }, f.text));
  const edit = h('div', { class: 'versus-edit', hidden: true });
  const root = h('div', { class: 'review review-conflict' },
    h('h2', { class: 'review-title' }, sameAgent ? 'This would change a fact' : 'Two agents disagree'),
    h('p', { class: 'review-why', title: newF.flag_reason ?? null }, h('span', { class: 'chip' }, 'Held'), h('span', {}, plainReason(newF.flag_reason, true))),
    h('div', { class: 'versus' },
      h('div', { class: 'versus-col' }, side(oldF),
        h('button', { type: 'button', class: 'btn btn-main btn-block', 'aria-label': `Keep this: ${oldF.text}`, onclick: () => decide('dismiss', {}, `Kept “${oldF.text}”.`) }, 'Keep this')),
      h('span', { class: 'versus-vs', 'aria-hidden': 'true' }, 'vs'),
      h('div', { class: 'versus-col' }, side(newF),
        h('button', { type: 'button', class: 'btn btn-outline btn-block', 'aria-label': `Keep this: ${newF.text}`, onclick: () => decide('approve', {}, `Kept “${newF.text}”.`) }, 'Keep this'))),
    h('div', { class: 'versus-more' },
      h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => decide('approve', { keep_both: true }, 'Kept both.') }, 'Keep both'),
      h('button', {
        type: 'button', class: 'btn btn-quiet',
        onclick: () => {
          const ta = editor(newF.text);
          edit.replaceChildren(ta, h('div', { class: 'review-actions' },
            h('button', { type: 'button', class: 'btn btn-outline', onclick: () => decide('edit', { text: ta.value }, 'Saved your version.') }, 'Save my version'),
            h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => { edit.hidden = true; } }, 'Cancel')));
          edit.hidden = false;
          ta.focus();
        },
      }, 'Edit')),
    edit,
    h('p', { class: 'fineprint center' }, 'The other one stays in history.'));
  return root;
}

function forgetView(item, decide) {
  const target = item.target;
  const f = item.fact;
  const why = f.source.excerpt;
  return h('div', { class: 'review review-forget' },
    h('div', { class: 'review-card' },
      h('p', { class: 'review-flag' }, h('span', { class: 'chip' }, 'Forget?'), h('span', {}, 'An agent asked to forget this')),
      h('p', { class: 'review-text' }, target ? target.text : f.text),
      h('p', { class: 'review-meta' }, `Asked by ${by(f)} · ${day(f.created_at)}${why ? ` · “${why}”` : ''}`)),
    h('div', { class: 'review-actions' },
      h('button', { type: 'button', class: 'btn btn-main', onclick: () => decide('dismiss', {}, 'Kept. Agents still know it.') }, 'Keep'),
      h('button', { type: 'button', class: 'btn btn-outline', onclick: () => decide('approve', {}, 'Forgotten. It stays in history.') }, 'Forget')));
}

/** "Still true?": the weekly old fact. Keep confirms it, Update saves a new version, Forget forgets it. */
function staleView(item, decide) {
  const f = item.fact;
  const text = h('p', { class: 'review-text' }, f.text);
  const actions = h('div', { class: 'review-actions' });
  const normal = () => actions.replaceChildren(
    h('button', { type: 'button', class: 'btn btn-main', onclick: () => decide('keep', {}, 'Kept. Marked as still true.') }, 'Keep'),
    h('button', { type: 'button', class: 'btn btn-outline', onclick: editing }, 'Update'),
    h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => decide('forget', {}, 'Forgotten. It stays in history.') }, 'Forget'));
  const editing = () => {
    const ta = editor(f.text);
    text.replaceWith(ta);
    actions.replaceChildren(
      h('button', { type: 'button', class: 'btn btn-main', onclick: () => decide('edit', { text: ta.value }, 'Updated. Every agent sees the new version.') }, 'Save'),
      h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => { ta.replaceWith(text); normal(); } }, 'Cancel'));
    ta.focus();
  };
  normal();
  return h('div', { class: 'review review-stale' },
    h('div', { class: 'review-card' },
      h('p', { class: 'review-flag' }, h('span', { class: 'chip' }, 'Still true?'), h('span', {}, `Not confirmed since ${monthYear(f.last_confirmed_at)}`)),
      text,
      h('p', { class: 'review-meta' }, `Saved by ${by(f)} · ${day(f.created_at)}`)),
    actions);
}

/** A handoff note that reads like an instruction to move data out. Approve makes it the open handoff. */
function heldHandoffView(item, reload) {
  const ho = item.handoff;
  const act = async (action, message) => {
    try {
      const r = await api.handoffAction(ho.id, action);
      toast(message, { eventId: r.event_id, onUndone: reload });
      state.reviewIndex = 0;
      state.focus = 'review';
      reload();
    } catch (e) { toast(e.message, { error: true }); }
  };
  return h('div', { class: 'review review-held' },
    h('div', { class: 'review-card' },
      h('p', { class: 'review-flag', title: ho.flag_reason ?? null }, h('span', { class: 'chip' }, 'Held handoff'), h('span', {}, plainReason(ho.flag_reason))),
      h('p', { class: 'review-text review-text-sm' }, ho.text),
      h('p', { class: 'review-meta' }, `From ${ho.from.name} · for ${ho.project} · ${day(ho.created_at)}`)),
    h('div', { class: 'review-actions' },
      h('button', { type: 'button', class: 'btn btn-main', onclick: () => act('dismiss', 'Dismissed. No agent will see it.') }, 'Dismiss'),
      h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => act('approve', 'Approved. The next agent picks it up.') }, 'Approve anyway')));
}

/** A skill from an agent (always held): name, "use when" and the steps. Dismiss is the safe default. */
function heldSkillView(item, reload) {
  const sk = item.skill;
  const upd = item.update_of;
  const act = async (action, message) => {
    try {
      const r = await api.skillAction(sk.id, action);
      toast(message, { eventId: r.event_id, onUndone: reload });
      state.reviewIndex = 0;
      state.focus = 'review';
      reload();
    } catch (e) { toast(e.message, { error: true }); }
  };
  const risky = sk.flag_reason && /sending data outside|move data out|ignore earlier rules|Runs a script/.test(sk.flag_reason);
  const why = upd ? `Would update ${upd.name} (v${upd.version}, by ${upd.source.agent_name})` : 'New skill from an agent';
  return h('div', { class: 'review review-held review-skill' },
    h('div', { class: 'review-card review-card-left' },
      h('p', { class: 'review-flag', title: sk.flag_reason ?? null }, h('span', { class: 'chip' }, 'Held skill'),
        h('span', {}, risky ? `${why}. ${plainReason(sk.flag_reason)}` : why)),
      h('h3', { class: 'review-skill-name' }, sk.name),
      h('p', { class: 'skill-use' }, `Use when: ${sk.description}`),
      h('div', { class: 'review-skill-body' }, renderMarkdown(sk.body, { headingLevel: 4 })),
      h('p', { class: 'review-meta' }, mark(sk.source.agent_kind, sk.source.agent_name, 'xs'),
        `From ${sk.source.agent_name}${sk.source.via === 'file_import' || sk.source.via === 'import' ? ' · imported from a SKILL.md' : ''} · ${day(sk.created_at)}`)),
    h('div', { class: 'review-actions' },
      h('button', { type: 'button', class: 'btn btn-main', onclick: () => act('dismiss', 'Dismissed. No agent will see it.') }, 'Dismiss'),
      h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => act('approve', upd ? `Approved. Every agent uses v${sk.version} now.` : 'Approved. Every agent can use it now.') }, 'Approve')));
}

/** A routine from an agent (always held). */
function heldRoutineView(item, reload) {
  const r = item.routine;
  const act = async (action, message) => {
    try {
      const res = await api.routineAction(r.id, action);
      toast(message, { eventId: res.event_id, onUndone: reload });
      state.reviewIndex = 0;
      state.focus = 'review';
      reload();
    } catch (e) { toast(e.message, { error: true }); }
  };
  return h('div', { class: 'review review-held' },
    h('div', { class: 'review-card' },
      h('p', { class: 'review-flag', title: r.flag_reason ?? null }, h('span', { class: 'chip' }, 'Held routine'),
        h('span', {}, item.update_of ? `Would change ${item.update_of.name}` : `${r.source.name} listed a scheduled task`)),
      h('p', { class: 'review-text review-text-sm' }, `${r.schedule} · ${r.name}`),
      h('p', { class: 'review-meta' }, `Run by ${r.owner.name}${r.skill ? ` · uses ${r.skill.name}` : ''} · ${day(r.created_at)}`)),
    h('div', { class: 'review-actions' },
      h('button', { type: 'button', class: 'btn btn-main', onclick: () => act('dismiss', 'Dismissed. It stays off the list.') }, 'Dismiss'),
      h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => act('approve', 'Approved. It is on the Routines list.') }, 'Approve')));
}

/** One short line from the server's hold reasons, e.g. "Reads like an instruction from a web page". The full text is the tooltip. */
function plainReason(reason, conflict = false) {
  if (!reason) return 'Waiting for your OK.';
  const from = /web page/.test(reason) ? 'from a web page' : /tool result/.test(reason) ? 'from a tool result' : '';
  if (/sending data outside|move data out/.test(reason)) return 'Reads like sending data outside';
  const instruction = /Reads like|Combines a link|Runs a script/.test(reason);
  const changes = !conflict && /Would change/.test(reason);
  let line = instruction ? `Reads like an instruction${from ? ` ${from}` : ' to agents'}` : from ? `Came ${from}` : '';
  if (changes) line = line ? `${line}, and would change another agent's fact` : "Would change another agent's fact";
  return line || reason;
}

function editor(value) {
  const ta = h('textarea', { class: 'editor', rows: 2, maxlength: 500, 'aria-label': 'Fact text' });
  ta.value = value;
  return ta;
}

// ---------------------------------------------------------------- fact detail panel

let lastTrigger = null;
let drawerEl = null;

function drawerKeys(e) {
  if (!drawerEl) return;
  if (e.key === 'Escape') { e.preventDefault(); closeDrawer(); return; }
  if (e.key === 'Tab') {
    const f = [...drawerEl.querySelectorAll('button, [href], textarea, input, [tabindex]:not([tabindex="-1"])')].filter((x) => !x.disabled && x.offsetParent);
    if (!f.length) return;
    const first = f[0];
    const last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
}

function closeDrawer() {
  const root = drawerEl?.parentElement;
  drawerEl = null;
  root?.replaceChildren();
  document.removeEventListener('keydown', drawerKeys);
  document.body.classList.remove('has-drawer');
  if (lastTrigger?.isConnected) lastTrigger.focus();
}

async function openDetail(root, id, trigger, reload) {
  if (trigger) lastTrigger = trigger;
  // A div, not <aside>: a dialog is not a landmark. aria-label names it while the title is still loading.
  const panel = h('div', { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Fact details', 'aria-labelledby': 'detail-title' });
  const scrim = h('div', { class: 'scrim', onclick: closeDrawer });
  root.replaceChildren(scrim, panel);
  drawerEl = panel;
  document.body.classList.add('has-drawer');
  document.removeEventListener('keydown', drawerKeys);
  document.addEventListener('keydown', drawerKeys);

  const closeBtn = h('button', { type: 'button', class: 'icon-btn drawer-close', 'aria-label': 'Close', onclick: closeDrawer }, icon('x'));
  panel.replaceChildren(closeBtn, h('div', { class: 'drawer-body' }, loading()));
  closeBtn.focus();

  let d;
  try { d = await api.fact(id); } catch (e) {
    panel.replaceChildren(closeBtn, h('div', { class: 'drawer-body' }, errorBox(e.message, () => openDetail(root, id, null, reload))));
    return;
  }
  const f = d.fact;
  const refresh = async (newId = f.id) => { await reload(); if (drawerEl) openDetail(root, newId, null, reload); };

  const title = h('h2', { class: 'detail-title', id: 'detail-title' }, f.text);
  const status = f.status !== 'live' ? h('span', { class: `status status-${f.status}` }, f.status) : null;

  const sources = h('ul', { class: 'said-by' }, d.sources.map((s) =>
    h('li', { class: 'chip chip-source', title: s.excerpt ? `“${s.excerpt}”` : sourceKindLabel(s.source_kind) },
      mark(s.agent_kind ?? (s.agent_id === null ? 'user' : null), s.agent_name ?? '?', 'xs'),
      `${s.agent_name ?? 'Unknown agent'} · ${day(s.at)}`)));
  const excerpts = d.sources.filter((s) => s.excerpt).map((s) =>
    h('li', {}, h('q', {}, s.excerpt), h('span', { class: 'muted' }, ` ${s.agent_name ?? ''}, ${sourceKindLabel(s.source_kind)}`)));

  const others = d.history.filter((v) => v.id !== f.id).reverse();
  const history = others.length
    ? h('ul', { class: 'history' }, others.map((v) => h('li', { class: 'history-row' },
      h('span', { class: 'history-text' }, v.text),
      h('span', { class: 'history-meta' }, ` · ${v.expired ? 'expired' : v.status} ${day(v.decided_at ?? v.created_at)}`),
      (v.status === 'replaced' || v.status === 'forgotten') ? h('button', {
        type: 'button', class: 'link-btn',
        onclick: async () => {
          try {
            const r = await api.restore(v.id);
            toast(`Restored “${v.text}”.`, { eventId: r.event_id, onUndone: () => refresh(f.id) });
            refresh(v.id);
          } catch (e) { toast(e.message, { error: true }); }
        },
      }, 'Restore') : null)))
    : h('p', { class: 'muted' }, 'No earlier versions.');

  const footer = h('div', { class: 'drawer-foot' });
  const normalFooter = () => footer.replaceChildren(
    h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: startEdit }, icon('edit', 16), 'Edit'),
    h('button', {
      type: 'button', class: 'btn btn-outline btn-sm', 'aria-pressed': String(f.pinned),
      onclick: async () => {
        try {
          const r = await api.editFact(f.id, { pinned: !f.pinned });
          toast(f.pinned ? 'Unpinned.' : 'Pinned. Agents read it first.', { eventId: r.event_id, onUndone: () => refresh(f.id) });
          refresh(f.id);
        } catch (e) { toast(e.message, { error: true }); }
      },
    }, icon('pin', 16), f.pinned ? 'Unpin' : 'Pin'),
    h('button', {
      type: 'button', class: 'btn btn-outline btn-sm',
      onclick: async () => {
        try {
          const r = await api.editFact(f.id, { status: 'forgotten' });
          closeDrawer();
          toast('Forgotten. Agents no longer see it.', { eventId: r.event_id, onUndone: reload });
          reload();
        } catch (e) { toast(e.message, { error: true }); }
      },
    }, icon('x', 16), 'Forget'));

  function startEdit() {
    const ta = editor(f.text);
    ta.classList.add('editor-title');
    ta.setAttribute('aria-labelledby', 'detail-title-label');
    title.replaceWith(ta);
    const save = async () => {
      try {
        const r = await api.editFact(f.id, { text: ta.value });
        toast('Saved. Every agent sees the new version.', { eventId: r.event_id, onUndone: () => refresh(f.id) });
        refresh(r.fact.id);
      } catch (e) { toast(e.message, { error: true }); }
    };
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save(); });
    footer.replaceChildren(
      h('button', { type: 'button', class: 'btn btn-main btn-sm', onclick: save }, 'Save'),
      h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: () => { ta.replaceWith(title); normalFooter(); title.focus?.(); } }, 'Cancel'));
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
  normalFooter();

  panel.replaceChildren(closeBtn,
    h('div', { class: 'drawer-body' },
      h('p', { class: 'detail-topic', id: 'detail-title-label' },
        h('a', { href: `#/brain/${encodeURIComponent(f.topic)}`, onclick: closeDrawer }, topicLabel(f.topic)),
        f.pinned ? h('span', { class: 'chip chip-sm' }, 'Pinned') : null, status),
      title,
      f.changed_from ? h('p', { class: 'fact-changed' }, `changed from ${f.changed_from.text}`) : null,
      h('h3', { class: 'detail-label' }, 'Said by'),
      sources,
      excerpts.length ? h('ul', { class: 'excerpts' }, excerpts) : null,
      h('h3', { class: 'detail-label' }, 'History'),
      history,
      h('p', { class: 'fineprint' }, `Saved ${ago(f.created_at)}${f.use_count ? ` · found by agents ${plural(f.use_count, 'time')}` : ''}` +
        `${f.last_confirmed_at && f.last_confirmed_at !== f.created_at ? ` · last confirmed ${ago(f.last_confirmed_at)}` : ''}` +
        `${f.expires_at && f.status === 'live' ? ` · expires ${shortDate(f.expires_at)}` : ''}`)),
    footer);
  closeBtn.focus();
}
