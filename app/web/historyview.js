// History's helpers (spec 7.10), with no DOM, so test/history-web.test.ts runs them in Node.

import { plural } from './ui.js';

/** The local day of an ISO time, as YYYY-MM-DD (the server counts reads by the same day). */
export function dayKey(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** "Today", "Yesterday", "28 Nov", or "28 Nov 2025" in another year. */
export function dayTitle(key, now = new Date()) {
  if (key === dayKey(now.toISOString())) return 'Today';
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (key === dayKey(y.toISOString())) return 'Yesterday';
  const [yy, mm, dd] = key.split('-').map(Number);
  const d = new Date(yy, mm - 1, dd);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(yy !== now.getFullYear() ? { year: 'numeric' } : {}) });
}

/** Rows and reads in day groups, newest day first. */
export function groupByDay(rows, reads = []) {
  const days = new Map();
  const get = (k) => { if (!days.has(k)) days.set(k, { key: k, rows: [], reads: [] }); return days.get(k); };
  for (const r of rows) get(dayKey(r.at)).rows.push(r);
  for (const r of reads) get(r.day).reads.push(r);
  return [...days.values()].sort((a, b) => (a.key < b.key ? 1 : -1));
}

/** "Claude Code read your brain 14 times · Grok Bot · Researcher 3 times". */
export function readsText(reads) {
  return reads.map((r, i) => `${r.agent.name}${r.helper ? ` · ${r.helper}` : ''}${i === 0 ? ' read your brain' : ''} ${plural(r.count, 'time')}`).join(' · ');
}

/** Adds an older page's read counts to the ones shown (the same day and agent can span two pages). */
export function mergeReads(a, b) {
  const out = a.map((r) => ({ ...r }));
  for (const r of b) {
    const same = out.find((x) => x.day === r.day && x.agent.id === r.agent.id && (x.helper ?? null) === (r.helper ?? null));
    if (same) same.count += r.count; else out.push({ ...r });
  }
  return out;
}

/** Who did it: "Grok Bot · Researcher", or "You". */
export function whoText(r) {
  return r.who ? `${r.who.name}${r.who.helper ? ` · ${r.who.helper}` : ''}` : 'You';
}

