// Brain screen (round 16, spec 7.8; picks A + C, B as a toggle): the to-do line, the portrait card, the area tiles,
// then the brain as one document (exactly what agents read at the start of a session) or as a map. Topic pages (and
// Decisions, Lessons) list their facts by importance, a page at a time. No topic sidebar: the tiles, the document's
// headings and the map lead to every topic; Skills and Routines keep theirs (paintSidebar, below).

import { api } from './api.js';
import { rerender, setNeedsALook } from './app.js';
import { TRY_PROMPT, isEmpty, renderFirstRun, showFirstRun, tryItVisible } from './firstrun.js';
import { copyButton } from './connect.js';
import { LIVE_POLL_MS, NEW_FOR_MS, newlySaved, paintLive } from './live.js';
import { handoverRow, todoText } from './handover.js';
import { focusSince, kindLabel, sideCount, whyLine } from './profile.js';
import {
  PORTRAIT_MAX, PORTRAIT_PROMPT, TOPIC_PAGE, areaIcon, areaLabel, areaTiles, budgetLine, documentSections, portraitLine, readView, writeView,
} from './brainview.js';
import { paintMap } from './brainmap.js';
import {
  ago, day, errorBox, h, icon, loading, mark, plural, shortDate, sourceKindLabel, toast, topicLabel,
} from './ui.js';
import { editor, forgetReviewRow, paintNeeds, reviewRow, setTodoOpen, singleActions, takeReviewFocus, todoOpen } from './review.js';

// Kept across re-renders of the same page; opening another topic clears it, so a topic never looks empty because an
// old search still filters it. ("Needs a look" keeps its own, in review.js.)
const state = { q: '', topic: null };

/** Search waits this long after typing stops, and needs at least SEARCH_MIN characters. */
const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_MIN = 2;

/** fact id -> until (ms): facts an agent saved while the page was open, shown with a small orange dot (Live card). */
const fresh = new Map();
/** Facts of a new agent's handover not yet marked seen (spec 7.4): their dot stays until "Looks good" or the review. */
let unseen = new Set();

/** New: saved while the page was open (for NEW_FOR_MS), or part of a handover not yet seen. */
const isNewFact = (f) => (fresh.get(f.id) ?? 0) > Date.now() || unseen.has(f.id);

/** Round 13 (pick A): the only mark a new fact gets. Its words are for screen readers. */
const newDot = () => h('span', { class: 'new-dot' }, h('span', { class: 'sr-only' }, 'New: '));

let clampSeq = 0;
/**
 * A fact row in a list item with a quiet "more" after it: long text is cut at two lines, and "more" shows all of it
 * with its source chip (round 13). always: "more" even when nothing is cut.
 */
function clampItem(row, always) {
  const text = row.querySelector('.clamp');
  text.id = `fact-text-${++clampSeq}`;
  const li = h('li', { class: 'clamp-item' }, row);
  const more = h('button', {
    type: 'button', class: 'more-btn', 'aria-expanded': 'false', 'aria-describedby': text.id,
    onclick: () => {
      const open = li.classList.toggle('is-open');
      more.setAttribute('aria-expanded', String(open));
      more.textContent = open ? 'less' : 'more';
    },
  }, 'more');
  li.append(more);
  // Only measurable once drawn: a row whose text fits gets no "more" (unless always).
  if (!always) requestAnimationFrame(() => { if (text.scrollHeight <= text.clientHeight + 1) more.hidden = true; });
  return li;
}

const TOPIC_ICON = { stack: 'layers', style: 'list', clients: 'clipboard', projects: 'folder', 'about me': 'user' };
/** The document's heading (round 16, pick C). */
const DOC_TITLE = 'Your brain';

/** The remembered Document | Map choice (per browser; private mode keeps it for the page only). */
let viewMem = null;
const storage = () => { try { return window.localStorage; } catch { return null; } };
const currentView = () => viewMem ?? readView(storage());

export async function renderBrain(main, { rest, screen }) {
  // #/decisions and #/lessons are pages like a topic's (round 16: the tiles and the document's headings lead there).
  const kind = screen === 'decisions' ? 'decision' : screen === 'lessons' ? 'lesson' : null;
  const topic = !kind && rest[0] ? decodeURIComponent(rest[0]) : null;
  const sub = topic ?? kind;
  main.replaceChildren(h('div', { class: 'page' }, loading('Loading your brain…')));

  if (state.q.length < SEARCH_MIN || sub !== state.topic) state.q = '';
  state.topic = sub;
  const [agentsRes, data, handoffsRes, activityRes, handoverRes, docRes] = await Promise.all([api.agents(),
    sub ? api.brain({ topic, kind, limit: TOPIC_PAGE }) : api.brain({ lean: true }), api.handoffs(),
    api.activity().catch(() => ({ events: [] })), api.handover().catch(() => ({ handover: null })),
    sub ? null : api.brainDocument().catch(() => null)]);
  setNeedsALook(data.needs_a_look);

  // First run (round-11 pick 2B): only while the brain is empty. Once an agent saved something, the Brain page shows
  // (with a one-time "Try it" line), so nobody waits on a setup screen that never ends.
  if (!sub && showFirstRun({ empty: isEmpty(data, handoffsRes) })) {
    return renderFirstRun(main, { agentsRes, data, onNeeds: setNeedsALook, onDone: rerender });
  }

  // ---------------------------------------------------------------- layout
  const trySlot = h('div', { class: 'try-slot' });
  // Round 15: one to-do line for everything that waits (Needs a look and a new agent's handover), folded by default.
  // Round 16: it stays above the portrait.
  const todoSlot = h('div', { class: 'todo-slot' });
  const liveSlot = h('div', { class: 'live-slot' });
  const progress = h('div', { class: 'progress-slot' });
  const portraitSlot = h('div', { class: 'portrait-slot' });
  const tilesSlot = h('div', { class: 'tiles-slot' });
  const mergeSlot = h('div', { class: 'merge-slot' });
  const budgetSlot = h('div', { class: 'budget-slot' });
  const toggleSlot = h('div', { class: 'view-toggle-slot' });
  const titleText = kind === 'decision' ? 'Decisions' : kind === 'lesson' ? 'Lessons' : topic ? areaLabel(topic) : DOC_TITLE;
  const title = h('h1', { class: `brain-title${sub ? '' : ' brain-title-doc'}`, tabindex: '-1', id: 'brain-title' }, titleText);
  const subtitle = h('p', { class: 'brain-sub' });
  const search = h('input', {
    type: 'search', class: 'search-input', placeholder: sub ? `Search ${titleText}…` : 'Ask your brain…', 'aria-label': sub ? `Search ${titleText}` : 'Search what your brain knows',
    value: state.q, autocomplete: 'off',
  });
  search.value = state.q;
  // On the map the panel's "Ask your brain…" is the search, so the heading's box steps aside.
  const searchBox = h('label', { class: 'search' }, icon('search'), search);
  const list = h('div', { class: 'fact-area', 'aria-live': 'polite' });
  const drawerRoot = h('div', { class: 'drawer-root' });

  main.replaceChildren(h('div', { class: `brain brain-r16${sub ? ' brain-sub-page' : ''}` },
    h('section', { class: 'brain-main', 'aria-labelledby': 'brain-title' },
      sub ? h('a', { class: 'back-link', href: '#/brain' }, icon('back', 16), 'Your brain') : null,
      trySlot,
      todoSlot,
      progress,
      portraitSlot,
      tilesSlot,
      mergeSlot,
      h('div', { class: 'brain-head' },
        h('div', { class: 'brain-head-text' }, title, subtitle, liveSlot),
        h('div', { class: 'brain-tools' }, toggleSlot, searchBox)),
      budgetSlot,
      list)),
  drawerRoot);

  // current: the page (counts, review, this topic's facts). doc: the document (Everything). found: search results, or
  // null. A search only asks for its matches (FTS), never the page again.
  let current = data;
  let doc = docRes;
  let found = null;
  let handoffs = handoffsRes;
  let handover = handoverRes.handover;
  let agents = agentsRes;
  let view = currentView();
  // The "Try it" line shows until any agent has read the brain (round 15).
  const tryShow = tryItVisible(agentsRes);
  // An agent's focus suggestion that waits: the focus line asks it (not a second row in Needs a look).
  let pendingFocus = null;
  let timer;
  let asked = 0;
  if (state.q) void runSearch();
  await loadPendingFocus();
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

  async function loadPendingFocus() {
    if (sub || !current.needs_a_look) { pendingFocus = null; return; }
    try {
      pendingFocus = (await api.review()).items.find((it) => it.kind === 'focus') ?? null;
    } catch { pendingFocus = null; } // the to-do line still offers the review
  }

  async function reload() {
    try {
      let ho;
      [current, handoffs, ho, doc, agents] = await Promise.all([
        sub ? api.brain({ topic, kind, limit: Math.max(TOPIC_PAGE, current.facts.length) }) : api.brain({ lean: true }),
        api.handoffs(), api.handover().catch(() => ({ handover })), sub ? null : api.brainDocument().catch(() => doc), api.agents().catch(() => agents)]);
      handover = ho.handover;
      await loadPendingFocus();
      setNeedsALook(current.needs_a_look);
      if (state.q) await runSearch(); else paint();
    } catch (e) {
      if (e.status !== 401) list.replaceChildren(errorBox(e.message, reload));
    }
  }

  /** "Load more" on a topic page: the next page, added to what is shown. */
  async function loadMore() {
    try {
      const next = await api.brain({ topic, kind, offset: current.facts.length, limit: TOPIC_PAGE });
      current = { ...current, facts: [...current.facts, ...next.facts], page: next.page };
      paint();
    } catch (e) {
      toast(e.message, { error: true });
    }
  }

  const setView = (v) => {
    view = v;
    viewMem = v;
    writeView(storage(), v);
    state.q = '';
    search.value = '';
    found = null;
    paint();
  };

  function paint() {
    unseen = new Set(handover?.facts.map((f) => f.id) ?? []);
    const openFact = (fact, row) => openDetail(drawerRoot, fact.id, row, reload);
    // The to-do line, Live and In progress are about the whole brain: on the Brain page only, so a topic page starts
    // with its facts (audit fix; round 15: no to-do line on a topic page either).
    paintTryLine(trySlot, tryShow && !sub && !state.q);
    paintProgress(progress, sub ? [] : handoffs.active, reload);
    if (sub) {
      todoSlot.replaceChildren();
      portraitSlot.replaceChildren();
      tilesSlot.replaceChildren();
      mergeSlot.replaceChildren();
      toggleSlot.replaceChildren();
      budgetSlot.replaceChildren();
      const count = current.page?.count ?? current.facts.length;
      subtitle.replaceChildren(`${plural(count, kind ? kindLabel(kind).toLowerCase() : 'fact')} · most important first`,
        topic && !kind && count ? moveTopicControl(topic, current) : '');
      if (state.q && found) paintList(list, { ...current, facts: found }, topic, openFact, loadMore);
      else paintTopicPage(list, current, { open: openFact, reload, loadMore, kind });
      return;
    }
    // The focus suggestion is asked in the document's focus line, so the to-do list leaves it out (it stays on topic pages).
    const askedKey = pendingFocus ? reviewRow(pendingFocus).key : null;
    paintTodo(todoSlot, current.needs_a_look - (askedKey ? 1 : 0), handover, reload, {
      hide: askedKey, fallback: title,
      onSeen: () => { for (const id of unseen) fresh.delete(id); handover = null; void reload(); },
    });
    portraitSlot.replaceChildren(portraitCard(current.portrait ?? null, agents, reload));
    tilesSlot.replaceChildren(tilesRow(current, () => setView('map')));
    paintMergeSuggestion(mergeSlot, reload);
    toggleSlot.replaceChildren(viewToggle(view, setView));
    searchBox.hidden = view === 'map' && !state.q;
    if (state.q && found) {
      subtitle.textContent = 'Search finds what the brief leaves out.';
      budgetSlot.replaceChildren();
      paintList(list, { ...current, facts: found }, null, openFact, loadMore);
      return;
    }
    if (view === 'map') {
      subtitle.textContent = 'Every area your agents have filled, sized by how much they know.';
      budgetSlot.replaceChildren();
      paintMap(list, { focus: current.focus, open: openFact });
      return;
    }
    subtitle.textContent = 'This is what your agents read at the start of every session.';
    paintBudget(budgetSlot, doc);
    if (!doc) { list.replaceChildren(errorBox('Could not load the document.', reload)); return; }
    paintDocument(list, doc, { focus: current.focus ?? null, pendingFocus, reload, open: openFact });
  }
  paint();

  // The Live card (round-11 pick 1B): every LIVE_POLL_MS while the tab is visible. A fact an agent saves meanwhile
  // reloads the page, where it shows with a small orange dot for NEW_FOR_MS (round 13: no more orange rows).
  let lastEvent = activityRes.events[0]?.id ?? 0;
  let liveTimer = null;
  let stopped = false;
  if (!sub) paintLive(liveSlot, activityRes.events);
  async function pollLive() {
    if (stopped) return;
    if (!document.hidden) {
      try {
        const r = await api.activity();
        if (stopped) return;
        const added = newlySaved(r.events, lastEvent);
        lastEvent = r.events[0]?.id ?? lastEvent;
        if (!sub) paintLive(liveSlot, r.events);
        // The map keeps its own state (an open bubble): it refreshes on the next visit, not under the reader.
        if (added.length && !(view === 'map' && !sub)) {
          const until = Date.now() + NEW_FOR_MS;
          for (const id of added) fresh.set(id, until);
          await reload();
          setTimeout(() => { if (!stopped && list.isConnected) paint(); }, NEW_FOR_MS + 200);
        }
      } catch { /* next tick */ }
    }
    if (!stopped) liveTimer = setTimeout(pollLive, LIVE_POLL_MS);
  }
  const onVisible = () => { if (!document.hidden && !stopped) { clearTimeout(liveTimer); void pollLive(); } };
  document.addEventListener('visibilitychange', onVisible);
  liveTimer = setTimeout(pollLive, LIVE_POLL_MS);

  return () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(liveTimer);
    document.removeEventListener('visibilitychange', onVisible);
    drawerRoot.replaceChildren();
    document.removeEventListener('keydown', drawerKeys);
  };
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
  // Skills and Routines are their own short list below the topics (spec 7; round-3 pick A), so on a phone they are a
  // row of their own instead of the last chips of a long sideways scroll (audit fix).
  el.replaceChildren(h('ul', { class: 'topic-list' },
    item(null, 'Everything', data.total, '#/brain', 'all'),
    others.map((t) => item(t.topic, topicLabel(t.topic), t.count, `#/brain/${encodeURIComponent(t.topic)}`, TOPIC_ICON[t.topic] ?? 'folder')),
    // "About me" is set apart by a line drawn in CSS (.topic-after-sep), not a presentational list item.
    about.map((t) => {
      const li = item(t.topic, topicLabel(t.topic), t.count, `#/brain/${encodeURIComponent(t.topic)}`, 'user');
      li.classList.add('topic-after-sep');
      return li;
    })),
  h('ul', { class: 'topic-list topic-list-tools', 'aria-label': 'Skills and routines' },
    // Held ones wait for the user's OK: "2 waiting" (round 13), not a 0. The page's to-do line reviews them.
    [['skills', 'Skills', data.skills_count ?? 0, data.skills_held ?? 0, 'book'], ['routines', 'Routines', data.routines_count ?? 0, data.routines_held ?? 0, 'clock']].map(([key, label, count, held, ico]) => {
      const on = section === key;
      const shown = sideCount(count, held);
      return h('li', {},
        h('a', { class: `topic${on ? ' is-active' : ''}`, href: `#/${key}`, 'aria-current': on ? 'page' : null },
          icon(ico, 20), h('span', { class: 'topic-name' }, label),
          h('span', { class: `topic-count${held ? ' is-waiting' : ''}` }, held ? h('span', { class: 'dot dot-orange', 'aria-hidden': 'true' }) : null, shown)));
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

  const rows = (items) => h('ul', { class: 'fact-list' }, items.map((f) => clampItem(factRow(f, open), false)));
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
  const isNew = isNewFact(f);
  const row = h('button', {
    type: 'button', class: `fact-row${isNew ? ' is-new' : ''}`,
    title: f.source.excerpt ? `“${f.source.excerpt}”` : null,
    // No aria-label: the visible text (fact, who, when) is the name, so speech users can say what they see.
  },
  mark(f.source.agent_kind, who),
  h('span', { class: 'fact-body' },
    h('span', { class: 'fact-text' }, isNew ? newDot() : null, kindLabel(f.type) ? h('span', { class: `chip chip-sm chip-kind chip-${f.type}` }, kindLabel(f.type)) : null,
      h('span', { class: 'clamp' }, f.text), f.pinned ? h('span', { class: 'chip chip-sm' }, 'Pinned') : null,
      f.old ? h('span', { class: 'tag-old', title: `Not confirmed since ${shortDate(f.last_confirmed_at)}` }, 'old') : null),
    kindLabel(f.type) && (f.why || f.project) ? h('span', { class: 'fact-changed' }, whyLine(f)) : null,
    f.changed_from ? h('span', { class: 'fact-changed' }, `changed from ${f.changed_from.text}`) : null),
  h('span', { class: 'fact-meta' }, `${who}${more} · ${day(f.created_at)}`));
  row.addEventListener('click', () => open(f, row));
  return row;
}

/**
 * "Current focus: Launch the beta this week. … Edit · Clear · set 2 days ago" (round-12 pick A). Edit is inline; after
 * 14 days the strip turns stale and asks to update or clear it. With no focus: a quiet "Set focus".
 */
function focusStrip(focus, reload, pending = null) {
  const strip = h('section', { class: 'focus-strip', 'aria-label': 'Current focus' });
  const act = async (btn, fn, message) => {
    btn.disabled = true;
    try {
      const r = await fn();
      if (pending) forgetReviewRow(reviewRow(pending).key);
      if (r.event_id) toast(message, { eventId: r.event_id, onUndone: reload });
      await reload();
    } catch (e) { toast(e.message, { error: true }); btn.disabled = false; }
  };
  const show = () => {
    if (pending) { suggested(); return; }
    strip.className = `focus-strip${focus?.stale ? ' is-stale' : ''}${focus ? '' : ' is-empty'}`;
    if (!focus) {
      strip.replaceChildren(icon('target', 24),
        h('p', { class: 'focus-text' }, h('strong', {}, 'Current focus: '), h('span', { class: 'muted' }, 'Not set. One or two lines on what you work toward now, read by every agent.')),
        h('div', { class: 'focus-actions' }, h('button', { type: 'button', class: 'link-btn focus-link', onclick: edit }, 'Set focus')));
      return;
    }
    const clear = h('button', { type: 'button', class: 'link-btn focus-link focus-clear', onclick: () => act(clear, () => api.clearFocus(), 'Focus cleared. Agents no longer see it.') }, 'Clear');
    strip.replaceChildren(...[icon('target', 24),
      h('p', { class: 'focus-text' }, h('strong', {}, 'Current focus: '), focus.text),
      h('div', { class: 'focus-actions' },
        h('button', { type: 'button', class: 'link-btn focus-link', onclick: edit }, focus.stale ? 'Update' : 'Edit'),
        clear,
        h('span', { class: 'focus-since', title: new Date(focus.created_at).toLocaleString() }, focusSince(focus))),
      focus.stale ? h('p', { class: 'focus-stale' }, icon('alert', 16), `Set ${focus.days} days ago, so agents are told it may be out of date. Still your focus? Update or clear it.`) : null].filter(Boolean));
  };
  // "Grok Bot suggested: Ship Orbit before Christmas. Approve · Dismiss" (audit fix: never "none" while one waits).
  const suggested = () => {
    const p = pending.focus;
    const row = reviewRow(pending);
    const one = singleActions(pending);
    const clearing = p.action === 'clear';
    // A flagged suggestion may be an attack: Dismiss is the strong button then, as in Needs a look.
    const approve = h('button', { type: 'button', class: `btn btn-sm ${row.reason.flag ? 'btn-quiet' : 'btn-orange'}`, onclick: () => act(approve, one.approve, one.approved) }, row.reason.flag ? 'Approve anyway' : 'Approve');
    const dismiss = h('button', { type: 'button', class: `btn btn-sm ${row.reason.flag ? 'btn-orange' : 'btn-outline'}`, onclick: () => act(dismiss, one.dismiss, one.dismissed) }, 'Dismiss');
    strip.className = 'focus-strip is-suggested';
    strip.replaceChildren(icon('target', 24),
      h('div', { class: 'focus-text' },
        h('p', {}, h('strong', {}, `${p.set_by.name} suggested: `), clearing ? 'clear your current focus.' : p.text),
        focus ? h('p', { class: 'focus-now' }, `Now: ${focus.text}`) : null,
        row.reason.flag ? h('p', { class: 'focus-flag' }, icon('alert', 16), row.reason.text) : null),
      h('div', { class: 'focus-actions' }, approve, dismiss));
  };
  const edit = () => {
    const ta = h('textarea', { class: 'editor focus-editor', rows: 2, maxlength: 300, 'aria-label': 'Current focus', placeholder: 'Launch the beta this week. Billing comes later, don\'t build it.' });
    ta.value = focus?.text ?? '';
    const save = h('button', {
      type: 'button', class: 'btn btn-main btn-sm',
      onclick: () => act(save, () => (ta.value.trim() ? api.setFocus(ta.value) : api.clearFocus()), ta.value.trim() ? 'Focus saved. Every agent reads it first.' : 'Focus cleared.'),
    }, 'Save');
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save.click(); }
      if (e.key === 'Escape') { e.stopPropagation(); show(); }
    });
    strip.className = 'focus-strip is-editing';
    strip.replaceChildren(icon('target', 24),
      h('div', { class: 'focus-edit' }, h('label', { class: 'focus-label' }, h('strong', {}, 'Current focus'), ta),
        h('div', { class: 'focus-edit-actions' }, save, h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: show }, 'Cancel'),
          h('span', { class: 'fineprint' }, 'One or two lines. Every agent reads it at the start of a session.'))));
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  };
  show();
  return strip;
}

// ---------------------------------------------------------------- the portrait (round 16, pick A; spec 7.8)

/**
 * Who you are, in a few sentences, in large type: the agents that share it, the paragraph, and "Written by Grok Bot ·
 * updated 1 hour ago · Edit". Edit is inline (Save, Cancel, Clear; Undo in the toast). With none yet: what it is, a
 * prompt to copy into any agent, and "Write it yourself".
 */
function portraitCard(portrait, agentsRes, reload) {
  const card = h('section', { class: 'portrait', 'aria-labelledby': 'portrait-title' });
  const active = (agentsRes?.agents ?? []).filter((a) => !a.revoked_at);
  const act = async (btn, fn, message) => {
    btn.disabled = true;
    try {
      const r = await fn();
      if (r.event_id) toast(message, { eventId: r.event_id, onUndone: reload });
      await reload();
    } catch (e) { toast(e.message, { error: true }); btn.disabled = false; }
  };
  const marks = () => (active.length ? h('div', { class: 'portrait-agents' },
    h('span', { class: 'portrait-marks', 'aria-hidden': 'true' }, active.slice(0, 5).map((a) => mark(a.kind, a.name, 'md'))),
    h('span', { class: 'portrait-share' }, `${plural(active.length, 'agent')} ${active.length === 1 ? 'shares' : 'share'} this`)) : null);
  const show = () => {
    card.className = `portrait${portrait ? '' : ' is-empty'}`;
    if (!portrait) {
      card.replaceChildren(marks(),
        h('h2', { class: 'portrait-title', id: 'portrait-title' }, 'Your portrait'),
        h('p', { class: 'portrait-empty' }, 'A few sentences on who you are and how you work. Every agent reads it first.'),
        h('div', { class: 'portrait-ask' },
          h('p', { class: 'portrait-prompt' }, h('span', { class: 'muted' }, 'Ask any agent: '), h('q', {}, PORTRAIT_PROMPT)),
          copyButton(PORTRAIT_PROMPT, 'Copy', 'btn btn-copy portrait-copy'),
          h('button', { type: 'button', class: 'link-btn portrait-write', onclick: edit }, 'Write it yourself')));
      return;
    }
    // Round 18, pick A: a slim strip. "About you", two lines and More, who wrote it and Edit on the right.
    card.className = 'portrait portrait-slim';
    const text = h('p', { class: 'portrait-text', id: 'portrait-text' }, portrait.text);
    const more = h('button', {
      type: 'button', class: 'link-btn portrait-more', 'aria-expanded': 'false', 'aria-controls': 'portrait-text',
      onclick: () => {
        const open = card.classList.toggle('is-open');
        more.setAttribute('aria-expanded', String(open));
        more.textContent = open ? 'Less' : 'More';
      },
    }, 'More');
    card.replaceChildren(
      h('div', { class: 'portrait-body' },
        h('h2', { class: 'portrait-kicker', id: 'portrait-title' }, 'About you'),
        text, more),
      h('p', { class: 'portrait-meta' },
        h('span', { title: new Date(portrait.created_at).toLocaleString() }, portraitLine(portrait, ago)),
        h('span', { 'aria-hidden': 'true' }, ' · '),
        h('button', { type: 'button', class: 'link-btn portrait-edit', onclick: edit }, 'Edit')));
    // More only when the text runs past two lines.
    requestAnimationFrame(() => { more.hidden = !card.classList.contains('is-open') && text.scrollHeight <= text.clientHeight + 2; });
  };
  const edit = () => {
    const ta = h('textarea', { class: 'editor portrait-editor', rows: 4, maxlength: PORTRAIT_MAX, 'aria-label': 'Your portrait', placeholder: 'Thomas is a solo founder building CarryBrain. Likes calm, minimal design and short, plain answers.' });
    ta.value = portrait?.text ?? '';
    const left = h('span', { class: 'fineprint portrait-count', 'aria-live': 'polite' });
    const count = () => { left.textContent = `${ta.value.length} / ${PORTRAIT_MAX}`; };
    ta.addEventListener('input', count);
    count();
    const save = h('button', {
      type: 'button', class: 'btn btn-main btn-sm',
      onclick: () => act(save, () => (ta.value.trim() ? api.setPortrait(ta.value) : api.clearPortrait()), ta.value.trim() ? 'Portrait saved. Every agent reads it first.' : 'Portrait cleared.'),
    }, 'Save');
    const clear = portrait ? h('button', { type: 'button', class: 'btn btn-quiet btn-sm portrait-clear', onclick: () => act(clear, () => api.clearPortrait(), 'Portrait cleared. Agents no longer see it.') }, 'Clear') : null;
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save.click(); }
      if (e.key === 'Escape') { e.stopPropagation(); show(); card.querySelector('.portrait-edit, .portrait-write')?.focus(); }
    });
    card.className = 'portrait is-editing';
    card.replaceChildren(
      h('label', { class: 'portrait-label', id: 'portrait-title' }, 'Your portrait', ta),
      h('div', { class: 'portrait-edit-actions' }, save, h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: show }, 'Cancel'), clear,
        h('span', { class: 'fineprint' }, '2 to 4 sentences. Every agent reads it first.'), left));
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  };
  show();
  return card;
}

// ---------------------------------------------------------------- topics that look like one (round 18, pick A + B)

/** "These look like one topic: brand-x, x outreach, x specialist (32 facts) · Merge into [x outreach] · Merge · Not now". */
async function paintMergeSuggestion(slot, reload) {
  let s;
  try { ({ suggestion: s } = await api.topicSuggestion()); } catch { s = null; }
  if (!s) { slot.replaceChildren(); return; }
  const input = h('input', { type: 'text', class: 'merge-input', value: s.into, maxlength: 60, 'aria-label': 'Merge into topic' });
  const merge = h('button', {
    type: 'button', class: 'btn btn-main btn-sm',
    onclick: async () => {
      const to = input.value.trim();
      if (!to) { input.focus(); return; }
      merge.disabled = true;
      try {
        const events = [];
        for (const t of s.topics) if (t.topic !== to.toLowerCase()) events.push((await api.moveTopic(t.topic, to)).event_id);
        toast(`Merged into ${to.toLowerCase()}.`, { undo: async () => { for (const id of [...events].reverse()) await api.undo(id); }, onUndone: reload });
        await reload();
      } catch (e) { toast(e.message, { error: true }); merge.disabled = false; }
    },
  }, 'Merge');
  const later = h('button', {
    type: 'button', class: 'link-btn merge-later',
    onclick: async () => { slot.replaceChildren(); try { await api.dismissTopicSuggestion(s.key); } catch { /* shows again next time */ } },
  }, 'Not now');
  slot.replaceChildren(h('section', { class: 'merge-card', 'aria-label': 'Topics that look like one' },
    h('span', { class: 'merge-ico', 'aria-hidden': 'true' }, icon('layers', 18)),
    h('div', { class: 'merge-body' },
      h('p', { class: 'merge-title' }, 'These look like one topic: ', h('strong', {}, s.topics.map((t) => topicLabel(t.topic)).join(', ')), ` (${plural(s.total, 'fact')})`),
      h('div', { class: 'merge-form' }, h('label', { class: 'muted merge-label' }, 'Merge into', input), merge, later))));
}

/** On a topic page: "Move all to…", an inline field (any topic, new or existing) and Move; Undo in the toast. */
function moveTopicControl(topic, current) {
  const wrap = h('span', { class: 'move-topic' });
  const open = h('button', {
    type: 'button', class: 'link-btn move-topic-open',
    onclick: () => {
      const listId = `topics-${Math.random().toString(36).slice(2, 8)}`;
      const input = h('input', { type: 'text', class: 'merge-input', list: listId, maxlength: 60, placeholder: 'Topic', 'aria-label': 'Move all facts to topic' });
      const options = h('datalist', { id: listId }, (current.topics ?? []).filter((t) => (t.topic ?? t) !== topic).map((t) => h('option', { value: t.topic ?? t })));
      const go = h('button', {
        type: 'button', class: 'btn btn-main btn-sm',
        onclick: async () => {
          const to = input.value.trim();
          if (!to) { input.focus(); return; }
          go.disabled = true;
          try {
            const r = await api.moveTopic(topic, to);
            toast(`Moved ${plural(r.moved, 'fact')} to ${r.topic}.`, { eventId: r.event_id, onUndone: () => { location.hash = `#/brain/${encodeURIComponent(topic)}`; } });
            location.hash = `#/brain/${encodeURIComponent(r.topic)}`;
          } catch (e) { toast(e.message, { error: true }); go.disabled = false; }
        },
      }, 'Move');
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); if (e.key === 'Escape') wrap.replaceChildren('\u00a0· ', open); });
      wrap.replaceChildren(h('span', { class: 'move-topic-form' }, '\u00a0· Move all to', input, options, go));
      input.focus();
    },
  }, 'Move all to…');
  wrap.replaceChildren('\u00a0· ', open);
  return wrap;
}

// ---------------------------------------------------------------- area tiles (round 16, pick A)

/** "Who you are 8 · Projects 12 · …" (at most six areas), Skills and Routines, and "All areas" that opens the map. */
function tilesRow(data, openMap) {
  const t = areaTiles(data);
  const tile = (href, iconName, label, count, extra = {}) => h('li', {},
    h('a', { class: `tile${extra.waiting ? ' is-waiting' : ''}`, href },
      icon(iconName, 18), h('span', { class: 'tile-name' }, label),
      h('span', { class: 'tile-count' }, extra.waiting ? h('span', { class: 'dot dot-orange', 'aria-hidden': 'true' }) : null, count)));
  return h('nav', { class: 'tiles', 'aria-label': 'Areas' },
    h('ul', { class: 'tile-list' },
      t.areas.map((a) => tile(a.href, a.icon, a.label, a.count)),
      t.tools.map((x) => tile(x.href, x.icon, x.label, sideCount(x.count, x.held), { waiting: x.held })),
      t.more ? h('li', {}, h('button', { type: 'button', class: 'tile tile-all', onclick: openMap },
        icon('all', 18), h('span', { class: 'tile-name' }, 'All areas'), h('span', { class: 'tile-count' }, t.more.total))) : null));
}

/** Document | Map (round 16): a segmented toggle, remembered per browser. */
function viewToggle(view, setView) {
  const opt = (v, label, ico) => h('button', {
    type: 'button', class: `seg${view === v ? ' is-on' : ''}`, 'aria-pressed': String(view === v),
    onclick: () => { if (view !== v) { setView(v); document.querySelector(`.seg[data-view="${v}"]`)?.focus(); } }, 'data-view': v,
  }, icon(ico, 16), label);
  return h('div', { class: 'segmented', role: 'group', 'aria-label': 'View' }, opt('document', 'Document', 'list'), opt('map', 'Map', 'all'));
}

// ---------------------------------------------------------------- the document (round 16, pick C)

/** "312 facts · 48 in every brief, agents look up the rest": one quiet line under the heading (round 18). */
function paintBudget(slot, doc) {
  const b = doc ? budgetLine(doc) : null;
  if (!b?.text) { slot.replaceChildren(); return; }
  slot.replaceChildren(h('p', { class: 'budget budget-text', title: `About ${Math.round(doc.tokens).toLocaleString('en')} tokens: what every agent reads at the start of a session` }, b.text));
}

/**
 * The brain as one readable document, in the brief's order: the current focus, lessons, decisions, then each topic's
 * lines with the agent that said it in the margin; then "Not in the brief": one line per topic ("Projects · 214 more"),
 * never the facts themselves. Hover or focus a line for its pencil (inline edit) and pin.
 */
function paintDocument(el, doc, { focus, pendingFocus, reload, open }) {
  const { sections, notIn } = documentSections(doc);
  const heading = (s) => h('h2', { class: 'doc-heading', id: `doc-${s.key.replace(/[^a-z0-9]+/gi, '-')}` },
    s.href ? h('a', { href: s.href }, s.title) : s.title,
    s.kind === 'topic' && s.count > s.inBrief ? h('span', { class: 'doc-heading-more' }, `${s.inBrief} of ${s.count} in the brief`) : null);
  el.replaceChildren(h('article', { class: 'doc', 'aria-label': 'What your agents read' },
    sections.map((s) => h('section', { class: `doc-section doc-${s.kind}`, 'aria-labelledby': `doc-${s.key.replace(/[^a-z0-9]+/gi, '-')}` },
      heading(s),
      s.kind === 'focus'
        ? h('div', { class: 'doc-focus' }, focusStrip(focus, reload, pendingFocus))
        : h('ul', { class: 'doc-lines' }, s.facts.map((f) => docLine(f, { reload, open }))))),
    notIn.length ? h('section', { class: 'doc-section doc-notin', 'aria-labelledby': 'doc-notin' },
      h('h2', { class: 'doc-divider', id: 'doc-notin' }, h('span', {}, 'Not in the brief (found by search)')),
      h('ul', { class: 'notin-list' }, notIn.map((r) => h('li', {},
        h('a', { class: 'notin-row', href: r.href }, icon(areaIcon(r.topic), 16), h('span', { class: 'notin-name' }, r.label),
          h('span', { class: 'notin-count' }, `${r.count.toLocaleString('en')} more`)))))) : null));
}

/** A topic page (or Decisions, Lessons): its facts by importance in the document's style, a page at a time. */
function paintTopicPage(el, data, { open, reload, loadMore, kind }) {
  const facts = data.facts;
  if (!facts.length) {
    el.replaceChildren(h('div', { class: 'list-empty' }, h('p', { class: 'muted' }, kind ? `No ${kindLabel(kind).toLowerCase()}s yet.` : 'No facts in this topic.')));
    return;
  }
  const left = Math.max(0, (data.page?.count ?? 0) - facts.length);
  const more = data.page?.has_more
    ? h('p', { class: 'group-more' }, h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: (e) => { e.currentTarget.disabled = true; loadMore?.(); } },
      `Load ${Math.min(left, TOPIC_PAGE)} more (${left.toLocaleString('en')} left)`))
    : null;
  el.replaceChildren(h('article', { class: 'doc doc-page' }, h('ul', { class: 'doc-lines' }, facts.map((f) => docLine(f, { reload, open, showTopic: !!kind }))), more));
}

/**
 * One line of the document: the source agent's mark in the margin, the text (a decision or lesson with its why), and on
 * hover or focus a pencil (inline edit, Undo in the toast) and a pin. The text opens the fact's panel (history, Remove).
 */
function docLine(f, { reload, open, showTopic = false }) {
  const who = f.source.agent_name ?? 'Unknown agent';
  const isNew = isNewFact(f);
  const li = h('li', { class: `doc-line${isNew ? ' is-new' : ''}${f.pinned ? ' is-pinned' : ''}` });
  const textBtn = h('button', { type: 'button', class: 'doc-text', title: f.source.excerpt ? `“${f.source.excerpt}”` : null },
    isNew ? newDot() : null,
    h('span', { class: 'doc-words' }, f.text),
    f.pinned ? h('span', { class: 'sr-only' }, ' (pinned)') : null,
    f.old ? h('span', { class: 'tag-old', title: `Not confirmed since ${shortDate(f.last_confirmed_at)}` }, 'old') : null);
  textBtn.addEventListener('click', () => open(f, textBtn));
  const whyText = kindLabel(f.type) && (f.why || f.project) ? whyLine(f) : null;
  const body = h('div', { class: 'doc-body' }, textBtn,
    whyText ? h('p', { class: 'doc-why' }, f.why && f.type === 'decision' ? [h('em', {}, 'why: '), f.why] : whyText) : null,
    showTopic ? h('p', { class: 'doc-why' }, topicLabel(f.topic)) : null);
  const edit = h('button', { type: 'button', class: 'icon-btn icon-btn-sm doc-act', 'aria-label': `Edit: ${f.text.slice(0, 60)}`, title: 'Edit', onclick: () => startEdit() }, icon('edit', 16));
  const pin = h('button', {
    type: 'button', class: `icon-btn icon-btn-sm doc-act doc-pin${f.pinned ? ' is-on' : ''}`, 'aria-pressed': String(!!f.pinned), 'aria-label': `${f.pinned ? 'Unpin' : 'Pin'}: ${f.text.slice(0, 60)}`, title: f.pinned ? 'Unpin' : 'Pin',
    onclick: async () => {
      pin.disabled = true;
      try {
        const r = await api.editFact(f.id, { pinned: !f.pinned });
        toast(f.pinned ? 'Unpinned.' : 'Pinned. Agents read it first.', { eventId: r.event_id, onUndone: reload });
        await reload();
      } catch (e) { toast(e.message, { error: true }); pin.disabled = false; }
    },
  }, icon('pin', 16));
  const actions = h('div', { class: 'doc-actions' }, edit, pin);
  const margin = h('span', { class: 'doc-mark', title: `${who} · ${day(f.created_at)}` }, mark(f.source.agent_kind ?? (f.source.agent_id === null ? 'user' : null), who, 'xs'),
    h('span', { class: 'sr-only' }, `${who}: `));
  li.append(margin, body, actions);

  function startEdit() {
    const ta = editor(f.text);
    ta.classList.add('doc-editor');
    ta.setAttribute('aria-label', 'Edit this fact');
    const save = h('button', {
      type: 'button', class: 'btn btn-main btn-sm',
      onclick: async () => {
        save.disabled = true;
        try {
          const r = await api.editFact(f.id, { text: ta.value });
          toast('Saved. Every agent sees the new version.', { eventId: r.event_id, onUndone: reload });
          await reload();
        } catch (e) { toast(e.message, { error: true }); save.disabled = false; }
      },
    }, 'Save');
    const cancel = () => { li.classList.remove('is-editing'); li.replaceChildren(margin, body, actions); edit.focus(); };
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save.click(); }
      if (e.key === 'Escape') { e.stopPropagation(); cancel(); }
    });
    li.classList.add('is-editing');
    li.replaceChildren(margin, h('div', { class: 'doc-body' }, ta,
      h('div', { class: 'doc-edit-actions' }, save, h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: cancel }, 'Cancel'),
        h('span', { class: 'fineprint' }, 'Enter saves · Esc cancels'))));
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
  return li;
}

// ---------------------------------------------------------------- the to-do line (round 15)

/**
 * One line when something waits: "1 needs a look · Grok Bot handed over 38 things" and Review, which opens the panel
 * in place (the Needs a look list, and the handover as one quiet row). Nothing when nothing waits. fallback: what gets
 * focus when a decision empties the line.
 */
function paintTodo(slot, count, ho, reload, { hide, onSeen, fallback }) {
  const text = todoText(count, ho);
  const refocus = takeReviewFocus();
  if (!text) { slot.replaceChildren(); if (refocus) fallback.focus(); return; }
  const open = todoOpen();
  const label = h('p', { class: 'todo-text', tabindex: '-1', title: text }, text);
  const toggle = h('button', {
    type: 'button', class: `btn btn-sm ${open ? 'btn-outline' : 'btn-orange'} todo-toggle`, 'aria-expanded': String(open), 'aria-controls': 'todo-body',
    onclick: () => { setTodoOpen(!open); paintTodo(slot, count, ho, reload, { hide, onSeen, fallback }); slot.querySelector('.todo-toggle')?.focus(); },
  }, open ? 'Hide' : 'Review');
  const body = open ? h('div', { class: 'todo-body', id: 'todo-body' }) : null;
  slot.replaceChildren(h('section', { class: `todo${open ? ' is-open' : ''}`, 'aria-label': 'Waiting for you' },
    h('div', { class: 'todo-line' }, h('span', { class: 'todo-dot', 'aria-hidden': 'true' }), label, toggle),
    body));
  if (refocus) label.focus();
  if (!open) return;
  if (ho) body.append(handoverRow(ho, onSeen));
  if (count > 0) {
    const needs = h('div', { class: 'needs-body' });
    body.append(needs);
    paintNeeds(needs, count, reload, { hide });
  }
}

// ---------------------------------------------------------------- "Try it" (until an agent reads the brain)

const TRY_DONE = 'cb-try-done';
let tryDoneMem = false;
const tryDone = () => { try { return localStorage.getItem(TRY_DONE) === '1' || tryDoneMem; } catch { return tryDoneMem; } };

/** "Try it: ask any agent “What do you know about me?”" with Copy and a close button, until closed (audit fix) or an agent read the brain. */
function paintTryLine(slot, show) {
  if (!show || tryDone()) { slot.replaceChildren(); return; }
  const close = h('button', {
    type: 'button', class: 'icon-btn icon-btn-sm try-close', 'aria-label': 'Hide this tip',
    onclick: () => { tryDoneMem = true; try { localStorage.setItem(TRY_DONE, '1'); } catch { /* memory only */ } slot.replaceChildren(); },
  }, icon('x', 14));
  slot.replaceChildren(h('p', { class: 'try-tip', role: 'note' },
    h('span', {}, h('strong', {}, 'Try it: '), 'ask any agent ', h('q', {}, TRY_PROMPT)),
    copyButton(TRY_PROMPT, 'Copy', 'btn btn-copy try-copy'), close));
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
  // Compact (audit fix): Mark done sits on the label's line, so the card is the note and one grey line.
  return h('section', { class: 'progress', 'aria-label': `In progress: ${ho.project}` },
    h('div', { class: 'progress-head' },
      h('p', { class: 'progress-label' }, 'In progress', h('span', { 'aria-hidden': 'true' }, ' · '), ho.project),
      h('button', { type: 'button', class: 'btn btn-quiet btn-sm progress-done', onclick: done }, 'Mark done')),
    h('p', { class: 'progress-text' }, ho.text),
    h('p', { class: 'progress-meta' }, left + picked));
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

export async function openDetail(root, id, trigger, reload) {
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
  // Spec 6.23: a decision's why (a lesson's "what it broke") and the project it belongs to, under the title.
  const whyView = f.why || f.project ? h('p', { class: 'detail-why' },
    f.why ? [h('strong', {}, f.type === 'lesson' ? 'What it broke: ' : 'Why: '), f.why] : null,
    f.project ? h('span', { class: 'muted' }, `${f.why ? ' · ' : ''}Project: ${f.project}`) : null) : null;
  const status = f.status !== 'live' ? h('span', { class: `status status-${f.status}` }, f.status) : null;

  const sources = h('ul', { class: 'said-by' }, d.sources.map((s) =>
    h('li', { class: 'chip chip-source', title: s.excerpt ? `“${s.excerpt}”` : sourceKindLabel(s.source_kind) },
      mark(s.agent_kind ?? (s.agent_id === null ? 'user' : null), s.agent_name ?? '?', 'xs'),
      `${s.agent_name ?? 'Unknown agent'}${s.helper ? ` · ${s.helper}` : ''} · ${day(s.at)}`)));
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
          toast('Removed. Agents no longer see it.', { eventId: r.event_id, onUndone: reload });
          reload();
        } catch (e) { toast(e.message, { error: true }); }
      },
    }, icon('x', 16), 'Remove'));

  function startEdit() {
    const ta = editor(f.text);
    ta.classList.add('editor-title');
    ta.setAttribute('aria-labelledby', 'detail-title-label');
    title.replaceWith(ta);
    // Kind (fact, decision, lesson), why and project: changing any of them is a new version, like the text.
    let kind = f.type ?? 'fact';
    const whyTa = h('textarea', { class: 'editor editor-why', rows: 2, maxlength: 300, id: 'detail-why-edit' });
    whyTa.value = f.why ?? '';
    const proj = h('input', { type: 'text', class: 'text-input detail-project', maxlength: 80, id: 'detail-project-edit', placeholder: 'All projects', autocomplete: 'off' });
    proj.value = f.project ?? '';
    const whyLabel = h('label', { class: 'detail-label', for: 'detail-why-edit' });
    const kindFields = h('div', { class: 'kind-fields' }, whyLabel, whyTa, h('label', { class: 'detail-label', for: 'detail-project-edit' }, 'Project (repo)'), proj);
    const opts = ['fact', 'decision', 'lesson'].map((k) => h('button', {
      type: 'button', class: 'kind-opt', role: 'radio', 'aria-checked': String(k === kind), 'data-kind': k,
      onclick: () => { kind = k; syncKind(); },
    }, k === 'fact' ? 'Fact' : kindLabel(k)));
    const syncKind = () => {
      for (const b of opts) b.setAttribute('aria-checked', String(b.dataset.kind === kind));
      kindFields.hidden = kind === 'fact';
      whyLabel.textContent = kind === 'lesson' ? 'What it broke' : 'Why';
      whyTa.placeholder = kind === 'lesson' ? 'It broke all emails' : 'One less service, free at our size. Rejected Postgres.';
    };
    const kindEdit = h('div', { class: 'detail-kind-edit' },
      h('p', { class: 'detail-label', id: 'detail-kind-label' }, 'Kind'),
      h('div', { class: 'kind-pick', role: 'radiogroup', 'aria-labelledby': 'detail-kind-label' }, opts),
      kindFields);
    syncKind();
    ta.after(kindEdit);
    whyView?.remove();
    const save = async () => {
      try {
        const r = await api.editFact(f.id, { text: ta.value, type: kind, why: kind === 'fact' ? null : whyTa.value, project: kind === 'fact' ? (f.project ?? null) : proj.value });
        toast('Saved. Every agent sees the new version.', { eventId: r.event_id, onUndone: () => refresh(f.id) });
        refresh(r.fact.id);
      } catch (e) { toast(e.message, { error: true }); }
    };
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save(); });
    footer.replaceChildren(
      h('button', { type: 'button', class: 'btn btn-main btn-sm', onclick: save }, 'Save'),
      h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: () => { kindEdit.remove(); ta.replaceWith(title); if (whyView) title.after(whyView); normalFooter(); title.focus?.(); } }, 'Cancel'));
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
  normalFooter();

  panel.replaceChildren(closeBtn,
    h('div', { class: 'drawer-body' },
      h('p', { class: 'detail-topic', id: 'detail-title-label' },
        h('a', { href: `#/brain/${encodeURIComponent(f.topic)}`, onclick: closeDrawer }, topicLabel(f.topic)),
        kindLabel(f.type) ? h('span', { class: `chip chip-sm chip-kind chip-${f.type}` }, kindLabel(f.type)) : null,
        f.pinned ? h('span', { class: 'chip chip-sm' }, 'Pinned') : null, status),
      title,
      whyView,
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
