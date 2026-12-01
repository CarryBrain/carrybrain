// The Brain page's map (round 16, pick B; the Document | Map toggle): calm bubbles for the areas, sized by how much
// is in them (square root), a soft orange glow on the ones that changed today, the agents that added to each, and a
// side panel with an area's first facts and "See all". Bubbles are buttons (Tab, Enter). On a phone the map is a
// grid of round tiles and the panel sits under it. At most MAX_BUBBLES topics; the rest are one "N more areas".

import { api } from './api.js';
import { PANEL_FACTS, mapBubbles, packCircles } from './brainview.js';
import { ago, errorBox, h, icon, loading, mark, plural } from './ui.js';

/** The open bubble, kept across repaints of the page (null: the biggest area). */
let selected = null;
/** Search waits this long after typing stops, and needs at least two characters (as on the page). */
const SEARCH_DEBOUNCE_MS = 300;

export async function paintMap(el, { focus, open }) {
  el.replaceChildren(loading('Drawing your brain…'));
  let map;
  try { map = await api.brainMap(); } catch (e) {
    if (e.status !== 401) el.replaceChildren(errorBox(e.message, () => paintMap(el, { focus, open })));
    return;
  }
  const bubbles = mapBubbles(map);
  if (!bubbles.some((b) => b.count > 0)) {
    el.replaceChildren(h('div', { class: 'list-empty' }, h('p', { class: 'muted' }, 'Nothing saved yet. Your agents fill the map as you work.')));
    return;
  }
  if (!bubbles.some((b) => b.key === selected)) selected = bubbles.find((b) => b.count > 0)?.key ?? null;

  // Positions: a deterministic packing, scaled to the box (percentages, so it follows the page's width).
  const { circles, box } = packCircles(bubbles.map((b) => b.r));
  const field = h('div', { class: 'map-field' });
  field.style.setProperty('--ratio', String(box.width / Math.max(1, box.height)));
  const panel = h('aside', { class: 'map-panel', 'aria-label': 'Area', id: 'map-panel' });
  const buttons = bubbles.map((b, i) => {
    const c = circles[i];
    const btn = h('button', {
      type: 'button', class: `bubble bubble-${b.kind ?? 'topic'}${b.recent ? ' is-recent' : ''}`, 'data-key': b.key,
      'aria-pressed': String(b.key === selected), 'aria-controls': 'map-panel',
      'aria-label': b.kind === 'empty' ? `${b.label}: nothing yet` : `${b.label}: ${plural(b.count, b.kind === 'more' ? 'fact' : 'fact')}${b.recent ? ', updated today' : ''}`,
      onclick: () => {
        choose(b.key);
        // On a phone the panel is under the tiles: bring it into view.
        if (window.matchMedia?.('(max-width: 960px)').matches) panel.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
      },
    },
    h('span', { class: 'bubble-in' },
      icon(b.icon, 22),
      h('span', { class: 'bubble-name' }, b.label),
      b.kind === 'empty' ? h('span', { class: 'bubble-none' }, 'Nothing yet') : b.kind === 'more' ? null : h('span', { class: 'bubble-count' }, b.count.toLocaleString('en'))),
    b.agents.length ? h('span', { class: 'bubble-agents', 'aria-hidden': 'true' }, b.agents.slice(0, 3).map((a) => mark(a.kind, a.name, 'xs')),
      b.recent ? h('span', { class: 'bubble-dot' }) : null) : null);
    btn.style.setProperty('--x', String((c.x - c.r - box.minX) / box.width));
    btn.style.setProperty('--y', String((c.y - c.r - box.minY) / box.height));
    btn.style.setProperty('--d', String((2 * c.r) / box.width));
    btn.style.setProperty('--dh', String((2 * c.r) / box.height));
    return btn;
  });
  field.append(...buttons);

  const focusLine = focus ? h('p', { class: 'map-focus' }, icon('target', 18), h('span', { class: 'muted' }, 'Current focus: '), h('strong', {}, focus.text)) : null;
  el.replaceChildren(h('div', { class: 'map' }, h('div', { class: 'map-main' }, focusLine, field), panel));

  // ---------------------------------------------------------------- the panel
  const ask = h('input', { type: 'search', class: 'search-input map-ask', placeholder: 'Ask your brain…', 'aria-label': 'Ask your brain', autocomplete: 'off' });
  const askBox = h('label', { class: 'search map-search' }, icon('search'), ask);
  const body = h('div', { class: 'map-panel-body', 'aria-live': 'polite' });
  panel.replaceChildren(askBox, body);
  let seq = 0;
  let timer;
  ask.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { const q = ask.value.trim(); if (q.length >= 2) void runAsk(q); else if (!q) showArea(); }, SEARCH_DEBOUNCE_MS);
  });
  ask.addEventListener('keydown', (e) => { if (e.key === 'Escape' && ask.value) { ask.value = ''; showArea(); } });

  async function runAsk(q) {
    const n = ++seq;
    body.replaceChildren(loading('Searching…'));
    try {
      const r = await api.brain({ q });
      if (n !== seq) return;
      body.replaceChildren(h('p', { class: 'map-panel-sub' }, `${plural(r.facts.length, 'result')} for “${q}”`),
        r.facts.length ? factList(r.facts) : h('p', { class: 'muted' }, 'Nothing matches. Try another word.'));
    } catch (e) { if (n === seq) body.replaceChildren(errorBox(e.message, () => runAsk(q))); }
  }

  function choose(key) {
    selected = key;
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.key === key));
    ask.value = '';
    void showArea();
  }

  const factList = (facts) => h('ul', { class: 'panel-facts' }, facts.map((f) => {
    const who = f.source?.agent_name ?? 'Unknown agent';
    const btn = h('button', { type: 'button', class: 'panel-fact' },
      mark(f.source?.agent_kind ?? (f.source?.agent_id === null ? 'user' : null), who, 'xs'),
      h('span', { class: 'panel-fact-text' }, f.text, h('span', { class: 'sr-only' }, ` (${who})`)));
    btn.addEventListener('click', () => open(f, btn));
    return h('li', {}, btn);
  }));

  async function showArea() {
    const b = bubbles.find((x) => x.key === selected);
    if (!b) { body.replaceChildren(h('p', { class: 'muted' }, 'Pick an area to see what is in it.')); return; }
    const head = h('div', { class: 'panel-head' },
      h('span', { class: 'panel-icon' }, icon(b.icon, 24)),
      h('div', { class: 'panel-title-wrap' },
        h('h2', { class: 'panel-title' }, b.label),
        h('p', { class: 'panel-sub' }, b.kind === 'empty' ? 'Nothing yet' : b.kind === 'more' ? plural(b.areas.length, 'area') : plural(b.count, 'memory', 'memories'),
          b.updated_at && b.kind !== 'empty' ? h('span', { class: `panel-updated${b.recent ? ' is-recent' : ''}` }, h('span', { class: 'dot', 'aria-hidden': 'true' }), `Updated ${ago(b.updated_at)}`) : null)));
    if (b.kind === 'empty') {
      body.replaceChildren(head, h('p', { class: 'panel-empty' }, `Tell any agent about your ${b.label.toLowerCase()} and it saves them here.`));
      return;
    }
    if (b.kind === 'more') {
      body.replaceChildren(head, h('ul', { class: 'panel-areas' }, b.areas.map((a) => h('li', {},
        h('a', { class: 'notin-row', href: a.href }, h('span', { class: 'notin-name' }, a.label), h('span', { class: 'notin-count' }, a.count.toLocaleString('en')))))));
      return;
    }
    const n = ++seq;
    body.replaceChildren(head, loading());
    try {
      const r = await api.brain({ topic: b.kind ? undefined : b.topic, kind: b.kind ?? undefined, limit: PANEL_FACTS });
      if (n !== seq) return;
      body.replaceChildren(head, factList(r.facts),
        h('p', { class: 'panel-all' }, h('a', { class: 'btn btn-outline btn-sm', href: b.href }, `See all ${b.count.toLocaleString('en')}`, icon('arrow', 16))));
    } catch (e) { if (n === seq) body.replaceChildren(head, errorBox(e.message, showArea)); }
  }
  void showArea();
}
