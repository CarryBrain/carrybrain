// "Needs a look" (round 14, spec 7.5): one compact list of everything that waits for the owner. Filter chips by kind,
// rows with a checkbox, Approve / Dismiss per row and for the selection (one event, one Undo), and a row opens in
// place to show all of it. The Brain page shows every kind, folded under its to-do line (round 15); the Skills and
// Routines pages show only theirs.
// Words (audit fix, one pair per meaning): something that waits and isn't live yet is Approve / Dismiss; something
// live you are checking (a request to remove it, the weekly "Still true?", a handover) is Keep / Remove.
// Items that are not plain approve-or-dismiss (two agents disagree, a remove request, "Still true?") have no
// checkbox: a remove request and "Still true?" answer Keep / Remove on the row; a disagreement opens with Choose.

import { api } from './api.js';
import { renderMarkdown } from './md.js';
import { day, errorBox, h, loading, mark, monthYear, sourceKindLabel, toast } from './ui.js';

/** The filter chips, in order. "All" comes first; a kind shows only when something of it waits. */
export const GROUPS = [['facts', 'Facts'], ['skills', 'Skills'], ['routines', 'Routines'], ['focus', 'Focus'], ['portrait', 'Portrait'], ['handoffs', 'Handoffs']];

/** The server's cap on one bulk Approve or Dismiss (MAX_BULK_REVIEW in src/brain.ts). */
export const MAX_BULK = 100;

/** Hold reasons that are a real flag (shown in orange): instructions, data going out, scripts, web or tool sources. */
const FLAG_RE = /Reads like|Combines a link|Runs a script|sending data|move data out|ignore earlier rules|shell command|credential|web page|tool result/i;

// Kept across re-renders and pages: the chip, what is ticked and what is open.
// items: the last /api/review list, drawn at once while a fresh one loads. focusHead: focus the heading (or the Brain
// page's to-do line) after a decision. count / stale: the count the list was fetched for, and whether a decision made it old.
const state = { filter: 'all', selected: new Set(), expanded: new Set(), items: null, focusHead: false, count: '', stale: true };

// The Brain page's to-do panel (round 15): closed by default, open or closed remembered per browser.
const OPEN_KEY = 'cb-todo-open';
let openMem = null;
/** Whether the to-do panel is open. */
export function todoOpen() {
  try { return (localStorage.getItem(OPEN_KEY) ?? openMem) === '1'; } catch { return openMem === '1'; }
}
export function setTodoOpen(open) {
  openMem = open ? '1' : '0';
  try { localStorage.setItem(OPEN_KEY, openMem); } catch { /* memory only */ }
}
/** True once after a decision: the page puts keyboard focus back on its heading or to-do line. */
export function takeReviewFocus() {
  const f = state.focusHead;
  state.focusHead = false;
  return f;
}

const by = (f) => f.source.agent_name ?? 'an agent';

/** One short line from the server's hold reasons, e.g. "Reads like an instruction from a web page". */
export function plainReason(reason, conflict = false, short = false) {
  if (!reason) return 'Waiting for your OK.';
  const from = /web page/.test(reason) ? 'from a web page' : /tool result/.test(reason) ? 'from a tool result' : '';
  if (/sending data outside|move data out/.test(reason)) {
    const quote = /sending data outside: (".+?")(?: |$)/.exec(reason)?.[1];
    return `Reads like sending data outside${quote && !short ? `: ${quote}` : ''}`;
  }
  const instruction = /Reads like|Combines a link|Runs a script/.test(reason);
  const changes = !conflict && /Would change/.test(reason);
  let line = instruction ? `Reads like an instruction${from ? ` ${from}` : ' to agents'}` : from ? `Came ${from}` : '';
  if (changes) line = line ? `${line}, and would change another agent's fact` : "Would change another agent's fact";
  return line || reason;
}

/** The row's reason: orange and in plain words for a real flag, else a grey "From Grok Bot · today". */
function reasonFor(flagReason, who, at, now) {
  if (flagReason && FLAG_RE.test(flagReason)) return { text: plainReason(flagReason, false, true), flag: true };
  return { text: `From ${who} · ${day(at, now)}`, flag: false };
}

/**
 * What a row shows for one /api/review item: key, group (the chip), tag, title, one grey line, the reason, and bulk
 * ({kind, id} for /api/review/bulk, or null when the item needs its own answer).
 */
export function reviewRow(item, now = new Date()) {
  if (item.kind === 'skill') {
    const s = item.skill;
    return {
      key: `skill:${s.id}`, group: 'skills', tag: 'Skill', title: s.name, sub: s.description,
      reason: reasonFor(s.flag_reason, s.source.agent_name, s.created_at, now), bulk: { kind: 'skill', id: s.id },
    };
  }
  if (item.kind === 'routine') {
    const r = item.routine;
    return {
      key: `routine:${r.id}`, group: 'routines', tag: 'Routine', title: r.name, sub: `${r.schedule} · run by ${r.owner.name}`,
      reason: reasonFor(r.flag_reason, r.source.name, r.created_at, now), bulk: { kind: 'routine', id: r.id },
    };
  }
  if (item.kind === 'handoff') {
    const ho = item.handoff;
    return {
      key: `handoff:${ho.id}`, group: 'handoffs', tag: 'Handoff', title: ho.text, sub: `For ${ho.project}`,
      reason: reasonFor(ho.flag_reason, ho.from.name, ho.created_at, now), bulk: { kind: 'handoff', id: ho.id },
    };
  }
  if (item.kind === 'focus') {
    const f = item.focus;
    const clearing = f.action === 'clear';
    return {
      key: `focus:${f.id}`, group: 'focus', tag: 'Focus', title: clearing ? 'Clear the current focus' : f.text,
      sub: f.replaces ? `Now: “${f.replaces.text}”` : null,
      reason: reasonFor(f.flag_reason, f.set_by.name, f.created_at, now), bulk: { kind: 'focus', id: f.id },
    };
  }
  if (item.kind === 'portrait') {
    const p = item.portrait;
    const clearing = p.action === 'clear';
    return {
      key: `portrait:${p.id}`, group: 'portrait', tag: 'Portrait', title: clearing ? 'Clear your portrait' : p.text,
      sub: p.replaces ? `Now: “${p.replaces.text}”` : null,
      reason: reasonFor(p.flag_reason, p.set_by.name, p.created_at, now), bulk: { kind: 'portrait', id: p.id },
    };
  }
  const f = item.fact;
  if (item.kind === 'stale') {
    return {
      key: `stale:${f.id}`, group: 'facts', tag: 'Still true?', title: f.text, sub: `Not confirmed since ${monthYear(f.last_confirmed_at)}`,
      reason: { text: `Saved by ${by(f)} · ${day(f.created_at, now)}`, flag: false }, bulk: null,
    };
  }
  if (item.kind === 'forget') {
    return {
      key: `fact:${f.id}`, group: 'facts', tag: 'Remove?', title: item.target ? item.target.text : f.text, sub: `${by(f)} asked to remove this`,
      reason: { text: `From ${by(f)} · ${day(f.created_at, now)}`, flag: false }, bulk: null,
    };
  }
  if (item.conflict) {
    const same = item.conflict.source.agent_id === f.source.agent_id;
    return {
      key: `fact:${f.id}`, group: 'facts', tag: 'Fact', title: f.text,
      sub: `${same ? 'Would change' : 'Disagrees with'}: “${item.conflict.text}”`,
      reason: reasonFor(f.flag_reason, by(f), f.created_at, now), bulk: null,
    };
  }
  return {
    key: `fact:${f.id}`, group: 'facts', tag: 'Fact', title: f.text, sub: null,
    reason: reasonFor(f.flag_reason, by(f), f.created_at, now), bulk: { kind: 'fact', id: f.id },
  };
}

/** Rows per chip: { all, facts, skills, ... }. */
export function groupCounts(rows) {
  const counts = { all: rows.length };
  for (const [g] of GROUPS) counts[g] = 0;
  for (const r of rows) counts[r.group]++;
  return counts;
}

/** The chips to show: All, then each kind that has something waiting. */
export function chipsFor(counts) {
  return [['all', 'All'], ...GROUPS.filter(([g]) => counts[g] > 0)].map(([g, label]) => ({ group: g, label, count: counts[g] }));
}

/** The ticked rows that can still be acted on, in list order, at most MAX_BULK. */
export function bulkItems(rows, selected) {
  return rows.filter((r) => r.bulk && selected.has(r.key)).slice(0, MAX_BULK).map((r) => r.bulk);
}

/** The toast after a bulk action: "Approved 14", "Dismissed 1". */
export const bulkMessage = (action, n) => `${action === 'approve' ? 'Approved' : 'Dismissed'} ${n}`;

/** The fact editor (also the detail panel's). */
export function editor(value) {
  const ta = h('textarea', { class: 'editor', rows: 2, maxlength: 500, 'aria-label': 'Fact text' });
  ta.value = value;
  return ta;
}

/** A row decided elsewhere on the page (the focus strip): drop it from the cached list and fetch it again. */
export function forgetReviewRow(key) {
  state.items = (state.items ?? []).filter((it) => reviewRow(it).key !== key);
  state.stale = true;
}

/** Opens the list on one kind ('skills', 'routines'…), e.g. from a handover review. */
export function openReviewFilter(group) {
  setTodoOpen(true);
  state.filter = group ?? 'all';
}

// ---------------------------------------------------------------- the list

/**
 * The Skills and Routines pages' "Needs a look": that kind only, no chips, always open. count: how many wait (the
 * header's number, before the list loads). reload: repaints the page after a decision.
 */
export function paintBar(slot, count, reload, { only }) {
  if (!count) { slot.replaceChildren(); return; }
  const headId = `needs-title-${only}`;
  const title = h('h2', { class: 'needs-title', id: headId, tabindex: '-1' }, 'Needs a look', h('span', { class: 'needs-count' }, String(count)));
  const body = h('div', { class: 'needs-body' });
  slot.replaceChildren(h('section', { class: 'needs', 'aria-labelledby': headId }, h('div', { class: 'needs-head' }, title), body));
  if (takeReviewFocus()) title.focus();
  paintNeeds(body, count, reload, { only });
}

/**
 * The list itself, drawn into body (the Brain page's to-do panel, or paintBar). only: one kind, no chips. hide: a row
 * key asked elsewhere on the page (the focus strip asks an agent's focus suggestion), left out here.
 */
export function paintNeeds(body, count, reload, { only = null, hide = null } = {}) {
  const draw = (items) => paintList(body, hide ? items.filter((it) => reviewRow(it).key !== hide) : items, { only, reload, repaint: () => draw(items) });
  if (state.items) draw(state.items); else body.replaceChildren(loading());
  // A search or a repaint with the same count keeps the list; a decision (done) or a new count fetches it again.
  if (state.items && !state.stale && state.count === `${only}:${count}`) return;
  state.stale = false;
  state.count = `${only}:${count}`;
  api.review().then((r) => {
    state.items = r.items;
    if (body.isConnected) draw(r.items);
  }).catch((e) => { if (body.isConnected && !state.items) body.replaceChildren(errorBox(e.message, () => paintNeeds(body, count, reload, { only, hide }))); });
}

function paintList(body, items, { only, reload, repaint }) {
  const now = new Date();
  const all = items.map((item) => ({ item, row: reviewRow(item, now) }));
  const scoped = only ? all.filter((x) => x.row.group === only) : all;
  const counts = groupCounts(scoped.map((x) => x.row));
  if (!only && state.filter !== 'all' && !counts[state.filter]) state.filter = 'all';
  const shown = only || state.filter === 'all' ? scoped : scoped.filter((x) => x.row.group === state.filter);
  // Forget ticks and open rows that are gone (decided elsewhere, or by an Undo).
  const keys = new Set(all.map((x) => x.row.key));
  for (const k of [...state.selected]) if (!keys.has(k)) state.selected.delete(k);
  for (const k of [...state.expanded]) if (!keys.has(k)) state.expanded.delete(k);

  // After a decision: drop the decided rows at once (the fresh list follows), then repaint the page.
  const done = async (message, eventId, decided) => {
    toast(message, { eventId, onUndone: () => { state.stale = true; reload(); } });
    state.items = (state.items ?? []).filter((it) => !decided.includes(reviewRow(it, now).key));
    state.focusHead = true;
    state.stale = true;
    await reload();
  };

  const selectable = shown.filter((x) => x.row.bulk);
  const picked = bulkItems(shown.map((x) => x.row), state.selected);
  const bulk = async (action, btn) => {
    btn.disabled = true;
    try {
      const r = await api.reviewBulk(action, picked);
      const decided = picked.map((it) => `${it.kind}:${it.id}`);
      for (const k of decided) state.selected.delete(k);
      await done(bulkMessage(action, r.count), r.event_id, decided);
    } catch (e) { toast(e.message, { error: true }); btn.disabled = false; }
  };

  const chips = !only && chipsFor(counts).length > 2 ? h('div', { class: 'needs-chips', role: 'group', 'aria-label': 'Show' },
    chipsFor(counts).map((c) => h('button', {
      type: 'button', class: `needs-chip${state.filter === c.group ? ' is-on' : ''}`, 'aria-pressed': String(state.filter === c.group),
      onclick: () => { state.filter = c.group; repaint(); body.querySelector('.needs-chip.is-on')?.focus(); },
    }, c.label, h('span', { class: 'needs-chip-n' }, String(c.count))))) : null;

  const allOn = selectable.length > 0 && selectable.every((x) => state.selected.has(x.row.key));
  const someOn = selectable.some((x) => state.selected.has(x.row.key));
  const selectAll = h('input', {
    type: 'checkbox', id: 'needs-all', checked: allOn, disabled: !selectable.length,
    onchange: (e) => {
      for (const x of selectable) { if (e.currentTarget.checked) state.selected.add(x.row.key); else state.selected.delete(x.row.key); }
      repaint();
      body.querySelector('#needs-all')?.focus();
    },
  });
  selectAll.indeterminate = someOn && !allOn;
  const n = picked.length;
  const approveAll = h('button', { type: 'button', class: 'btn btn-orange btn-sm', disabled: !n, onclick: (e) => bulk('approve', e.currentTarget) }, n ? `Approve ${n}` : 'Approve');
  const dismissAll = h('button', { type: 'button', class: 'btn btn-outline btn-sm', disabled: !n, onclick: (e) => bulk('dismiss', e.currentTarget) }, 'Dismiss');
  const toolbar = h('div', { class: 'needs-toolbar' },
    h('label', { class: 'needs-all', for: 'needs-all' }, selectAll, 'Select all'),
    approveAll, dismissAll,
    h('span', { class: 'needs-selected', 'aria-live': 'polite' }, n ? `${n} selected` : ''));

  const pickable = selectable.length > 1;
  const list = h('ul', { class: `needs-list${pickable ? ' is-pickable' : ''}` }, shown.map(({ item, row }) => rowView(item, row, { repaint, done, body, pickable })));
  // Select all and the bulk buttons only help with two or more: one row has its own Approve and Dismiss.
  body.replaceChildren(...[chips, pickable ? toolbar : null, list].filter(Boolean));
}

function rowView(item, row, { repaint, done, body, pickable }) {
  const open = state.expanded.has(row.key);
  const id = `nrow-${row.key.replace(':', '-')}`;
  const check = row.bulk && pickable
    ? h('input', {
      type: 'checkbox', class: 'nrow-check', checked: state.selected.has(row.key), 'aria-label': `Select ${row.tag}: ${row.title}`,
      onchange: (e) => {
        if (e.currentTarget.checked) state.selected.add(row.key); else state.selected.delete(row.key);
        repaint();
        body.querySelector(`#${id} .nrow-check`)?.focus();
      },
    })
    : null;
  const toggle = () => {
    if (state.expanded.has(row.key)) state.expanded.delete(row.key); else state.expanded.add(row.key);
    repaint();
    body.querySelector(`#${id} .nrow-main`)?.focus();
  };
  const act = async (btn, run, message) => {
    btn.disabled = true;
    try {
      const r = await run();
      state.selected.delete(row.key);
      state.expanded.delete(row.key);
      await done(message, r.event_id, [row.key]);
    } catch (e) { toast(e.message, { error: true }); btn.disabled = false; }
  };
  const one = singleActions(item);
  const actions = one.keep
    // Something live you are checking: Keep (the strong one) or Remove, right on the row.
    ? [h('button', { type: 'button', class: 'nrow-btn nrow-approve', 'aria-label': `Keep: ${row.title}`, onclick: (e) => act(e.currentTarget, one.keep, one.kept) }, 'Keep'),
      h('button', { type: 'button', class: 'nrow-btn', 'aria-label': `Remove: ${row.title}`, onclick: (e) => act(e.currentTarget, one.remove, one.removed) }, 'Remove')]
    : row.bulk
    // A flagged item may be an attack: Dismiss is the strong button there, Approve the quiet one.
    ? [h('button', { type: 'button', class: `nrow-btn${row.reason.flag ? '' : ' nrow-approve'}`, 'aria-label': `Approve: ${row.title}`, onclick: (e) => act(e.currentTarget, one.approve, one.approved) }, row.reason.flag ? 'Approve anyway' : 'Approve'),
      h('button', { type: 'button', class: `nrow-btn${row.reason.flag ? ' nrow-approve' : ''}`, 'aria-label': `Dismiss: ${row.title}`, onclick: (e) => act(e.currentTarget, one.dismiss, one.dismissed) }, 'Dismiss')]
    : [h('button', { type: 'button', class: 'nrow-btn nrow-approve', 'aria-expanded': String(open), 'aria-controls': `${id}-detail`, onclick: toggle }, open ? 'Close' : 'Choose')];
  const detail = open ? h('div', { class: 'nrow-detail', id: `${id}-detail` }, detailView(item, act)) : null;
  return h('li', { class: `nrow${open ? ' is-open' : ''}`, id },
    h('div', { class: 'nrow-line' },
      check,
      h('span', { class: 'nrow-tag' }, row.tag),
      h('button', { type: 'button', class: 'nrow-main', 'aria-expanded': String(open), 'aria-controls': `${id}-detail`, onclick: toggle },
        h('span', { class: 'nrow-title' }, row.title),
        row.sub ? h('span', { class: 'nrow-sub' }, row.sub) : null),
      h('span', { class: `nrow-reason${row.reason.flag ? ' is-flag' : ''}` }, row.reason.text),
      h('span', { class: 'nrow-actions' }, actions)),
    detail);
}

/**
 * A row's own answers: Approve and Dismiss for something waiting; Keep and Remove (keep, kept, remove, removed) for
 * something live being checked: an agent's request to remove a fact, and "Still true?". Exported for the focus strip.
 */
export function singleActions(item) {
  if (item.kind === 'forget') {
    return {
      keep: () => api.decide(item.fact.id, 'dismiss'), kept: 'Kept. Agents still know it.',
      remove: () => api.decide(item.fact.id, 'approve'), removed: 'Removed. It stays in history.',
    };
  }
  if (item.kind === 'stale') {
    return {
      keep: () => api.decide(item.fact.id, 'keep'), kept: 'Kept. Marked as still true.',
      remove: () => api.decide(item.fact.id, 'forget'), removed: 'Removed. It stays in history.',
    };
  }
  if (item.kind === 'skill') {
    const s = item.skill;
    return {
      approve: () => api.skillAction(s.id, 'approve'), approved: item.update_of ? `Approved. Every agent uses v${s.version} now.` : 'Approved. Every agent can use it now.',
      dismiss: () => api.skillAction(s.id, 'dismiss'), dismissed: 'Dismissed. No agent will see it.',
    };
  }
  if (item.kind === 'routine') {
    return {
      approve: () => api.routineAction(item.routine.id, 'approve'), approved: 'Approved. It is on the Routines list.',
      dismiss: () => api.routineAction(item.routine.id, 'dismiss'), dismissed: 'Dismissed. It stays off the list.',
    };
  }
  if (item.kind === 'handoff') {
    return {
      approve: () => api.handoffAction(item.handoff.id, 'approve'), approved: 'Approved. The next agent picks it up.',
      dismiss: () => api.handoffAction(item.handoff.id, 'dismiss'), dismissed: 'Dismissed. No agent will see it.',
    };
  }
  if (item.kind === 'focus') {
    const clearing = item.focus.action === 'clear';
    return {
      approve: () => api.focusAction(item.focus.id, 'approve'), approved: clearing ? 'Focus cleared.' : 'Approved. Every agent reads the new focus.',
      dismiss: () => api.focusAction(item.focus.id, 'dismiss'), dismissed: clearing ? 'Kept your focus.' : 'Dismissed. Agents keep the current focus.',
    };
  }
  if (item.kind === 'portrait') {
    const clearing = item.portrait.action === 'clear';
    return {
      approve: () => api.portraitAction(item.portrait.id, 'approve'), approved: clearing ? 'Portrait cleared.' : 'Approved. Every agent reads the new portrait.',
      dismiss: () => api.portraitAction(item.portrait.id, 'dismiss'), dismissed: clearing ? 'Kept your portrait.' : 'Dismissed. Agents keep the current portrait.',
    };
  }
  return {
    approve: () => api.decide(item.fact.id, 'approve'), approved: 'Approved. Every agent can read it now.',
    dismiss: () => api.decide(item.fact.id, 'dismiss'), dismissed: 'Dismissed. It never reached your agents.',
  };
}

// ---------------------------------------------------------------- an open row: everything, before deciding

function detailView(item, act) {
  const decide = (btn, action, opts, message) => act(btn, () => api.decide(item.fact.id, action, opts), message);
  if (item.kind === 'skill') return skillDetail(item);
  if (item.kind === 'routine') return routineDetail(item);
  if (item.kind === 'handoff') return handoffDetail(item);
  if (item.kind === 'focus') return focusDetail(item);
  if (item.kind === 'portrait') return portraitDetail(item);
  if (item.kind === 'stale') return staleView(item, decide);
  if (item.kind === 'forget') return forgetView(item, decide);
  if (item.conflict) return conflictView(item, decide);
  return heldView(item, decide);
}

const meta = (...parts) => h('p', { class: 'review-meta' }, ...parts);
const why = (reason, text) => (reason ? h('p', { class: 'nrow-why', title: reason }, text ?? plainReason(reason)) : null);

function skillDetail(item) {
  const s = item.skill;
  const upd = item.update_of;
  return h('div', { class: 'review review-skill' },
    upd ? h('p', { class: 'nrow-why' }, `Would update ${upd.name} (v${upd.version}, by ${upd.source.agent_name})`) : null,
    s.flag_reason && FLAG_RE.test(s.flag_reason) ? why(s.flag_reason) : null,
    h('p', { class: 'skill-use' }, `Use when: ${s.description}`),
    h('div', { class: 'review-skill-body' }, renderMarkdown(s.body, { headingLevel: 4 })),
    meta(mark(s.source.agent_kind, s.source.agent_name, 'xs'),
      `From ${s.source.agent_name}${s.source.via === 'file_import' || s.source.via === 'import' ? ' · imported from a SKILL.md' : ''} · ${day(s.created_at)}`));
}

function routineDetail(item) {
  const r = item.routine;
  const old = item.update_of;
  const line = (label, value) => h('div', { class: 'nrow-dl' }, h('dt', {}, label), h('dd', {}, value));
  return h('div', { class: 'review' },
    old ? h('div', { class: 'nrow-change' },
      h('p', {}, h('span', { class: 'muted' }, 'Now: '), `${old.schedule} · ${old.name} · run by ${old.owner.name}`),
      h('p', {}, h('span', { class: 'muted' }, 'Would be: '), `${r.schedule} · ${r.name} · run by ${r.owner.name}`)) : null,
    h('dl', { class: 'nrow-dls' },
      line('When', `${r.schedule}${r.cron ? ` (${r.cron})` : ''}`),
      line('Run by', r.owner.name),
      r.skill ? line('Uses', r.skill.name) : null,
      line('Listed by', r.source.name)),
    why(r.flag_reason, r.flag_reason?.replace(/^Routine from an agent that needs a look\.\s*/, '') || null),
    meta(`${r.source.name} · ${day(r.created_at)}`));
}

function handoffDetail(item) {
  const ho = item.handoff;
  return h('div', { class: 'review' },
    why(ho.flag_reason),
    h('p', { class: 'nrow-full' }, ho.text),
    meta(`From ${ho.from.name} · for ${ho.project} · ${day(ho.created_at)}`));
}

function focusDetail(item) {
  const f = item.focus;
  const clearing = f.action === 'clear';
  return h('div', { class: 'review' },
    why(f.flag_reason, clearing ? `${f.set_by.name} asked to clear your focus`
      : /Would change the focus/.test(f.flag_reason ?? '') && !/Reads like/.test(f.flag_reason ?? '') ? `${f.set_by.name} wants to change the current focus` : null),
    f.replaces ? h('div', { class: 'nrow-change' },
      h('p', {}, h('span', { class: 'muted' }, 'Now: '), f.replaces.text),
      h('p', {}, h('span', { class: 'muted' }, 'Would be: '), clearing ? 'no focus' : f.text)) : h('p', { class: 'nrow-full' }, f.text),
    meta(`From ${f.set_by.name} · ${day(f.created_at)}`));
}

function portraitDetail(item) {
  const p = item.portrait;
  const clearing = p.action === 'clear';
  return h('div', { class: 'review' },
    why(p.flag_reason, clearing ? `${p.set_by.name} asked to clear your portrait`
      : /Would change the portrait/.test(p.flag_reason ?? '') && !/Reads like/.test(p.flag_reason ?? '') ? `${p.set_by.name} wants to rewrite your portrait` : null),
    p.replaces ? h('div', { class: 'nrow-change' },
      h('p', {}, h('span', { class: 'muted' }, 'Now: '), p.replaces.text),
      h('p', {}, h('span', { class: 'muted' }, 'Would be: '), clearing ? 'no portrait' : p.text)) : h('p', { class: 'nrow-full' }, p.text),
    meta(`From ${p.set_by.name} · ${day(p.created_at)}`));
}

/** A held fact: all of it, why it waits, and Edit ("Save my version"). Approve and Dismiss are on the row. */
function heldView(item, decide) {
  const f = item.fact;
  const text = h('p', { class: 'nrow-full' }, f.text);
  const actions = h('div', { class: 'review-actions' });
  const normal = () => actions.replaceChildren(h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: editing }, 'Edit'));
  const editing = () => {
    const ta = editor(f.text);
    text.replaceWith(ta);
    actions.replaceChildren(
      h('button', { type: 'button', class: 'btn btn-main btn-sm', onclick: (e) => decide(e.currentTarget, 'edit', { text: ta.value }, 'Saved your version.') }, 'Save my version'),
      h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: () => { ta.replaceWith(text); normal(); } }, 'Cancel'));
    ta.focus();
  };
  normal();
  return h('div', { class: 'review review-held' },
    why(f.flag_reason),
    text,
    meta(`From ${by(f)} · ${sourceKindLabel(f.source.source_kind)} · ${day(f.created_at)}`),
    actions);
}

/** Two versions side by side: keep one, keep both, or edit. */
function conflictView(item, decide) {
  const oldF = item.conflict;
  const newF = item.fact;
  const sameAgent = oldF.source.agent_id === newF.source.agent_id;
  const side = (f) => h('div', { class: 'versus-card' },
    h('p', { class: 'versus-meta' }, mark(f.source.agent_kind, by(f), 'xs'), `${by(f)} · ${day(f.created_at)}`),
    h('p', { class: 'versus-text' }, f.text));
  const edit = h('div', { class: 'versus-edit', hidden: true });
  return h('div', { class: 'review review-conflict' },
    h('p', { class: 'nrow-why', title: newF.flag_reason ?? null }, sameAgent ? 'This would change a fact' : 'Two agents disagree',
      newF.flag_reason && FLAG_RE.test(newF.flag_reason) ? `. ${plainReason(newF.flag_reason, true)}` : ''),
    h('div', { class: 'versus' },
      h('div', { class: 'versus-col' }, side(oldF),
        h('button', { type: 'button', class: 'btn btn-main btn-sm btn-block', 'aria-label': `Keep this: ${oldF.text}`, onclick: (e) => decide(e.currentTarget, 'dismiss', {}, `Kept “${oldF.text}”.`) }, 'Keep this')),
      h('span', { class: 'versus-vs', 'aria-hidden': 'true' }, 'vs'),
      h('div', { class: 'versus-col' }, side(newF),
        h('button', { type: 'button', class: 'btn btn-outline btn-sm btn-block', 'aria-label': `Keep this: ${newF.text}`, onclick: (e) => decide(e.currentTarget, 'approve', {}, `Kept “${newF.text}”.`) }, 'Keep this'))),
    h('div', { class: 'versus-more' },
      h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: (e) => decide(e.currentTarget, 'approve', { keep_both: true }, 'Kept both.') }, 'Keep both'),
      h('button', {
        type: 'button', class: 'btn btn-quiet btn-sm',
        onclick: () => {
          const ta = editor(newF.text);
          edit.replaceChildren(ta, h('div', { class: 'review-actions' },
            h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: (e) => decide(e.currentTarget, 'edit', { text: ta.value }, 'Saved your version.') }, 'Save my version'),
            h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: () => { edit.hidden = true; } }, 'Cancel')));
          edit.hidden = false;
          ta.focus();
        },
      }, 'Edit')),
    edit,
    h('p', { class: 'fineprint' }, 'The other one stays in history.'));
}

function forgetView(item, decide) {
  const f = item.fact;
  const target = item.target;
  const said = f.source.excerpt;
  return h('div', { class: 'review review-forget' },
    h('p', { class: 'nrow-full' }, target ? target.text : f.text),
    meta(`Asked by ${by(f)} · ${day(f.created_at)}${said ? ` · “${said}”` : ''}`),
    h('div', { class: 'review-actions' },
      h('button', { type: 'button', class: 'btn btn-main btn-sm', onclick: (e) => decide(e.currentTarget, 'dismiss', {}, 'Kept. Agents still know it.') }, 'Keep'),
      h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: (e) => decide(e.currentTarget, 'approve', {}, 'Removed. It stays in history.') }, 'Remove')));
}

/** "Still true?": the weekly old fact. Keep confirms it, Edit saves a new version, Remove forgets it. */
function staleView(item, decide) {
  const f = item.fact;
  const text = h('p', { class: 'nrow-full' }, f.text);
  const actions = h('div', { class: 'review-actions' });
  const normal = () => actions.replaceChildren(
    h('button', { type: 'button', class: 'btn btn-main btn-sm', onclick: (e) => decide(e.currentTarget, 'keep', {}, 'Kept. Marked as still true.') }, 'Keep'),
    h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: editing }, 'Edit'),
    h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: (e) => decide(e.currentTarget, 'forget', {}, 'Removed. It stays in history.') }, 'Remove'));
  const editing = () => {
    const ta = editor(f.text);
    text.replaceWith(ta);
    actions.replaceChildren(
      h('button', { type: 'button', class: 'btn btn-main btn-sm', onclick: (e) => decide(e.currentTarget, 'edit', { text: ta.value }, 'Updated. Every agent sees the new version.') }, 'Save'),
      h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: () => { ta.replaceWith(text); normal(); } }, 'Cancel'));
    ta.focus();
  };
  normal();
  return h('div', { class: 'review review-stale' },
    text,
    meta(`Saved by ${by(f)} · ${day(f.created_at)}`),
    actions);
}

