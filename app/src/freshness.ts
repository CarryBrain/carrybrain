// Freshness (spec 6.17): date detection for expiring facts, and the small time helpers the brief uses.
// Pure functions, no I/O. The clock is always passed in, so tests can move time.
//
// Expiry policy:
//   Rules (always on): an absolute date right after a cue word ("before 15 Dec", "until 2026-12-31",
//   "on 3 January", "by Dec 15") sets expires_at to that date plus 1 day (00:00 UTC). Only future dates
//   count (a date already past, or with a past year, is history, not an expiry), and recurring wording
//   ("every", "birthday", "anniversary"…) never expires.
//   Jev (when the judge is on): one Noul "is this fact only true until a specific date?". The model never
//   supplies the date; code parses it from the text. At or above JEV_THRESHOLDS.dated, any future date in
//   the text counts (cue or not). Below JEV_THRESHOLDS.datedVeto, nothing expires even if a cue matched.
//   In between, the rules decide.

export const DAY_MS = 86_400_000;
/** A fact not confirmed for this many days is "old" in the brief and can come up as "Still true?". */
export const OLD_AFTER_DAYS = 90;
/** At most one "Still true?" item per this many days. */
export const STALE_REVIEW_EVERY_DAYS = 7;
/** A diary-style entry an agent saves ("Wed 2 Dec: Thomas posted 2 originals") expires this many days later (round 18). */
export const LOG_ENTRY_TTL_DAYS = 30;
/** Handoffs expire this many days after they were written. */
export const HANDOFF_TTL_DAYS = 7;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const DD = '(\\d{1,2})(?:st|nd|rd|th)?';
const YEAR = '(?:,?\\s+(\\d{4}))?';

// Each pattern yields { y?, m (0-11), d }.
const DATE_PATTERNS: Array<{ re: RegExp; parts: (m: RegExpExecArray) => { y?: number; m: number; d: number } }> = [
  { re: /\b(\d{4})-(\d{2})-(\d{2})\b/gi, parts: (m) => ({ y: +m[1], m: +m[2] - 1, d: +m[3] }) },
  { re: new RegExp(`\\b${DD}\\s+(?:of\\s+)?${MONTH}${YEAR}\\b`, 'gi'), parts: (m) => ({ d: +m[1], m: monthIndex(m[2]), y: m[3] ? +m[3] : undefined }) },
  { re: new RegExp(`\\b${MONTH}\\s+${DD}${YEAR}\\b`, 'gi'), parts: (m) => ({ m: monthIndex(m[1]), d: +m[2], y: m[3] ? +m[3] : undefined }) },
];
const CUE = /\b(?:before|until|till|til|by|on|through|thru|ends?|ending|expires?|deadline(?:\s+is)?|no later than|valid (?:to|until))\s+(?:the\s+)?$/i;
const RECURRING = /\b(every|each|annual(?:ly)?|yearly|birthday|anniversary|recurring)\b/i;

function monthIndex(s: string): number {
  return MONTHS.indexOf(s.slice(0, 3).toLowerCase());
}

export interface FoundDate { at: Date; cue: boolean; index: number }

/** Absolute dates in the text that are today or later (UTC). Year-less dates take their next occurrence. */
export function findDates(text: string, now: Date): FoundDate[] {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const out: FoundDate[] = [];
  const taken: Array<[number, number]> = [];
  for (const { re, parts } of DATE_PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const span: [number, number] = [m.index, m.index + m[0].length];
      if (taken.some(([a, b]) => span[0] < b && a < span[1])) continue;
      const p = parts(m);
      if (p.m < 0 || p.m > 11 || p.d < 1 || p.d > 31) continue;
      let y = p.y ?? now.getUTCFullYear();
      let t = Date.UTC(y, p.m, p.d);
      if (new Date(t).getUTCDate() !== p.d) continue; // 31 Feb and friends
      if (p.y === undefined && t < today) { y += 1; t = Date.UTC(y, p.m, p.d); }
      if (t < today) continue; // a past date is history, not an expiry
      taken.push(span);
      out.push({ at: new Date(t), cue: CUE.test(text.slice(Math.max(0, m.index - 40), m.index)), index: m.index });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

/**
 * expires_at for a fact's text (ISO, 00:00 UTC the day after the date), or null.
 * jevDated: Jev's P(true only until a specific date), when the Jev judge ran; thresholds from JEV_THRESHOLDS.
 */
export function detectExpiry(text: string, now: Date, jevDated?: number, th: { dated: number; datedVeto: number } = { dated: 0.6, datedVeto: 0.2 }): string | null {
  const dates = findDates(text, now);
  if (!dates.length) return null;
  let pick: FoundDate | undefined;
  if (jevDated !== undefined && jevDated >= th.dated) pick = dates.find((d) => d.cue) ?? dates[0];
  else if (jevDated !== undefined && jevDated < th.datedVeto) pick = undefined;
  else pick = RECURRING.test(text) ? undefined : dates.find((d) => d.cue);
  return pick ? new Date(pick.at.getTime() + DAY_MS).toISOString() : null;
}

// ---------------------------------------------------------------- time words

/** "just now", "5 min ago", "2 hours ago", "yesterday", "3 days ago", "on 28 Nov". */
export function relTime(iso: string, now: Date): string {
  const secs = Math.max(0, (now.getTime() - Date.parse(iso)) / 1000);
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.floor(secs / 60)} min ago`;
  if (secs < 86_400) { const h = Math.floor(secs / 3600); return `${h} hour${h === 1 ? '' : 's'} ago`; }
  const d = Math.floor(secs / 86_400);
  if (d === 1) return 'yesterday';
  if (d < 14) return `${d} days ago`;
  const t = new Date(iso);
  return `on ${t.getUTCDate()} ${MONTH_NAMES[t.getUTCMonth()]}`;
}

/** "Mar 2026" */
export function monthYear(iso: string): string {
  const t = new Date(iso);
  return `${MONTH_NAMES[t.getUTCMonth()]} ${t.getUTCFullYear()}`;
}

/** "29 Nov 14:05 UTC": a stable stamp for files (relative times would change the file on every sync). */
export function stamp(iso: string): string {
  const t = new Date(iso);
  return `${t.getUTCDate()} ${MONTH_NAMES[t.getUTCMonth()]} ${t.toISOString().slice(11, 16)} UTC`;
}

/** True for an IANA time zone this runtime knows ("America/Costa_Rica", "UTC"). */
export function validTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; }
}

/** "12 Nov": the date on a decision, lesson or focus in the brief, in the user's time zone (the brain's timezone setting). */
export function dayMonth(iso: string, timeZone = 'UTC'): string {
  const t = new Date(iso);
  if (timeZone === 'UTC' || !validTimeZone(timeZone)) return `${t.getUTCDate()} ${MONTH_NAMES[t.getUTCMonth()]}`;
  const parts = new Intl.DateTimeFormat('en', { timeZone, day: 'numeric', month: 'numeric' }).formatToParts(t);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return `${n('day')} ${MONTH_NAMES[n('month') - 1]}`;
}

// ---------------------------------------------------------------- log entries (round 18)

const LOG_START = /^\s*(?:\(?(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+)?/i;
const LOG_WORD = /^\s*(?:today|tonight|this (?:morning|afternoon|evening|week)|yesterday|last night)\b/i;

/**
 * True when the text reads like a diary line, not a lasting fact: it opens with today's or a recent date (at most 7
 * days back, "Wed 2 Dec 2026: …", "2026-12-02 …", "On 1-2 Dec 2026 …") or with "today", "this morning", "yesterday".
 * Recurring wording never counts ("every Monday…").
 */
export function isLogEntry(text: string, now: Date): boolean {
  if (RECURRING.test(text)) return false;
  if (LOG_WORD.test(text)) return true;
  const rest = text.replace(LOG_START, '').replace(/^on\s+/i, '').replace(/^(\d{1,2})\s*[-–]\s*(?=\d{1,2}\s)/, '');
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (const { re, parts } of DATE_PATTERNS) {
    re.lastIndex = 0;
    const m = re.exec(rest);
    if (!m || m.index > 0) continue;
    const p = parts(m);
    if (p.m < 0 || p.m > 11 || p.d < 1 || p.d > 31) continue;
    let t = Date.UTC(p.y ?? now.getUTCFullYear(), p.m, p.d);
    // A year-less date in early January can mean last December.
    if (p.y === undefined && t > today + DAY_MS) t = Date.UTC(now.getUTCFullYear() - 1, p.m, p.d);
    return t <= today + DAY_MS && t >= today - 7 * DAY_MS;
  }
  return false;
}

/** expires_at for a log entry saved now: LOG_ENTRY_TTL_DAYS later. */
export function logEntryExpiry(now: Date): string {
  return new Date(now.getTime() + LOG_ENTRY_TTL_DAYS * DAY_MS).toISOString();
}
