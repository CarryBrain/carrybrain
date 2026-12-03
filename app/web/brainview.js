// The round-16 Brain page (spec 7.8; picks A + C, B as a toggle): pure helpers, no DOM, so test/brainview.test.ts runs
// them in Node. brain.js draws the portrait card, the area tiles and the document; brainmap.js draws the map.
// Everything here is bounded for a brain of thousands of facts in dozens of topics: tiles and bubbles are capped, the
// document is the brief (bounded by its token budget) and what did not fit is one count per topic.

import { sectionFor } from './profile.js';
import { topicLabel } from './ui.js';

/** Document or Map, remembered per browser. */
export const VIEW_KEY = 'cb-brain-view';
export const VIEWS = ['document', 'map'];
/** At most this many area tiles under the portrait; the rest are one "All areas" tile (it opens the map). */
export const MAX_TILES = 6;
/** The map shows at most this many topics as bubbles (MAP_AREAS on the server), the rest fold into "N more areas". */
export const MAX_BUBBLES = 12;
/** At most this many faint "Nothing yet" bubbles: useful areas the brain has nothing in. */
export const MAX_EMPTY = 2;
/** The map's side panel shows this many of an area's facts, then "See all N". */
export const PANEL_FACTS = 8;
/** A topic page loads this many facts at a time ("Load more"). */
export const TOPIC_PAGE = 50;
/** The portrait's limit (MAX_PORTRAIT_CHARS on the server). */
export const PORTRAIT_MAX = 600;
/** What the empty portrait card offers to copy into any agent. */
export const PORTRAIT_PROMPT = 'Write my CarryBrain portrait: 2 to 4 sentences on who I am and how I work. Then save it as my portrait in CarryBrain.';

/** Areas worth a faint "Nothing yet" bubble when the brain has nothing there, in this order. */
const SUGGESTED = [['clients', 'Clients'], ['goals', 'Goals'], ['projects', 'Projects'], ['stack', 'Stack'], ['style', 'Style'], ['about me', 'Who you are'], ['people', 'People'], ['rules', 'Rules']];

const SECTION_ICON = { who: 'user', how: 'bolt', projects: 'layers', clients: 'clipboard', stack: 'code', rules: 'file', other: 'folder' };

/** "about me" -> "Who you are"; any other topic as the page shows it. */
export function areaLabel(topic) {
  const t = String(topic ?? '').trim().toLowerCase();
  if (['about me', 'about', 'me', 'profile', 'bio', 'identity'].includes(t)) return 'Who you are';
  return topicLabel(topic);
}

/** The line icon for a topic (or 'decision' / 'lesson'). */
export function areaIcon(topic, kind = null) {
  if (kind === 'decision') return 'decision';
  if (kind === 'lesson') return 'alert';
  const t = String(topic ?? '').toLowerCase();
  if (/\bgoals?\b|priorit/.test(t)) return 'target';
  return SECTION_ICON[sectionFor(t)] ?? 'folder';
}

/** Where an area's page is: a topic page, or the Decisions / Lessons page. */
export function areaHref(area) {
  if (area.kind === 'decision') return '#/decisions';
  if (area.kind === 'lesson') return '#/lessons';
  return `#/brain/${encodeURIComponent(area.topic)}`;
}

/**
 * The tiles under the portrait: "Who you are" first, then the biggest areas (topics, decisions and lessons), at most
 * MAX_TILES; then Skills and Routines, always; then "All areas" when some did not fit. data: GET /api/brain?lean=1.
 */
export function areaTiles(data) {
  const areas = [
    ...(data.topics ?? []).filter((t) => t.count > 0).map((t) => ({ key: t.topic, topic: t.topic, kind: null, count: t.count })),
    ...(data.decisions_count ? [{ key: 'kind:decision', topic: '', kind: 'decision', count: data.decisions_count }] : []),
    ...(data.lessons_count ? [{ key: 'kind:lesson', topic: '', kind: 'lesson', count: data.lessons_count }] : []),
  ];
  const who = (a) => !a.kind && areaLabel(a.topic) === 'Who you are';
  areas.sort((a, b) => Number(who(b)) - Number(who(a)) || b.count - a.count || String(a.topic).localeCompare(String(b.topic)));
  const shown = areas.slice(0, MAX_TILES).map((a) => ({
    ...a, label: a.kind === 'decision' ? 'Decisions' : a.kind === 'lesson' ? 'Lessons' : areaLabel(a.topic),
    icon: areaIcon(a.topic, a.kind), href: areaHref(a),
  }));
  const tools = [
    { key: 'skills', label: 'Skills', icon: 'book', count: data.skills_count ?? 0, held: data.skills_held ?? 0, href: '#/skills' },
    { key: 'routines', label: 'Routines', icon: 'clock', count: data.routines_count ?? 0, held: data.routines_held ?? 0, href: '#/routines' },
  ];
  const rest = areas.length - shown.length;
  return { areas: shown, tools, more: rest > 0 ? { count: rest, total: areas.length } : null };
}

/**
 * The document (pick C) in the brief's order: the current focus, the lessons, the decisions (as get_brief opens),
 * then each topic's lines, then "Not in the brief": one line per topic with how many more. doc: GET /api/brain/document.
 */
export function documentSections(doc) {
  const out = [{ key: 'focus', title: 'Current focus', href: null, kind: 'focus', facts: [] }];
  if (doc.lessons?.length) out.push({ key: 'lessons', title: doc.lessons_title || 'Lessons', href: '#/lessons', kind: 'lesson', facts: doc.lessons });
  if (doc.decisions?.length) out.push({ key: 'decisions', title: 'Decisions', href: '#/decisions', kind: 'decision', facts: doc.decisions });
  for (const t of doc.topics ?? []) {
    if (!t.facts?.length) continue;
    out.push({ key: `topic:${t.topic}`, title: areaLabel(t.topic), href: `#/brain/${encodeURIComponent(t.topic)}`, kind: 'topic', topic: t.topic, count: t.count, inBrief: t.in_brief ?? t.facts.length, facts: t.facts });
  }
  const notIn = (doc.not_in_brief ?? []).map((r) => ({ topic: r.topic, label: areaLabel(r.topic), count: r.count, href: `#/brain/${encodeURIComponent(r.topic)}` }));
  return { sections: out, notIn };
}

/** "1,180 of 1,500 tokens used" and the bar's fill (0..1). */
export function budgetLine(doc) {
  const used = Math.max(0, Number(doc?.tokens ?? 0));
  const budget = Math.max(1, Number(doc?.budget_tokens ?? 1500));
  const fmt = (n) => n.toLocaleString('en');
  const left = Math.max(0, Number(doc?.total ?? 0) - Number(doc?.included ?? 0));
  // Full is normal for a brain in use: say what that means, calmly (grey bar), instead of an orange 100%.
  if (left > 0 || used >= budget * 0.95) {
    const more = left > 0 ? `, ${fmt(left)} more ${left === 1 ? 'fact' : 'facts'} by search` : '';
    return { text: `Brief full · the most used facts are in${more}`, fill: 1, full: true };
  }
  return { text: `${fmt(used)} of ${fmt(budget)} tokens used`, fill: used / budget, full: false };
}

/** A bubble's radius (abstract units): the square root of its count, so area tracks the number of facts. */
export function bubbleRadius(count, max, { min = 44, top = 112 } = {}) {
  if (!max || count <= 0) return min;
  return Math.round(Math.max(min, top * Math.sqrt(Math.min(count, max) / max)));
}

/**
 * The map's bubbles, biggest first: at most MAX_BUBBLES topic areas, decisions and lessons, one "N more areas" bubble
 * for the rest, and up to MAX_EMPTY faint suggestions ("Clients · Nothing yet"). map: GET /api/brain/map.
 */
export function mapBubbles(map) {
  const areas = (map.areas ?? []).filter((a) => a.count > 0);
  const topicAreas = areas.filter((a) => !a.kind).slice(0, MAX_BUBBLES);
  const kinds = areas.filter((a) => a.kind);
  const max = Math.max(1, ...topicAreas.map((a) => a.count), ...kinds.map((a) => a.count));
  const all = new Set([...topicAreas.map((a) => a.topic), ...(map.more ?? []).map((t) => t.topic)].map((t) => String(t).toLowerCase()));
  const bubbles = [...topicAreas, ...kinds].map((a) => ({
    key: a.key ?? (a.kind ? `kind:${a.kind}` : a.topic), topic: a.topic, kind: a.kind ?? null, count: a.count,
    label: a.kind === 'decision' ? 'Decisions' : a.kind === 'lesson' ? 'Lessons' : areaLabel(a.topic),
    icon: areaIcon(a.topic, a.kind), href: areaHref(a), recent: !!a.recent, agents: a.agents ?? [], updated_at: a.updated_at ?? null,
    r: bubbleRadius(a.count, max),
  }));
  bubbles.sort((a, b) => b.r - a.r || b.count - a.count);
  const more = map.more ?? [];
  if (more.length) {
    bubbles.push({
      key: 'more', topic: null, kind: 'more', count: more.reduce((n, t) => n + t.count, 0), label: `${more.length} more ${more.length === 1 ? 'area' : 'areas'}`,
      icon: 'all', href: null, recent: false, agents: [], r: 56, areas: more.map((t) => ({ ...t, label: areaLabel(t.topic), href: areaHref(t) })),
    });
  }
  const empty = SUGGESTED.filter(([t, label]) => !all.has(t) && !bubbles.some((b) => b.label === label)).slice(0, MAX_EMPTY)
    .map(([topic, label]) => ({ key: `empty:${topic}`, topic, kind: 'empty', count: 0, label, icon: areaIcon(topic), href: null, recent: false, agents: [], r: 50 }));
  return [...bubbles, ...empty];
}

/**
 * A calm, deterministic circle packing: the first circle in the middle, each next one touching two placed ones at the
 * free spot nearest the middle (a wide ellipse, so the map is wider than tall). Returns [{x, y, r}] in input order,
 * and the bounding box. No overlaps: gap units between any two circles.
 */
export function packCircles(radii, { gap = 10, aspect = 1.7 } = {}) {
  const placed = [];
  const fits = (c) => placed.every((p) => Math.hypot(p.x - c.x, p.y - c.y) >= p.r + c.r + gap - 1e-6);
  const score = (c) => Math.hypot(c.x / aspect, c.y);
  for (const r of radii) {
    if (!placed.length) { placed.push({ x: 0, y: 0, r }); continue; }
    if (placed.length === 1) { placed.push({ x: placed[0].r + r + gap, y: 0, r }); continue; }
    let best = null;
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        for (const c of tangent(placed[i], placed[j], r, gap)) {
          if (fits(c) && (!best || score(c) < score(best))) best = c;
        }
      }
    }
    if (!best) {
      const right = Math.max(...placed.map((p) => p.x + p.r));
      best = { x: right + gap + r, y: 0, r };
    }
    placed.push(best);
  }
  const box = placed.length ? {
    minX: Math.min(...placed.map((p) => p.x - p.r)), maxX: Math.max(...placed.map((p) => p.x + p.r)),
    minY: Math.min(...placed.map((p) => p.y - p.r)), maxY: Math.max(...placed.map((p) => p.y + p.r)),
  } : { minX: 0, maxX: 0, minY: 0, maxY: 0 };
  return { circles: placed, box: { ...box, width: box.maxX - box.minX, height: box.maxY - box.minY } };
}

/** The two spots where a circle of radius r touches both a and b (with gap), if any. */
function tangent(a, b, r, gap) {
  const ra = a.r + r + gap;
  const rb = b.r + r + gap;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d = Math.hypot(dx, dy);
  if (!d || d > ra + rb || d < Math.abs(ra - rb)) return [];
  const along = (ra * ra - rb * rb + d * d) / (2 * d);
  const h2 = ra * ra - along * along;
  if (h2 < 0) return [];
  const h = Math.sqrt(h2);
  const mx = a.x + (along * dx) / d;
  const my = a.y + (along * dy) / d;
  return [{ x: mx + (h * dy) / d, y: my - (h * dx) / d, r }, { x: mx - (h * dy) / d, y: my + (h * dx) / d, r }];
}

/** "Written by Grok Bot · updated 1 hour ago" (or "Written by you"). ago: the page's ago(). */
export function portraitLine(p, ago) {
  if (!p) return '';
  const who = p.set_by?.agent_id ? `Written by ${p.set_by.name}` : 'Written by you';
  return `${who} · updated ${ago(p.created_at)}`;
}

/** The remembered view, 'document' unless the browser says map. Storage may be off (private mode). */
export function readView(storage) {
  try { return storage?.getItem(VIEW_KEY) === 'map' ? 'map' : 'document'; } catch { return 'document'; }
}
export function writeView(storage, view) {
  try { storage?.setItem(VIEW_KEY, view === 'map' ? 'map' : 'document'); } catch { /* remembered for this page only */ }
}
