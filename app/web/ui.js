// Shared UI helpers: element builder, icons, agent marks, times, toasts.

import { api } from './api.js';

// replaceChildren / append / prepend print null and false as text ("null"). The views pass optional parts as
// `cond ? h(...) : null` (h() skips them), so these skip them too, app-wide.
for (const proto of [typeof Element !== 'undefined' && Element.prototype, typeof DocumentFragment !== 'undefined' && DocumentFragment.prototype]) {
  if (!proto) continue;
  for (const name of ['replaceChildren', 'append', 'prepend']) {
    const native = proto[name];
    proto[name] = function (...nodes) { return native.apply(this, nodes.filter((n) => n !== null && n !== undefined && n !== false)); };
  }
}

/** h('div', { class: 'x', onclick }, child, 'text', [more]) */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c === undefined || c === null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

// ---------------------------------------------------------------- icons (line, 2px, round caps)

const PATHS = {
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
  clipboard: '<rect x="4" y="4" width="16" height="17" rx="2"/><path d="M8 9h8M8 13h8M8 17h5"/>',
  user: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="10" r="3"/><path d="M6.5 18.5a6.5 6.5 0 0 1 11 0"/>',
  all: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  pin: '<path d="M9 4h6l-1 5 3 3v2H7v-2l3-3z"/><path d="M12 14v6"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  back: '<path d="M15 6l-6 6 6 6"/>',
  download: '<path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>',
  exit: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 16l-4-4 4-4"/><path d="M6 12h10"/>',
  book: '<path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5z"/><path d="M5 19.5A1.5 1.5 0 0 0 6.5 21H19"/><path d="M9 7.5h6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v4h4"/><path d="M12 8v4l3 2"/>',
  upload: '<path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M5 20h14"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h4"/>',
  arrow: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
  browser: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M3 9h18"/><path d="M6.5 6.75h.01M9 6.75h.01"/>',
  code: '<path d="m8 7-5 5 5 5"/><path d="m16 7 5 5-5 5"/><path d="m13.5 4-3 16"/>',
  database: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.66 3.13 3 7 3s7-1.34 7-3V6"/><path d="M5 12c0 1.66 3.13 3 7 3s7-1.34 7-3"/>',
  import: '<path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M4 20h16"/>',
  bolt: '<path d="M13 3 4.5 13.5H11l-1 7.5 8.5-10.5H12z"/>',
  alert: '<path d="M12 4 2.5 20h19z"/><path d="M12 10v4.5"/><path d="M12 17.5h.01"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
  decision: '<circle cx="12" cy="12" r="9"/><path d="m8 12.5 3 3 5-6"/>',
};

export function icon(name, size = 18) {
  const span = document.createElement('span');
  span.className = 'ico';
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${PATHS[name] ?? ''}</svg>`;
  return span;
}

// ---------------------------------------------------------------- agents

/** The clients the Connect flow offers, in order. */
export const CLIENTS = [
  { kind: 'claude_code', name: 'Claude Code' },
  { kind: 'codex', name: 'Codex' },
  { kind: 'cursor', name: 'Cursor' },
  { kind: 'grok_bot', name: 'Grok Bot' },
  { kind: 'openbot', name: 'OpenBot' },
  { kind: 'other', name: 'Other' },
];

const LOGO = {
  claude_code: 'claude', claude_ai: 'claude', codex: 'codex', cursor: 'cursor', grok_bot: 'grok',
  chatgpt: 'openai', gemini: 'googlegemini', perplexity: 'perplexity',
};

/** The agent's real mark, or its first letter in a neutral tile when we have no mark for it. */
export function mark(kind, name = '', size = 'sm') {
  const logo = LOGO[kind];
  if (logo) {
    const el = h('span', { class: `mark mark-${size}`, 'aria-hidden': 'true' });
    // A CSS custom property set through CSSOM, not a style attribute: the CSP (style-src 'self') blocks inline styles.
    const img = h('span', { class: 'mark-img' });
    img.style.setProperty('--logo', `url("/logos/${logo}.svg")`);
    el.append(img);
    return el;
  }
  const letter = kind === 'user' ? 'You'.slice(0, 1) : (name.trim()[0] ?? '·').toUpperCase();
  return h('span', { class: `mark mark-${size} mark-letter`, 'aria-hidden': 'true' }, letter);
}

// ---------------------------------------------------------------- text

/** A topic as shown: "stack" -> "Stack", "project:orbit" -> "Orbit" (the stored topic keeps its prefix). */
export const topicLabel = (t) => {
  if (!t) return t;
  const s = String(t).replace(/^project\s*:\s*(?=\S)/i, '');
  return s.charAt(0).toUpperCase() + s.slice(1);
};

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// 'agent' covers both what the user said and what the agent concluded (agents can't claim 'user'), so it names neither.
const SOURCE_KIND = { user: 'from what you said', agent: 'from its session', web: 'from a web page', tool_output: 'from a tool result' };
export const sourceKindLabel = (k) => SOURCE_KIND[k] ?? k;

// ---------------------------------------------------------------- times

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); }

/** Whole calendar days between then and now (0 = today, 1 = yesterday). */
function daysAgo(then, now = new Date()) {
  return Math.round((startOfDay(now) - startOfDay(then)) / 86_400_000);
}

/** "28 Nov", or "28 Nov 2025" outside this year. */
export function shortDate(iso, now = new Date()) {
  const d = new Date(iso);
  const base = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === now.getFullYear() ? base : `${base} ${d.getFullYear()}`;
}

/** "Mar 2026" */
export function monthYear(iso) {
  const d = new Date(iso);
  return `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** For a fact's date: "today", "yesterday", else "28 Nov". */
export function day(iso, now = new Date()) {
  if (!iso) return '';
  const n = daysAgo(new Date(iso), now);
  if (n <= 0) return 'today';
  if (n === 1) return 'yesterday';
  return shortDate(iso, now);
}

/** "just now", "2 min ago", "1 hour ago", "yesterday", "3 days ago", "28 Nov". */
export function ago(iso, now = new Date()) {
  if (!iso) return '';
  const then = new Date(iso);
  const secs = Math.max(0, (now - then) / 1000);
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.floor(secs / 60)} min ago`;
  const days = daysAgo(then, now);
  if (days <= 0) return plural(Math.floor(secs / 3600), 'hour') + ' ago';
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  return shortDate(iso, now);
}

// ---------------------------------------------------------------- toasts with undo

const toastWrap = () => document.getElementById('toasts');

/**
 * Shows a short message. With eventId, offers Undo, which calls /api/undo/:eventId then onUndone().
 * With undo (a function), offers Undo that runs it instead (for changes the server can't undo by event).
 */
export function toast(message, { eventId, undo, onUndone, error = false } = {}) {
  const wrap = toastWrap();
  wrap.replaceChildren();
  const el = h('div', { class: `toast${error ? ' toast-error' : ''}`, role: error ? 'alert' : 'status' });
  el.append(h('span', { class: 'toast-text' }, message));
  const close = () => { el.classList.add('toast-out'); setTimeout(() => el.remove(), 180); };
  if (eventId || undo) {
    el.append(h('button', {
      class: 'toast-undo', type: 'button',
      onclick: async () => {
        close();
        try {
          if (undo) await undo(); else await api.undo(eventId);
          toast('Undone.');
          onUndone?.();
        } catch (e) { toast(e.message, { error: true }); }
      },
    }, 'Undo'));
  }
  wrap.append(el);
  clearTimeout(toast.timer);
  toast.timer = setTimeout(close, eventId || undo ? 9000 : 4000);
}

/** Copies text, with a fallback for browsers without the async clipboard (or on plain http). */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h('textarea', { class: 'sr-only', readonly: true });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

/** A muted loading line, and an error box with Retry. */
export const loading = (text = 'Loading…') => h('p', { class: 'loading', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), text);

export function errorBox(message, retry) {
  return h('div', { class: 'error-box', role: 'alert' },
    h('p', {}, message),
    retry && h('button', { class: 'btn btn-quiet', type: 'button', onclick: retry }, 'Try again'));
}
