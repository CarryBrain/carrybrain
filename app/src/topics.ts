// Round 18 (pick A, with B's "Move all facts to…"): topics that look like one. Agents name topics freely, so one
// subject ends up as "brand-x", "x outreach" and "x specialist". Pure functions here; Brain.moveTopic does the move.

/** Words that say nothing about the subject, so sharing one doesn't make two topics alike. */
const FILLER = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'for', 'to', 'in', 'on', 'my', 'me', 'about', 'notes', 'note', 'info', 'general', 'misc', 'stuff', 'other', 'things', 'work']);

/** "Projects", "project" and "X-Outreach" -> comparable words: lower case, split on anything not a letter or digit, singular. */
export function topicWords(topic: string): string[] {
  return topic.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
    .filter((w) => !FILLER.has(w));
}

function closeSpelling(a: string, b: string): boolean {
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 2) return false;
  const d: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[b.length] <= 2;
}

/** Two topics look like one: the same words once tidied, a shared subject word, or a near-identical spelling. */
export function alike(a: string, b: string): boolean {
  if (a === b) return false;
  const wa = topicWords(a), wb = topicWords(b);
  if (!wa.length || !wb.length) return false;
  if (wa.join(' ') === wb.join(' ')) return true;
  if (wa.some((w) => wb.includes(w))) return true;
  return closeSpelling(wa.join(''), wb.join(''));
}

export interface TopicSuggestion { topics: Array<{ topic: string; count: number }>; into: string; total: number; key: string }

/**
 * The one merge worth suggesting now: the biggest group of look-alike topics (most facts), not dismissed before.
 * into: the group's topic with the most facts. key: the sorted topics, to remember "Not now".
 */
export function suggestMerge(counts: Array<{ topic: string; count: number }>, dismissed: string[] = []): TopicSuggestion | null {
  const list = counts.filter((c) => c.count > 0).slice(0, 200);
  const parent = list.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    if (alike(list[i].topic, list[j].topic)) parent[find(i)] = find(j);
  }
  const groups = new Map<number, Array<{ topic: string; count: number }>>();
  list.forEach((c, i) => { const r = find(i); groups.set(r, [...(groups.get(r) ?? []), c]); });
  const skip = new Set(dismissed);
  const best = [...groups.values()].filter((g) => g.length > 1)
    .map((g) => {
      const topics = [...g].sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic));
      return { topics, into: topics[0].topic, total: g.reduce((n, c) => n + c.count, 0), key: g.map((c) => c.topic).sort().join('|') };
    })
    .filter((s) => !skip.has(s.key))
    .sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
  return best[0] ?? null;
}
