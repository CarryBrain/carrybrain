// Brain screen: topic sidebar, "needs a look" bar, the list of facts, and the fact detail panel.

import { api } from './api.js';
import { rerender, setNeedsALook } from './app.js';
import { isEmpty, readFlag, renderFirstRun, showFirstRun } from './firstrun.js';
import { LIVE_POLL_MS, NEW_FOR_MS, newlySaved, paintLive } from './live.js';
import { paintHandover } from './handover.js';
import { age, conflictLabels, focusSince, groupProfile, kindLabel, mostlyFrom, sideCount, whyLine } from './profile.js';
import {
  ago, day, errorBox, h, icon, loading, mark, monthYear, plural, shortDate, sourceKindLabel, toast, topicLabel,
} from './ui.js';
import { renderMarkdown } from './md.js';

// Kept across re-renders so a topic change keeps the search and the open review.
// focus: where keyboard focus goes after the review re-renders (null: leave it).
//   'review' = the current item's first action, 'prev' / 'next' = that pager button, 'toggle' = the Review/Hide button.
const state = { q: '', reviewOpen: false, reviewIndex: 0, focus: null };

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
 * with its source chip (round 13). always: "more" even when nothing is cut (the profile, where the chip hides).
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
/** The default view's heading (round-11 pick 3B); a topic page is titled by its topic. */
const PROFILE_TITLE = 'What your agents know about you';
/** The profile shows this many facts per section; the rest are a click away on the topic pages. */
const SECTION_FACTS = 6;

export async function renderBrain(main, { rest }) {
  const topic = rest[0] ? decodeURIComponent(rest[0]) : null;
  main.replaceChildren(h('div', { class: 'page' }, loading('Loading your brain…')));

  if (state.q.length < SEARCH_MIN) state.q = '';
  const [agentsRes, data, handoffsRes, activityRes, handoverRes] = await Promise.all([api.agents(), api.brain({ topic }), api.handoffs(),
    api.activity().catch(() => ({ events: [] })), api.handover().catch(() => ({ handover: null }))]);
  setNeedsALook(data.needs_a_look);

  // First run (round-11 pick 2B): an empty brain, or a setup still open in this browser, follows the terminal.
  if (!topic && showFirstRun({ empty: isEmpty(data, handoffsRes), stored: readFlag() })) {
    return renderFirstRun(main, { agentsRes, data, onNeeds: setNeedsALook, onDone: rerender });
  }

  // ---------------------------------------------------------------- layout
  const sidebar = h('nav', { class: 'topics', 'aria-label': 'Topics' });
  const handoverSlot = h('div', { class: 'handover-slot' });
  const liveSlot = h('div', { class: 'live-slot' });
  const progress = h('div', { class: 'progress-slot' });
  const bar = h('div', { class: 'needs-slot' });
  const conflictSlot = h('div', { class: 'conflict-slot' });
  // Spec 6.23 (round-12 pick A): the current focus, right under the title on the profile.
  const focusSlot = h('div', { class: 'focus-slot' });
  const title = h('h1', { class: `brain-title${topic ? '' : ' brain-title-profile'}`, tabindex: '-1' }, topic ? topicLabel(topic) : PROFILE_TITLE);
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
      handoverSlot,
      liveSlot,
      progress,
      bar,
      h('div', { class: 'brain-head' },
        Object.assign(title, { id: 'brain-title' }),
        h('label', { class: 'search' }, icon('search'), search)),
      focusSlot,
      conflictSlot,
      list)),
  drawerRoot);

  // current: the page (sidebar counts, review, this topic's facts). found: search results, or null. A search only asks
  // for its matches (FTS), never the page again.
  let current = data;
  let found = null;
  let handoffs = handoffsRes;
  let handover = handoverRes.handover;
  // The profile's "Needs a look" question: held saves that disagree with a live fact (from /api/review).
  let conflicts = [];
  let timer;
  let asked = 0;
  if (state.q) void runSearch();
  await loadConflicts();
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

  async function loadConflicts() {
    if (topic || !current.needs_a_look) { conflicts = []; return; }
    try {
      conflicts = (await api.review()).items.filter((it) => it.kind === 'save' && it.conflict && it.fact);
    } catch { conflicts = []; } // the bar below still offers the review
  }

  async function reload() {
    try {
      let ho;
      [current, handoffs, ho] = await Promise.all([api.brain({ topic }), api.handoffs(), api.handover().catch(() => ({ handover }))]);
      handover = ho.handover;
      await loadConflicts();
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
    unseen = new Set(handover?.facts.map((f) => f.id) ?? []);
    paintHandover(handoverSlot, handover, () => { for (const id of unseen) fresh.delete(id); handover = null; void reload(); });
    paintSidebar(sidebar, current, topic);
    paintProgress(progress, handoffs.active, reload);
    paintBar(bar, current.needs_a_look, reload);
    const openFact = (fact, row) => openDetail(drawerRoot, fact.id, row, reload);
    const profile = !topic && !state.q;
    paintConflicts(conflictSlot, profile ? conflicts : [], reload, () => { state.reviewOpen = true; state.reviewIndex = 0; state.focus = 'review'; paintBar(bar, current.needs_a_look, reload); bar.scrollIntoView?.({ block: 'nearest' }); });
    if (profile && (current.facts.length || current.focus)) focusSlot.replaceChildren(focusStrip(current.focus ?? null, reload));
    else focusSlot.replaceChildren();
    if (profile && (current.facts.length || current.focus)) paintProfile(list, current, openFact);
    else {
      const shown = state.q && found ? { ...current, facts: found } : current;
      paintList(list, shown, topic, openFact, loadMore);
    }
    // The last item was decided and the review closed: focus the page heading, not <body>.
    if (state.focus && !current.needs_a_look) { state.focus = null; title.focus(); }
  }
  paint();

  // The Live card (round-11 pick 1B): every LIVE_POLL_MS while the tab is visible. A fact an agent saves meanwhile
  // reloads the list, where it shows with a small orange dot for NEW_FOR_MS (round 13: no more orange rows).
  let lastEvent = activityRes.events[0]?.id ?? 0;
  let liveTimer = null;
  let stopped = false;
  paintLive(liveSlot, activityRes.events);
  async function pollLive() {
    if (stopped) return;
    if (!document.hidden) {
      try {
        const r = await api.activity();
        if (stopped) return;
        const added = newlySaved(r.events, lastEvent);
        lastEvent = r.events[0]?.id ?? lastEvent;
        paintLive(liveSlot, r.events);
        if (added.length) {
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
    // Held ones wait for the user's OK: "2 waiting" (round 13), not a 0. The page's "needs a look" bar reviews them.
    [['skills', 'Skills', data.skills_count ?? 0, data.skills_held ?? 0, 'book'], ['routines', 'Routines', data.routines_count ?? 0, data.routines_held ?? 0, 'clock']].map(([key, label, count, held, ico], i) => {
      const on = section === key;
      const shown = sideCount(count, held);
      return h('li', { class: i === 0 ? 'topic-section-sep' : null },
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

// ---------------------------------------------------------------- profile (round-11 pick 3B)

/**
 * The default view (under the focus strip): Decisions and Lessons (spec 6.23, round-12 pick A), then Who you
 * are, How you work, Projects, Stack, Rules and Other, each fact with its source chip.
 */
function paintProfile(el, data, open) {
  const sections = groupProfile(data);
  el.replaceChildren(h('div', { class: 'profile' },
    kindCard('decisions', 'Decisions', 'decision', data.decisions, data.decisions_count, open),
    kindCard('lessons', 'Lessons', 'alert', data.lessons, data.lessons_count, open),
    sections.map((s) => {
    const facts = s.facts.slice(0, SECTION_FACTS);
    const hidden = s.total - facts.length;
    const from = mostlyFrom(facts);
    return h('section', { class: `profile-card profile-${s.key}`, 'aria-labelledby': `profile-${s.key}` },
      h('div', { class: 'profile-head' }, h('h2', { class: 'profile-title', id: `profile-${s.key}` }, icon(s.icon, 24), s.title),
        from ? h('p', { class: 'profile-from' }, `mostly from ${from}`) : null),
      h('ul', { class: 'profile-list' }, facts.map((f) => clampItem(profileFact(f, open), true))),
      // Every topic of the section, with its count: the full list (Load more, editing) is its topic page.
      h('p', { class: 'profile-topics' }, hidden > 0 ? `${hidden} more in ` : 'In ',
        s.topics.map((t, i) => [i ? ', ' : '', h('a', { href: `#/brain/${encodeURIComponent(t.topic)}` }, `${topicLabel(t.topic)} (${t.count})`)])));
  })));
}

/**
 * "Current focus: Launch the beta this week. … Edit · Clear · set 2 days ago" (round-12 pick A). Edit is inline; after
 * 14 days the strip turns stale and asks to update or clear it. With no focus: a quiet "Set focus".
 */
function focusStrip(focus, reload) {
  const strip = h('section', { class: 'focus-strip', 'aria-label': 'Current focus' });
  const act = async (btn, fn, message) => {
    btn.disabled = true;
    try {
      const r = await fn();
      if (r.event_id) toast(message, { eventId: r.event_id, onUndone: reload });
      await reload();
    } catch (e) { toast(e.message, { error: true }); btn.disabled = false; }
  };
  const show = () => {
    strip.className = `focus-strip${focus?.stale ? ' is-stale' : ''}${focus ? '' : ' is-empty'}`;
    if (!focus) {
      strip.replaceChildren(icon('target', 24),
        h('p', { class: 'focus-text' }, h('strong', {}, 'Current focus: '), h('span', { class: 'muted' }, 'none. One or two lines on what you work toward now, read by every agent.')),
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

/** The Decisions or Lessons card: each with its why and date, and its source chip. Nothing when there are none. */
function kindCard(key, title, iconName, items, count, open) {
  if (!items?.length) return null;
  let expanded = false;
  const list = h('ul', { class: 'profile-list' });
  const foot = h('p', { class: 'profile-topics' });
  const paintItems = () => {
    const shown = expanded ? items : items.slice(0, SECTION_FACTS);
    list.replaceChildren(...shown.map((f) => clampItem(kindFact(f, open), true)));
    const more = items.length - shown.length;
    const beyond = Math.max(0, (count ?? items.length) - items.length);
    foot.replaceChildren(
      more > 0 ? h('button', { type: 'button', class: 'link-btn', onclick: () => { expanded = true; paintItems(); } }, `Show ${more} more`) : null,
      beyond > 0 ? `${more > 0 ? ' · ' : ''}${beyond} older: search to find them` : null);
    foot.hidden = !more && !beyond;
  };
  paintItems();
  return h('section', { class: `profile-card profile-${key}`, 'aria-labelledby': `profile-${key}` },
    h('h2', { class: 'profile-title', id: `profile-${key}` }, icon(iconName, 24), title), list, foot);
}

function kindFact(f, open) {
  const who = f.source.agent_name ?? 'Unknown agent';
  const isNew = isNewFact(f);
  const more = f.sources_count > 1 ? ` +${f.sources_count - 1}` : '';
  const row = h('button', { type: 'button', class: `profile-fact kind-fact${isNew ? ' is-new' : ''}`, title: f.source.excerpt ? `“${f.source.excerpt}”` : null },
    h('span', { class: 'profile-bullet', 'aria-hidden': isNew ? null : 'true' }, isNew ? h('span', { class: 'sr-only' }, 'New: ') : null),
    h('span', { class: 'profile-body' },
      h('span', { class: 'kind-text' }, h('span', { class: 'clamp' }, f.text),
        f.pinned ? h('span', { class: 'chip chip-sm' }, 'Pinned') : null,
        f.old ? h('span', { class: 'tag-old', title: `Not confirmed since ${shortDate(f.last_confirmed_at)}` }, 'old') : null),
      h('span', { class: 'kind-why' }, whyLine(f)),
      h('span', { class: 'source-chip' }, mark(f.source.agent_kind ?? (f.source.agent_id === null ? 'user' : null), who, 'xs'),
        `${who}${more} · ${age(f.created_at)}`)));
  row.addEventListener('click', () => open(f, row));
  return row;
}

function profileFact(f, open) {
  const who = f.source.agent_name ?? 'Unknown agent';
  const isNew = isNewFact(f);
  const more = f.sources_count > 1 ? ` +${f.sources_count - 1}` : '';
  const row = h('button', { type: 'button', class: `profile-fact${isNew ? ' is-new' : ''}`, title: f.source.excerpt ? `“${f.source.excerpt}”` : null },
    h('span', { class: 'profile-bullet', 'aria-hidden': isNew ? null : 'true' }, isNew ? h('span', { class: 'sr-only' }, 'New: ') : null),
    h('span', { class: 'profile-body' },
      h('span', { class: 'profile-text' }, h('span', { class: 'clamp' }, f.text),
        f.pinned ? h('span', { class: 'chip chip-sm' }, 'Pinned') : null,
        f.old ? h('span', { class: 'tag-old', title: `Not confirmed since ${shortDate(f.last_confirmed_at)}` }, 'old') : null),
      f.changed_from ? h('span', { class: 'fact-changed' }, `changed from ${f.changed_from.text}`) : null,
      h('span', { class: 'source-chip' }, mark(f.source.agent_kind ?? (f.source.agent_id === null ? 'user' : null), who, 'xs'),
        `${who}${more} · ${age(f.created_at)}`)));
  row.addEventListener('click', () => open(f, row));
  return row;
}

/**
 * "Needs a look: Claude Code says pnpm, Codex says npm. Which is right?" for the first held save that disagrees
 * with a live fact, with one-tap answers (keep the live one = dismiss, keep the new one = approve). Keep both and
 * Edit stay in the full review (more()).
 */
function paintConflicts(slot, items, reload, more) {
  const item = items[0];
  if (!item) { slot.replaceChildren(); return; }
  const oldF = item.conflict;
  const newF = item.fact;
  const short = conflictLabels(oldF.text, newF.text);
  const same = oldF.source.agent_id === newF.source.agent_id;
  const decide = async (btn, action, message) => {
    btn.disabled = true;
    try {
      const r = await api.decide(newF.id, action);
      toast(message, { eventId: r.event_id, onUndone: reload });
      await reload();
    } catch (e) { toast(e.message, { error: true }); btn.disabled = false; }
  };
  const answer = (f, label, main, action) => {
    const btn = h('button', {
      type: 'button', class: `btn ${main ? 'btn-orange' : 'btn-outline'} ${short ? 'conflict-short' : 'conflict-long'}`,
      'aria-label': `Keep: ${f.text}`, onclick: () => decide(btn, action, `Kept “${f.text}”.`),
    }, short ? label : [mark(f.source.agent_kind, by(f), 'xs'), h('span', {}, f.text)]);
    return btn;
  };
  const question = short
    ? (same ? `${by(oldF)} said ${short.a}, now says ${short.b}. Which is right?` : `${by(oldF)} says ${short.a}, ${by(newF)} says ${short.b}. Which is right?`)
    : (same ? `${by(oldF)} wants to change a fact. Which is right?` : `${by(oldF)} and ${by(newF)} disagree. Which is right?`);
  slot.replaceChildren(h('section', { class: 'conflict', role: 'region', 'aria-label': 'Needs a look' },
    h('div', { class: 'conflict-q' }, icon('alert', 26),
      h('div', {}, h('p', {}, h('strong', {}, 'Needs a look: '), question),
        short ? h('p', { class: 'conflict-about' }, `“${oldF.text}” or “${newF.text}”`) : null)),
    h('div', { class: `conflict-answers${short ? '' : ' is-long'}` },
      answer(oldF, short?.a, true, 'dismiss'), answer(newF, short?.b, false, 'approve')),
    h('p', { class: 'conflict-more' },
      items.length > 1 ? `${items.length - 1} more ${items.length === 2 ? 'disagreement' : 'disagreements'} · ` : '',
      h('button', { type: 'button', class: 'link-btn', onclick: more }, 'Keep both, edit, or see everything that needs a look'))));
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
  else if (item.kind === 'focus') view = heldFocusView(item, reload);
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

/** An agent's change to the focus the user (or another agent) set, or a text that reads like an instruction. */
function heldFocusView(item, reload) {
  const f = item.focus;
  const act = async (action, message) => {
    try {
      const r = await api.focusAction(f.id, action);
      toast(message, { eventId: r.event_id, onUndone: reload });
      state.reviewIndex = 0;
      state.focus = 'review';
      reload();
    } catch (e) { toast(e.message, { error: true }); }
  };
  const clearing = f.action === 'clear';
  const now = f.replaces && !clearing ? h('p', { class: 'review-meta' }, `Now: “${f.replaces.text}”`) : null;
  return h('div', { class: 'review review-held' },
    h('div', { class: 'review-card' },
      h('p', { class: 'review-flag', title: f.flag_reason ?? null }, h('span', { class: 'chip' }, clearing ? 'Clear focus?' : 'New focus?'),
        h('span', {}, clearing ? `${f.set_by.name} asked to clear your focus` : /Would change the focus/.test(f.flag_reason ?? '') && !/Reads like/.test(f.flag_reason ?? '')
          ? `${f.set_by.name} wants to change the current focus` : plainReason(f.flag_reason))),
      h('p', { class: 'review-text review-text-sm' }, f.text),
      now,
      h('p', { class: 'review-meta' }, `From ${f.set_by.name} · ${day(f.created_at)}`)),
    h('div', { class: 'review-actions' },
      h('button', { type: 'button', class: 'btn btn-main', onclick: () => act('dismiss', clearing ? 'Kept your focus.' : 'Dismissed. Agents keep the current focus.') }, clearing ? 'Keep it' : 'Dismiss'),
      h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => act('approve', clearing ? 'Focus cleared.' : 'Approved. Every agent reads the new focus.') }, clearing ? 'Clear it' : 'Approve')));
}

/** A held skill from an agent (flagged, or an update to someone else's): name, "use when" and the steps. Dismiss is the safe default. */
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

/** A held routine from an agent (flagged, changes someone else's, or names another runner). */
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
  if (/sending data outside|move data out/.test(reason)) {
    const quote = /sending data outside: (".+?")(?: |$)/.exec(reason)?.[1];
    return `Reads like sending data outside${quote ? `: ${quote}` : ''}`;
  }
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
  // Spec 6.23: a decision's why (a lesson's "what it broke") and the project it belongs to, under the title.
  const whyView = f.why || f.project ? h('p', { class: 'detail-why' },
    f.why ? [h('strong', {}, f.type === 'lesson' ? 'What it broke: ' : 'Why: '), f.why] : null,
    f.project ? h('span', { class: 'muted' }, `${f.why ? ' · ' : ''}Project: ${f.project}`) : null) : null;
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
