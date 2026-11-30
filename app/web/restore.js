// Restore a day (spec 10 and 11; round-6 picks A → B → C). Backend: src/restore.ts, README "Backups and restore".
//   A  #/more/restore   the restore points: "Today, now" (current), each day, and "Before the restore" points
//   B  confirm           "Go back to 27 Nov?" with Now vs that day side by side, then Restore → "Restoring…" → reload
//   C  banner            on every screen while the last restore can be undone: "Your brain is back to 27 Nov",
//                        Undo restore (confirmed inline), "available until 6 Dec". Dismissing hides it for the session.

import { api, retryDelay } from './api.js';
import { h, icon, loading, plural, shortDate } from './ui.js';

/** The backend keeps the undo for 7 days (UNDO_WINDOW_MS in src/restore.ts). */
export const UNDO_DAYS = 7;

// ---------------------------------------------------------------- text (pure, tested in test/web.test.ts)

const pad = (n) => String(n).padStart(2, '0');

/** "03:00", in the viewer's time zone. */
export const clockTime = (iso) => { const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); }

/** The calendar day a "day:YYYY-MM-DD" point names, as a local Date (the server names it by its own day). */
function pointDay(point) {
  const m = /^day:(\d{4})-(\d{2})-(\d{2})$/.exec(point.id ?? '');
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(point.at);
}

const daysBefore = (d, now) => Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000);

/** The row label: "Today, now", "Today, 03:00", "Yesterday, 28 Nov", "27 Nov", "Before the restore on 28 Nov, 14:02". */
export function pointName(point, now = new Date()) {
  if (point.kind === 'now') return 'Today, now';
  if (point.kind === 'before_restore') return `Before the restore on ${shortDate(point.at, now)}, ${clockTime(point.at)}`;
  const d = pointDay(point);
  const n = daysBefore(d, now);
  if (n <= 0) return `Today, ${clockTime(point.at)}`;
  if (n === 1) return `Yesterday, ${shortDate(d.toISOString(), now)}`;
  return shortDate(d.toISOString(), now);
}

/** The short name, for buttons and the confirm: "27 Nov", "today, 03:00", "28 Nov, 14:02" (a before-restore point). */
export function pointShort(point, now = new Date()) {
  if (point.kind === 'before_restore') return `${shortDate(point.at, now)}, ${clockTime(point.at)}`;
  const d = pointDay(point);
  if (daysBefore(d, now) <= 0) return `today, ${clockTime(point.at)}`;
  return shortDate(d.toISOString(), now);
}

/** "118 facts · 5 skills · 3 routines", or '' when the counts aren't known. */
export function countsText(counts) {
  if (!counts) return '';
  return [plural(counts.facts, 'fact'), plural(counts.skills, 'skill'), plural(counts.routines, 'routine')].join(' · ');
}

/** "Everything after 27 Nov 03:00 is set aside. You can undo this for 7 days." */
export function setAsideNote(point, now = new Date()) {
  return `Everything after ${shortDate(point.at, now)} ${clockTime(point.at)} is set aside. You can undo this for ${UNDO_DAYS} days.`;
}

/**
 * What the banner says while a restore can be undone, or null. undo.point is the point the brain went back to
 * ("day:…", or "pre:<id>" after a restore to a before-restore point, or after an undo, or "r2:<file>" after an
 * operator restored a pre-restore file from R2).
 */
export function bannerInfo(list, now = new Date()) {
  const undo = list?.undo;
  if (!undo || Date.parse(undo.undo_until) <= now.getTime()) return null;
  const point = list.points?.find((p) => p.id === undo.point);
  let to;
  if (undo.point.startsWith('day:')) to = point ? pointShort(point, now) : pointShort({ kind: 'day', id: undo.point, at: undo.at }, now);
  else if (undo.point.startsWith('r2:')) to = 'a saved backup';
  else to = point ? `before the restore on ${pointShort(point, now)}` : 'how it was before the restore';
  const facts = list.points?.find((p) => p.kind === 'now')?.counts?.facts;
  return {
    key: `${undo.id}:${undo.kind}`,
    text: `Your brain is back to ${to}`,
    facts: typeof facts === 'number' ? plural(facts, 'fact') : '',
    button: undo.kind === 'undo' ? 'Put the restore back' : 'Undo restore',
    until: `available until ${shortDate(undo.undo_until, now)}`,
  };
}

// ---------------------------------------------------------------- restarting and reloading

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Waits until the brain answers again: on Workers the restore restarts it, so /api/session answers 503 (Retry-After)
 * or not at all for a moment. Polls with a short backoff. Resolves true when it's back, false after `timeoutMs`.
 */
export async function waitForBrain({ timeoutMs = 120_000, fetchFn = fetch } = {}) {
  const until = Date.now() + timeoutMs;
  await sleep(400);
  for (let attempt = 0; Date.now() < until; attempt++) {
    let retryAfter = null;
    try {
      const res = await fetchFn('/api/session', { headers: { 'X-CarryBrain': '1' }, credentials: 'same-origin', cache: 'no-store' });
      if (res.ok) return true;
      retryAfter = res.headers.get('Retry-After');
    } catch { /* restarting: try again */ }
    await sleep(retryDelay(attempt, retryAfter));
  }
  return false;
}

/** Reloads the app on the Brain screen, where the banner says what happened. */
function reloadToBrain() {
  history.replaceState(null, '', '#/brain');
  location.reload();
}

/** The "Restoring…" state: replaces the screen, announces itself, waits for the brain, then reloads. */
export async function showRestoring(main, { title, text }) {
  hideBanner();
  const status = h('div', { class: 'restoring-status', role: 'status', 'aria-live': 'polite' });
  const heading = h('h1', { class: 'page-title', tabindex: '-1' }, title);
  main.replaceChildren(h('div', { class: 'page page-narrow' },
    h('div', { class: 'restore-card restoring' }, h('span', { class: 'spinner spinner-lg', 'aria-hidden': 'true' }), heading, status)));
  heading.focus();
  status.append(h('p', { class: 'muted' }, text));
  const back = await waitForBrain();
  if (back) { reloadToBrain(); return; }
  status.replaceChildren(
    h('p', { class: 'muted' }, 'This is taking longer than usual. Your restore is saved; reload to see your brain.'),
    h('button', { type: 'button', class: 'btn btn-main btn-sm restoring-reload', onclick: reloadToBrain }, 'Reload'));
}

// ---------------------------------------------------------------- C: the banner

const HIDDEN_KEY = 'carrybrain.restoreBannerHidden';
const bannerEl = () => document.getElementById('restore-banner');

function hiddenFor(key) { try { return sessionStorage.getItem(HIDDEN_KEY) === key; } catch { return false; } }
function hideFor(key) { try { sessionStorage.setItem(HIDDEN_KEY, key); } catch { /* private mode: hidden until reload */ } }

export function hideBanner() { const el = bannerEl(); if (el) { el.hidden = true; el.replaceChildren(); } }

/** Fetches the restore points and paints the banner. Quiet on any error (501 in local dev, an older server). */
export async function refreshBanner() {
  try { paintBanner(await api.restorePoints()); } catch { hideBanner(); }
}

export function paintBanner(list) {
  const el = bannerEl();
  if (!el) return;
  const info = bannerInfo(list);
  if (!info || hiddenFor(info.key)) { hideBanner(); return; }

  const line = h('p', { class: 'restore-banner-text' },
    h('span', { class: 'dot dot-orange', 'aria-hidden': 'true' }),
    h('span', {}, info.text, info.facts ? h('span', { class: 'muted' }, ` · ${info.facts}`) : null));
  const actions = h('div', { class: 'restore-banner-actions' });
  const dismiss = h('button', {
    type: 'button', class: 'icon-btn restore-banner-close', 'aria-label': 'Hide this message',
    onclick: () => { hideFor(info.key); hideBanner(); document.getElementById('main')?.focus(); },
  }, icon('x', 16));

  const showActions = () => {
    const undoBtn = h('button', { type: 'button', class: 'btn btn-main btn-sm', onclick: confirmUndo }, info.button);
    actions.replaceChildren(undoBtn, h('span', { class: 'restore-banner-until muted' }, info.until));
    return undoBtn;
  };
  function confirmUndo() {
    const err = h('p', { class: 'field-error restore-banner-error', role: 'alert' });
    const go = h('button', {
      type: 'button', class: 'btn btn-main btn-sm',
      onclick: async () => {
        go.disabled = true;
        cancel.disabled = true;
        err.textContent = '';
        try {
          await api.undoRestore();
          showRestoring(document.getElementById('main'), {
            title: 'Undoing the restore…',
            text: 'Your brain is going back to how it was just before the restore. This page reloads by itself.',
          });
        } catch (e) {
          err.textContent = restoreError(e);
          go.disabled = false;
          cancel.disabled = false;
          if (e.retryAfter) holdFor(go, e.retryAfter);
        }
      },
    }, info.button);
    const cancel = h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: () => showActions().focus() }, 'Cancel');
    const q = h('p', { class: 'restore-banner-q' },
      info.button === 'Undo restore' ? 'Undo the restore? Your brain goes back to how it was just before it.' : 'Put the restore back?');
    actions.replaceChildren(q, go, cancel, err);
    go.focus();
  }

  el.replaceChildren(h('div', { class: 'restore-banner-in' }, line, actions, dismiss));
  showActions();
  el.hidden = false;
}

// ---------------------------------------------------------------- errors

/** A 429 says when to try again; the rest say what the server said. */
export function restoreError(e) {
  if (e.status === 429) {
    const s = Number(e.retryAfter);
    const when = Number.isFinite(s) && s > 0 ? (s >= 90 ? `in ${Math.ceil(s / 60)} minutes` : `in ${plural(Math.ceil(s), 'second')}`) : 'in a moment';
    return `One restore every 2 minutes. Try again ${when}.`;
  }
  return e.message;
}

/** Keeps a button disabled until Retry-After has passed. */
function holdFor(btn, retryAfter) {
  const s = Number(retryAfter);
  if (!Number.isFinite(s) || s <= 0) return;
  btn.disabled = true;
  setTimeout(() => { btn.disabled = false; }, Math.min(s, 300) * 1000);
}

// ---------------------------------------------------------------- A and B: the page

export async function renderRestore(main) {
  main.replaceChildren(h('div', { class: 'page page-narrow' }, loading()));
  let list;
  try {
    list = await api.restorePoints();
  } catch (e) {
    if (e.status !== 501) throw e;
    main.replaceChildren(page({ lede: false },
      h('div', { class: 'restore-card restore-off' },
        h('span', { class: 'restore-off-icon', 'aria-hidden': 'true' }, icon('history', 22)),
        h('h2', { class: 'section-title' }, "Restore isn't available in local dev"),
        h('p', { class: 'muted' }, 'Going back to a day needs the nightly snapshots or point-in-time recovery that a deployed CarryBrain keeps. Your brain is fine, and nothing is lost.'))));
    return null;
  }
  paintBanner(list);
  listView(main, list, null);
  return null;
}

function page({ lede = true }, ...children) {
  return h('div', { class: 'page page-narrow' },
    h('div', { class: 'import-top' }, h('a', { class: 'import-back', href: '#/more' }, icon('back', 16), 'More')),
    h('h1', { class: 'page-title restore-title' }, 'Restore a day'),
    lede ? h('p', { class: 'muted restore-lede' }, 'Go back to how your brain was on any of the last 30 days. You can undo it.') : null,
    ...children);
}

function listView(main, list, focusId) {
  const now = new Date();
  const current = list.points.find((p) => p.kind === 'now');
  const points = list.points.filter((p) => p.kind !== 'now');
  let selected = null;
  const rows = new Map();

  const select = (id) => {
    if (selected === id) return;
    selected = id;
    for (const [pid, r] of rows) {
      const on = pid === id;
      r.li.classList.toggle('is-selected', on);
      r.btn.classList.toggle('btn-main', on);
      r.btn.classList.toggle('btn-quiet', !on);
      r.day.classList.toggle('sr-only', !on);
    }
  };

  const row = (p) => {
    const counts = countsText(p.counts);
    const text = h('p', { class: 'restore-row-text' },
      h('span', { class: 'restore-when' }, pointName(p, now)),
      counts ? h('span', { class: 'restore-counts muted' }, counts) : null);
    if (p.kind === 'now') return h('li', { class: 'restore-row is-current' }, text, h('span', { class: 'status' }, 'current'));
    const day = h('span', { class: 'sr-only' }, ` ${pointShort(p, now)}`);
    const btn = h('button', {
      type: 'button', class: 'btn btn-quiet btn-sm restore-btn',
      onfocus: () => select(p.id),
      onclick: () => confirmView(main, list, p),
    }, h('span', {}, 'Restore', day));
    const li = h('li', { class: `restore-row${p.kind === 'before_restore' ? ' is-before' : ''}`, onclick: (e) => { if (e.target === btn || btn.contains(e.target)) return; select(p.id); } }, text, btn);
    rows.set(p.id, { li, btn, day });
    return li;
  };

  const items = [current ? row(current) : null, ...points.map(row)];
  const empty = points.length ? null : h('p', { class: 'restore-empty muted' }, icon('clock', 18), "Restore points appear after your brain's first night.");
  main.replaceChildren(page({}, h('ul', { class: 'more-list restore-list', 'aria-label': 'Restore points' }, items), empty));
  if (focusId && rows.has(focusId)) { rows.get(focusId).btn.focus(); select(focusId); }
}

function confirmView(main, list, point) {
  const now = new Date();
  const current = list.points.find((p) => p.kind === 'now');
  const name = pointShort(point, now);
  const title = point.kind === 'before_restore' ? 'Go back to before the restore?' : `Go back to ${name}?`;
  const col = (label, counts) => h('div', { class: 'compare-col' },
    h('p', { class: 'compare-label' }, label),
    counts
      ? h('ul', { class: 'compare-counts' }, h('li', {}, plural(counts.facts, 'fact')), h('li', {}, plural(counts.skills, 'skill')), h('li', {}, plural(counts.routines, 'routine')))
      : h('p', { class: 'compare-counts muted' }, 'Counts not recorded for this day'));

  const err = h('p', { class: 'field-error', role: 'alert' });
  const heading = h('h1', { class: 'restore-confirm-title', id: 'restore-confirm-title', tabindex: '-1' }, title);
  const cancel = h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => back() }, 'Cancel');
  const go = h('button', {
    type: 'button', class: 'btn btn-main',
    onclick: async () => {
      go.disabled = true;
      cancel.disabled = true;
      err.textContent = '';
      try {
        await api.restoreTo(point.id);
        document.removeEventListener('keydown', onKey);
        showRestoring(main, {
          title: `Restoring ${name}…`,
          text: `Your brain is going back to ${point.kind === 'before_restore' ? `before the restore on ${name}` : name}. This page reloads by itself.`,
        });
      } catch (e) {
        err.textContent = restoreError(e);
        go.disabled = false;
        cancel.disabled = false;
        if (e.retryAfter) holdFor(go, e.retryAfter);
      }
    },
  }, `Restore ${name}`);

  function back() {
    document.removeEventListener('keydown', onKey);
    listView(main, list, point.id);
  }
  function onKey(e) {
    if (e.key === 'Escape' && !cancel.disabled && main.contains(heading)) back();
    else if (!main.contains(heading)) document.removeEventListener('keydown', onKey);
  }
  document.addEventListener('keydown', onKey);

  main.replaceChildren(h('div', { class: 'page page-narrow page-confirm' },
    h('div', { class: 'import-top' }, h('a', { class: 'import-back', href: '#/more/restore', onclick: (e) => { e.preventDefault(); back(); } }, icon('back', 16), 'Restore a day')),
    h('section', { class: 'restore-card restore-confirm', 'aria-labelledby': 'restore-confirm-title' },
      heading,
      point.kind === 'before_restore' ? h('p', { class: 'muted' }, `Back to how it was just before the restore on ${name}.`) : null,
      h('div', { class: 'compare' },
        col('Now', current?.counts),
        h('span', { class: 'compare-arrow', 'aria-hidden': 'true' }, icon('arrow', 22)),
        col(point.kind === 'before_restore' ? 'Before restore' : capitalize(name), point.counts)),
      h('p', { class: 'restore-note muted' }, setAsideNote(point, now)),
      err,
      h('div', { class: 'restore-confirm-actions' }, cancel, go))));
  heading.focus();
}

const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
