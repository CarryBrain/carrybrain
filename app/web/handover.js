// A new agent's first-day handover (spec 7.4, round 13, picks A + B): one quiet row in the Brain page's to-do panel
// (round 15) instead of thirty loud rows ("Grok Bot handed over 30 things · Review them · Keep all"), and the review at
// #/review-new: every fact under its section, Keep / Edit / Remove each, Split one that bundles several. The facts
// are live already, so the words are Keep / Remove (audit fix); its skills and routines that wait are in Needs a look.
// The helpers at the top have no DOM, so test/handover.test.ts runs them in Node.

import { api } from './api.js';
import { SECTIONS, sectionFor } from './profile.js';
import { openReviewFilter } from './review.js';
import { ago, h, icon, loading, mark, plural, toast, topicLabel } from './ui.js';

// ---------------------------------------------------------------- helpers (no DOM)

/** Words a sentence may end with that are not the end of a sentence. */
const ABBREV = /(?:^|\s|\()(?:e\.g|i\.e|etc|vs|approx|mr|mrs|ms|dr|st|no)\.$/i;

const tidy = (p) => {
  let s = p.trim().replace(/^(?:and|but|also)\s+/i, '').replace(/[;,:]\s*$/, '');
  // "you often ask…" -> "You often ask…", but never "iOS" -> "IOS".
  if (/^\p{Ll}\p{Ll}/u.test(s)) s = s[0].toUpperCase() + s.slice(1);
  return /[.!?]["”')]?$/.test(s) ? s : `${s}.`;
};

/**
 * The facts a text bundles, one per sentence or "; " clause: "Uses pnpm; deploys on Fly. Ships on Fridays." ->
 * ["Uses pnpm.", "Deploys on Fly.", "Ships on Fridays."]. One part (the text itself) when it can't be split cleanly.
 */
export function splitFacts(text) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  const parts = [];
  let start = 0;
  const re = /([.!?]["”')]?)\s+(?=["“(]?[\p{Lu}\p{N}])|;\s+/gu;
  for (let m; (m = re.exec(s));) {
    const end = m.index + (m[1]?.length ?? 0);
    const piece = s.slice(start, end);
    if (m[1] && ABBREV.test(piece)) continue; // "e.g. Goals" is one sentence
    parts.push(piece);
    start = m.index + m[0].length;
  }
  parts.push(s.slice(start));
  const clean = parts.map((p) => p.trim()).filter(Boolean);
  // A piece of one word ("Yes.") is not a fact on its own: then it is one fact.
  if (clean.length < 2 || clean.some((p) => p.split(' ').length < 2)) return [s];
  return clean.map(tidy);
}

/** How long "Grok Bot handed over 30 things" stays in the Brain page's to-do line. */
export const HANDOVER_NEWS_MS = 2 * 86_400_000;

/** "Grok Bot handed over 30 things" */
export const handoverLine = (ho) => `${ho.agent.name} handed over ${plural(ho.count, 'thing')}`;

/**
 * The Brain page's to-do line (round 15), each part only when it applies: "1 needs a look · Grok Bot handed over 38
 * things", "3 need a look", "Grok Bot handed over 38 things", or '' (no line at all).
 */
export function todoText(count, ho, now = Date.now()) {
  const parts = [];
  if (count > 0) parts.push(`${count} ${count === 1 ? 'needs' : 'need'} a look`);
  // Round 18: the handover is news for a day or two (its facts are live already); after that the line is only what
  // waits. The to-do panel still lists it with Review them and Keep all.
  if (ho && !(now - Date.parse(ho.at) >= HANDOVER_NEWS_MS)) parts.push(handoverLine(ho));
  return parts.join(' · ');
}

/** "Grok Bot told CarryBrain 30 things. Keep what's right." */
export const reviewTitle = (name, n) => `${name} told CarryBrain ${plural(n, 'thing')}. Keep what’s right.`;

/** The facts under the profile's section titles (Who you are, How you work…), in that order; empty ones left out. */
export function groupBySection(facts) {
  const by = new Map(SECTIONS.map((s) => [s.key, []]));
  for (const f of facts ?? []) by.get(sectionFor(f.topic)).push(f);
  return SECTIONS.map((s) => ({ key: s.key, title: s.title, facts: by.get(s.key) })).filter((g) => g.facts.length);
}

/**
 * The handover's skills and routines that wait in Needs a look (from /api/review items), for one line on the review:
 * { total, text: '1 skill and 2 routines', group: the Needs a look chip to open ('skills', 'routines' or 'all') }.
 */
export function alsoWaiting(items, agentId) {
  const skills = (items ?? []).filter((it) => it.kind === 'skill' && it.skill?.source?.agent_id === agentId).length;
  const routines = (items ?? []).filter((it) => it.kind === 'routine' && it.routine?.source?.agent_id === agentId).length;
  const text = [skills ? plural(skills, 'skill') : null, routines ? plural(routines, 'routine') : null].filter(Boolean).join(' and ');
  return { total: skills + routines, text, group: skills && routines ? 'all' : skills ? 'skills' : 'routines' };
}

/** Review progress: how many rows have an answer, and how many still wait. */
export function progress(rows) {
  const done = rows.filter((r) => r.state).length;
  return { done, left: rows.length - done, total: rows.length };
}

// ---------------------------------------------------------------- the Brain page's to-do panel (round 15)

/** One quiet row in the to-do panel: "Grok Bot handed over 38 things · Review them · Keep all". onSeen: after Keep all. */
export function handoverRow(ho, onSeen) {
  const seen = h('button', {
    type: 'button', class: 'link-btn',
    onclick: async () => {
      seen.disabled = true;
      try {
        await api.handoverSeen(ho.agent.id, ho.at);
        toast(`Kept all. ${ho.agent.name}’s facts stay in your brain.`);
        onSeen?.();
      } catch (e) { toast(e.message, { error: true }); seen.disabled = false; }
    },
  }, 'Keep all');
  const dot = () => h('span', { 'aria-hidden': 'true' }, ' · ');
  return h('div', { class: 'todo-handover', role: 'group', 'aria-label': `New from ${ho.agent.name}` },
    mark(ho.agent.kind, ho.agent.name, 'xs'),
    h('p', {}, handoverLine(ho), h('span', { class: 'muted' }, ` · ${ago(ho.at)}`), dot(),
      h('a', { href: '#/review-new' }, 'Review them'), dot(), seen));
}

// ---------------------------------------------------------------- the review (pick B): #/review-new

export async function renderReviewNew(main) {
  main.replaceChildren(h('div', { class: 'page' }, loading('Loading what your agent handed over…')));
  const [{ handover: ho }, review] = await Promise.all([api.handover(), api.review().catch(() => ({ items: [] }))]);
  if (!ho) {
    main.replaceChildren(h('div', { class: 'page page-narrow' }, h('div', { class: 'list-empty' },
      h('p', { class: 'list-empty-title' }, 'Nothing new to review.'),
      h('p', { class: 'muted' }, h('a', { href: '#/brain' }, 'Back to your brain')))));
    return null;
  }

  // One row per fact the agent saved. state: null (waits), 'kept', 'edited', 'removed' or 'split'.
  const rows = ho.facts.map((f) => ({ f, state: null, parts: null, editing: false }));
  const title = h('h1', { class: 'ho-title', id: 'ho-title', tabindex: '-1' }, reviewTitle(ho.agent.name, rows.length));
  const fill = h('span', { class: 'ho-fill' });
  const count = h('p', { class: 'ho-count', 'aria-live': 'polite' });
  const groups = h('div', { class: 'ho-groups' });
  const keepRest = h('button', { type: 'button', class: 'btn btn-orange', onclick: () => finish(true) });
  const done = h('button', { type: 'button', class: 'btn btn-outline', onclick: () => finish(false) }, 'Finish later');
  // The skills and routines it listed that wait for the OK are not facts: one line sends to Needs a look, filtered.
  const waiting = alsoWaiting(review.items, ho.agent.id);
  const also = waiting.total ? h('p', { class: 'ho-also' }, `${ho.agent.name} also listed ${waiting.text} that ${waiting.total === 1 ? 'waits' : 'wait'} for your OK. `,
    h('a', { href: '#/brain', onclick: () => openReviewFilter(waiting.group) }, 'Review in Needs a look')) : null;

  async function finish(keepOthers) {
    const p = progress(rows);
    keepRest.disabled = true;
    done.disabled = true;
    try {
      // Kept is the default (the facts are live already): "Keep the other M", or Done with nothing left, closes it.
      if (keepOthers || !p.left) await api.handoverSeen(ho.agent.id, ho.at);
      if (keepOthers && p.left) toast(`Kept the other ${p.left}. ${ho.agent.name}’s handover is reviewed.`);
      location.hash = '#/brain';
    } catch (e) { toast(e.message, { error: true }); keepRest.disabled = false; done.disabled = false; }
  }

  function paint() {
    const p = progress(rows);
    fill.style.setProperty('--done', `${Math.round((p.done / p.total) * 100)}%`);
    count.textContent = `${p.done} of ${p.total} reviewed`;
    keepRest.textContent = `Keep the other ${p.left}`;
    keepRest.hidden = !p.left;
    done.textContent = p.left ? 'Finish later' : 'Done';
    done.className = `btn ${p.left ? 'btn-outline' : 'btn-orange'}`;
    groups.replaceChildren(...groupBySection(rows.map((r) => r.f)).map((g) => h('section', { class: 'ho-group', 'aria-labelledby': `ho-${g.key}` },
      h('h2', { class: 'ho-group-title', id: `ho-${g.key}` }, g.title),
      h('ul', { class: 'ho-list' }, g.facts.map((f) => rowView(rows.find((r) => r.f === f)))))));
  }

  /** Runs a change, toasts it with Undo (the server's event), and puts the row back on Undo. */
  async function act(row, fn, message, after) {
    const before = { f: row.f, state: row.state, parts: row.parts };
    try {
      const r = await fn();
      after(r);
      row.editing = false;
      paint();
      focusRow(row.f.id);
      toast(message, { eventId: r.event_id, onUndone: () => { Object.assign(row, before); paint(); } });
    } catch (e) { toast(e.message, { error: true }); }
  }

  function rowView(row) {
    const f = row.f;
    const parts = splitFacts(f.text);
    // tabindex -1: focus comes back to the row after a change that leaves it without buttons (removed, split).
    const li = h('li', { class: `ho-row${row.state ? ` is-${row.state}` : ''}`, 'data-id': f.id, tabindex: '-1' });
    const tag = h('span', { class: 'chip chip-sm ho-tag' }, topicLabel(f.topic));

    if (row.editing) {
      const ta = h('textarea', { class: 'editor', rows: 3, maxlength: 500, 'aria-label': 'Fact text' });
      ta.value = f.text;
      const save = () => act(row, () => api.editFact(f.id, { text: ta.value }), 'Saved your version.', (r) => { row.f = r.fact; row.state = 'edited'; });
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save();
        if (e.key === 'Escape') { row.editing = false; paint(); }
      });
      li.append(h('div', { class: 'ho-main' }, ta,
        h('div', { class: 'ho-edit-actions' },
          h('button', { type: 'button', class: 'btn btn-main btn-sm', onclick: save }, 'Save'),
          h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: () => { row.editing = false; paint(); } }, 'Cancel'))));
      queueMicrotask(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); });
      return li;
    }

    if (row.state === 'split') {
      li.append(h('div', { class: 'ho-main' },
        h('p', { class: 'ho-note' }, icon('check', 16), `Split into ${row.parts.length} facts`),
        h('ul', { class: 'ho-parts' }, row.parts.map((x) => h('li', {}, x.text)))), tag, h('span', { class: 'ho-actions' }));
      return li;
    }

    const removed = row.state === 'removed';
    const kept = row.state === 'kept' || row.state === 'edited';
    const canSplit = !row.state && parts.length > 1;
    li.append(
      h('div', { class: 'ho-main' },
        h('p', { class: 'ho-text' }, removed ? h('s', {}, f.text) : f.text),
        canSplit ? h('p', { class: 'ho-hint' }, `This holds ${parts.length} facts`, h('span', { 'aria-hidden': 'true' }, ' · '),
          h('button', {
            type: 'button', class: 'link-btn ho-split', 'aria-label': `Split into ${parts.length} facts: ${f.text}`,
            onclick: () => act(row, () => api.splitFact(f.id, parts), `Split into ${parts.length} facts.`, (r) => { row.state = 'split'; row.parts = r.facts; }),
          }, 'Split')) : null,
        removed ? h('p', { class: 'ho-note' }, 'Removed. Agents no longer see it.') : null,
        row.state === 'edited' ? h('p', { class: 'ho-note' }, icon('check', 16), 'Your version') : null),
      tag,
      removed ? h('span', { class: 'ho-actions' }) : h('div', { class: 'ho-actions' },
        h('button', {
          type: 'button', class: `icon-btn ho-keep${kept ? ' is-on' : ''}`, 'aria-label': `Keep: ${f.text}`, 'aria-pressed': String(kept),
          disabled: row.state === 'edited',
          onclick: () => { row.state = row.state === 'kept' ? null : 'kept'; paint(); focusRow(f.id, '.ho-keep'); },
        }, icon('check', 18)),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Edit: ${f.text}`, onclick: () => { row.editing = true; paint(); } }, icon('edit', 18)),
        h('button', {
          type: 'button', class: 'icon-btn', 'aria-label': `Remove: ${f.text}`,
          onclick: () => act(row, () => api.editFact(f.id, { status: 'forgotten' }), 'Removed. Agents no longer see it.', () => { row.state = 'removed'; }),
        }, icon('x', 18))));
    return li;
  }

  /** After a repaint, keyboard focus goes back to the row (or one of its buttons), never to <body>. */
  function focusRow(id, sel = null) {
    const li = groups.querySelector(`.ho-row[data-id="${id}"]`);
    ((sel && li?.querySelector(`${sel}:not([disabled])`)) || li?.querySelector('.ho-actions button') || li)?.focus();
  }

  main.replaceChildren(h('div', { class: 'page ho-page' },
    h('div', { class: 'ho-head' }, mark(ho.agent.kind, ho.agent.name, 'md'), title),
    h('div', { class: 'ho-progress' }, h('span', { class: 'ho-track', 'aria-hidden': 'true' }, fill), count),
    also,
    groups,
    h('div', { class: 'ho-foot' }, keepRest, done)));
  paint();
  title.focus();
  return null;
}
