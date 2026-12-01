// "What your agents know about you" (spec 7.2, round-11 pick 3B): the Brain page's default view groups the topics
// into a few sections, and a disagreement between agents is asked as one question with one-tap answers.
// Only helpers without DOM here (test/profile.test.ts runs them in Node); brain.js draws them.

import { shortDate } from './ui.js';

/** The sections, in order. Topics no section claims go to Other: a fact is never hidden. */
export const SECTIONS = [
  { key: 'who', title: 'Who you are', icon: 'user' },
  { key: 'how', title: 'How you work', icon: 'bolt' },
  { key: 'projects', title: 'Projects', icon: 'layers' },
  { key: 'clients', title: 'Clients', icon: 'clipboard' },
  { key: 'stack', title: 'Stack', icon: 'code' },
  { key: 'rules', title: 'Rules', icon: 'file' },
  { key: 'other', title: 'Other', icon: 'folder' },
];

const EXACT = {
  who: ['about me', 'about', 'me', 'personal', 'profile', 'bio', 'identity', 'user', 'background', 'family', 'people', 'location'],
  how: ['style', 'preferences', 'preference', 'workflow', 'process', 'habits', 'communication', 'writing', 'conventions',
    'code style', 'git', 'testing', 'review', 'feedback', 'tone', 'answers'],
  projects: ['projects', 'project', 'work', 'roadmap', 'business'],
  clients: ['clients', 'client', 'customers', 'customer'],
  stack: ['stack', 'tools', 'tooling', 'tech', 'infra', 'infrastructure', 'languages', 'frameworks', 'dependencies', 'deploy',
    'deployment', 'database', 'hosting', 'environment', 'setup', 'packages'],
  rules: ['rules', 'rule', 'house rules', 'guidelines', 'policy', 'policies', 'security', 'constraints', 'never', 'always', 'privacy'],
};
const LOOSE = [
  ['who', /\babout\b|personal|\bbio\b/],
  ['rules', /rule|polic|guideline|security|privacy/],
  ['how', /style|prefer|workflow|habit|convention/],
  ['clients', /client|customer/],
  ['projects', /project/],
  ['stack', /stack|tool|tech|infra|deploy|language|framework|database/],
];

/** Which section a topic belongs to ('who', 'how', 'projects', 'clients', 'stack', 'rules' or 'other'). Goals have no card: Other. */
export function sectionFor(topic) {
  const t = String(topic ?? '').trim().toLowerCase();
  for (const [key, list] of Object.entries(EXACT)) if (list.includes(t)) return key;
  for (const [key, re] of LOOSE) if (re.test(t)) return key;
  return 'other';
}

/** The focus is "stale" after this many days (the server says so too: focus.stale). */
export const FOCUS_STALE_DAYS = 14;

/** "set today", "set yesterday", "set 2 days ago"; "set by Claude Code 2 days ago" when an agent set it. */
export function focusSince(focus) {
  if (!focus) return '';
  const d = Number(focus.days ?? 0);
  const when = d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
  const by = focus.set_by?.agent_id ? `by ${focus.set_by.name} ` : '';
  return `set ${by}${when}`;
}

/** "Decision" or "Lesson" (null for a plain fact). */
export const kindLabel = (type) => (type === 'decision' ? 'Decision' : type === 'lesson' ? 'Lesson' : null);

/** The grey line under a decision or lesson: "Why: one less service · 12 Nov" (a lesson: "It broke all emails · 30 Nov"). */
export function whyLine(f, now = new Date()) {
  const date = shortDate(f.created_at, now);
  if (!f.why) return f.project ? `${f.project} · ${date}` : date;
  const why = f.type === 'lesson' ? f.why : `Why: ${f.why}`;
  return `${why}${f.project ? ` · ${f.project}` : ''} · ${date}`;
}

/**
 * Everything's data (each topic's first facts, and every topic's count) as sections: only those with facts, in
 * SECTIONS order, each with its topics in the server's order and their facts.
 */
export function groupProfile(data) {
  const byTopic = new Map();
  for (const f of data.facts ?? []) {
    // Decisions and lessons have their own cards (spec 6.23); they still count in their topic.
    if (f.type === 'decision' || f.type === 'lesson') continue;
    if (!byTopic.has(f.topic)) byTopic.set(f.topic, []);
    byTopic.get(f.topic).push(f);
  }
  const out = SECTIONS.map((s) => ({ ...s, topics: [], facts: [], total: 0 }));
  const at = new Map(out.map((s) => [s.key, s]));
  for (const t of data.topics ?? []) {
    if (!t.count) continue;
    const s = at.get(sectionFor(t.topic));
    const facts = byTopic.get(t.topic) ?? [];
    s.topics.push({ topic: t.topic, count: t.count, shown: facts.length });
    s.facts.push(...facts);
    s.total += t.count;
  }
  return out.filter((s) => s.total > 0);
}

const words = (text) => String(text ?? '').split(/\s+/).map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean);

/**
 * Two facts that disagree, as short answers: "Client reports are in EUR" and "… in USD" -> { a: 'EUR', b: 'USD' }.
 * null when the difference isn't a few words, so the card shows both sentences instead.
 */
export function conflictLabels(a, b) {
  const wa = words(a);
  const wb = words(b);
  const la = new Set(wa.map((w) => w.toLowerCase()));
  const lb = new Set(wb.map((w) => w.toLowerCase()));
  const onlyA = wa.filter((w) => !lb.has(w.toLowerCase()));
  const onlyB = wb.filter((w) => !la.has(w.toLowerCase()));
  const ok = (xs) => xs.length >= 1 && xs.length <= 3 && xs.join(' ').length <= 24;
  if (!ok(onlyA) || !ok(onlyB)) return null;
  return { a: onlyA.join(' '), b: onlyB.join(' ') };
}

/** A source chip's age: "now", "5m", "3h", "2d", "3w", then "28 Nov". */
export function age(iso, now = new Date()) {
  if (!iso) return '';
  const secs = Math.max(0, (now - new Date(iso)) / 1000);
  if (secs < 60) return 'now';
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  if (secs < 86_400) return `${Math.floor(secs / 3600)}h`;
  if (secs < 7 * 86_400) return `${Math.floor(secs / 86_400)}d`;
  if (secs < 35 * 86_400) return `${Math.floor(secs / (7 * 86_400))}w`;
  return shortDate(iso, now);
}

/**
 * The card's quiet "mostly from Grok Bot" (round 13, pick A): the agent behind more than half of these facts, when it
 * is one agent (not the user). null otherwise, and for a card of one or two facts.
 */
export function mostlyFrom(facts) {
  if (!facts || facts.length < 3) return null;
  const n = new Map();
  for (const f of facts) if (f.source?.agent_id != null && f.source.agent_name) n.set(f.source.agent_name, (n.get(f.source.agent_name) ?? 0) + 1);
  const [name, count] = [...n].sort((a, b) => b[1] - a[1])[0] ?? [];
  return name && count > facts.length / 2 ? name : null;
}

/** The sidebar's Skills or Routines count: "3", or with some waiting for the user's OK "2 waiting" / "3 · 2 waiting". */
export function sideCount(count, held) {
  if (!held) return String(count ?? 0);
  return count ? `${count} · ${held} waiting` : `${held} waiting`;
}
