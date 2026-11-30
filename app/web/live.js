// The Brain page's Live card (spec 7.2, round-11 pick 1B): the latest reads and saves, each with the agent's logo,
// asked for every few seconds while the tab is visible. A fact an agent just saved is marked "New" in the list.
// The helpers at the top have no DOM, so test/live.test.ts runs them in Node.

import { ago, h, mark, plural } from './ui.js';

export const LIVE_POLL_MS = 5000;
/** The card says "Live" (green dot) while the newest event is this recent, else "Recently". */
export const LIVE_FRESH_MS = 15 * 60_000;
/** How long a fact an agent just saved keeps its "New" tag. */
export const NEW_FOR_MS = 30_000;
export const LIVE_LINES = 3;
const TEXT_MAX = 80;

/** "A long fact…" at a word, at most max characters. */
export function clip(text, max = TEXT_MAX) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max / 2 ? cut.slice(0, sp) : cut).replace(/[\s.,;:]+$/, '')}…`;
}

/**
 * The card's lines: newest first, at most n. Reads in a row by the same agent are one line (the newest), so a busy
 * agent doesn't fill the card; saves are always their own line.
 */
export function liveLines(events, n = LIVE_LINES) {
  const out = [];
  for (const e of events ?? []) {
    const prev = out[out.length - 1];
    if (prev && e.kind !== 'save' && prev.kind === e.kind && prev.agent.id === e.agent.id) continue;
    out.push(e);
    if (out.length >= n) break;
  }
  return out;
}

/** What a line says after the agent's name. */
export function liveText(e) {
  if (e.kind === 'read') return ['read your brain', e.count ? plural(e.count, 'fact') : null];
  if (e.kind === 'search') return ['searched your brain', e.count ? plural(e.count, 'fact') : 'nothing found'];
  const f = e.fact;
  if (f?.status === 'held') return ['saved something that needs a look'];
  if (!f?.text) return ['saved a fact'];
  return [`${e.merged ? 'also said' : 'saved'} “${clip(f.text)}”`];
}

/** 'live' while the newest event is recent, 'recent' before that, null when there is nothing to show. */
export function liveState(events, now = Date.now()) {
  const newest = events?.[0];
  if (!newest) return null;
  return now - Date.parse(newest.at) <= LIVE_FRESH_MS ? 'live' : 'recent';
}

/** Live facts that agents saved after event afterId (the newest one seen before): they get the "New" tag. */
export function newlySaved(events, afterId) {
  if (afterId === null || afterId === undefined) return [];
  return (events ?? []).filter((e) => e.id > afterId && e.kind === 'save' && e.fact?.status === 'live').map((e) => e.fact.id);
}

/** Draws the card into slot (empty when nothing happened yet). */
export function paintLive(slot, events, now = new Date()) {
  const state = liveState(events, now.getTime());
  if (!state) { slot.replaceChildren(); return; }
  const lines = liveLines(events);
  slot.replaceChildren(h('section', { class: `live is-${state}`, 'aria-labelledby': 'live-title' },
    h('h2', { class: 'live-title', id: 'live-title' }, h('span', { class: 'live-dot', 'aria-hidden': 'true' }), state === 'live' ? 'Live' : 'Recently'),
    h('ul', { class: 'live-list' }, lines.map((e) => {
      const [what, extra] = liveText(e);
      return h('li', { class: 'live-row' },
        mark(e.agent.kind, e.agent.name, 'sm'),
        h('p', { class: 'live-line' },
          h('span', { class: 'live-who' }, e.agent.name),
          h('span', { class: 'live-what' }, ` ${what}`),
          extra ? h('span', { class: 'live-meta' }, ` · ${extra}`) : null,
          h('span', { class: 'live-meta' }, ` · ${ago(e.at, now)}`)));
    }))));
}
