// Import parsing (spec 6.10), in the browser: pasted answers from another AI, and Markdown files (AGENTS.md,
// CLAUDE.md, notes, SKILL.md). Pure functions, no DOM, so the tests run them in Node. The server never trusts
// this: every candidate still goes through the save rules and the judge (POST /api/import/preview, /api/import).

export const LIMITS = { fileBytes: 1_000_000, lines: 2000, items: 500, skills: 50, factChars: 500 };

/** What the user copies into ChatGPT, Gemini or any AI. The answer comes back one fact per line, as `topic: fact`. */
export const COPY_PROMPT = 'List every lasting fact you know about me and my work: preferences, decisions, my stack and tools, ' +
  'clients, projects, how I like things written, and rules I have given you. Write one fact per line, as topic: fact, ' +
  'with a short lowercase topic (for example stack, style, clients, projects, about me). Keep each fact to one short ' +
  'sentence. No headings, no numbering, no intro or closing text. Leave out passwords, keys and other secrets, and ' +
  'one-off details from single chats.';

// The markers carrybrain sync writes (app/src/sync.ts). The block between them is CarryBrain's own copy of the brain.
const START = '<!-- carrybrain:start -->';
const END = '<!-- carrybrain:end -->';
const SKILL_MARK = /carrybrain:skill/;

/** Headings that only name the file, not a topic. */
const FILE_TITLE = /^(agents|claude|gemini|readme|copilot[- ]instructions|cursor ?rules|notes?)(\.md)?$/i;

export function cleanTopic(t) {
  const s = String(t ?? '').replace(/[#*_`[\]]/g, '').replace(/[^\p{L}\p{N}\s&/+.'-]/gu, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 60);
  return s || 'general';
}

const squash = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();

// A CarryBrain Markdown export (Brain.exportMarkdown) read back: the "— Claude Code, 2026-11-28" after each line is
// where it came from, not part of the fact; "Decision: … Why: …" and "Lesson (repo): …" are a decision or a lesson
// (spec 6.23); "## Current focus" is the focus and "## Portrait" the portrait (spec 7.8), not facts.
const ATTRIBUTION = /\s+—\s+[^—]{1,80},\s+\d{4}-\d{2}-\d{2}(?:,\s+said by \d+ sources)?$/;
const KIND_LINE = /^(decision|lesson)(?:\s+\(([^)]{1,80})\))?\s*:\s+(\S.*)$/i;
const FOCUS_TOPIC = 'current focus';
const PORTRAIT_TOPIC = 'portrait';

/** { text, kind?, why?, project? } from one line. */
export function readKind(line) {
  const exported = ATTRIBUTION.test(line);
  const text = exported ? line.replace(ATTRIBUTION, '').replace(/\s+\(pinned\)$/, '') : line;
  const m = KIND_LINE.exec(text);
  if (!m) return { text };
  const why = /^(.*?\S)\.?\s+Why:\s+(\S.*)$/.exec(m[3]);
  return { text: why ? why[1] : m[3], kind: m[1].toLowerCase(), ...(why ? { why: why[2] } : {}), ...(m[2] ? { project: m[2].trim() } : {}) };
}

/** Bold and italic markers, a checkbox, trailing hard breaks. Inline code and links stay as written. */
function tidy(s) {
  return s.replace(/^\[[ xX]\]\s+/, '').replace(/\*\*|__/g, '').replace(/(^|\s)[*_](\S[^*_]*\S|\S)[*_](?=\s|[.,;:!?]|$)/g, '$1$2')
    .replace(/\s+/g, ' ').trim();
}

/** Splits a long paragraph into sentences of at most LIMITS.factChars, so each can be one fact. */
function splitLong(text) {
  if (text.length <= LIMITS.factChars) return [text];
  const sentences = text.match(/[^.!?]+(?:[.!?]+|$)/g)?.map((s) => s.trim()).filter(Boolean) ?? [text];
  const out = [];
  let cur = '';
  for (const s of sentences) {
    if (cur && `${cur} ${s}`.length > LIMITS.factChars) { out.push(cur); cur = s; } else cur = cur ? `${cur} ${s}` : s;
  }
  if (cur) out.push(cur);
  return out;
}

/** "stack: Cloudflare Workers" -> { topic: 'stack', text: 'Cloudflare Workers' }. null when the line has no topic. */
export function splitTopicLine(line) {
  const m = /^\**([^:*\n]{1,40}?)\**\s*[:：]\s*(\S.*)$/u.exec(line);
  if (!m) return null;
  const topic = m[1].trim();
  if (!topic || topic.split(/\s+/).length > 4 || /^(https?|ftp|mailto)$/i.test(topic) || /\d{1,2}$/.test(topic) && /^\d/.test(m[2])) return null;
  return { topic: cleanTopic(topic), text: m[2].trim() };
}

/**
 * The candidate lines of a Markdown text. Every bullet, and every line (paste) or paragraph (files), under the
 * nearest heading, which becomes its topic. Skipped: CarryBrain's synced block, code blocks, HTML comments, tables,
 * horizontal rules and front matter. A bullet that ends with ":" and has sub-bullets is their prefix, not a fact.
 * paste: one fact per line, and a leading "topic:" sets the topic.
 */
export function parseMarkdown(text, { paste = false, defaultTopic = 'general' } = {}) {
  const lines = String(text ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  const entries = []; // { indent, text, topic, bullet }
  let topic = cleanTopic(defaultTopic);
  let fence = null;
  let inBlock = false;
  let inComment = false;
  let para = null;
  const flush = () => { if (para) { entries.push(para); para = null; } };

  let i = 0;
  if (lines[0]?.trim() === '---') { // front matter
    const close = lines.findIndex((l, k) => k > 0 && l.trim() === '---');
    if (close > 0) i = close + 1;
  }
  for (; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (inBlock) { if (line.includes(END)) inBlock = false; continue; }
    if (line.includes(START)) { flush(); inBlock = !line.includes(END); continue; }
    if (fence) { if (line.startsWith(fence) && /^([`~])\1*\s*$/.test(line)) fence = null; continue; }
    const f = /^(`{3,}|~{3,})/.exec(line);
    if (f) { flush(); fence = f[1]; continue; }
    if (inComment) { if (line.includes('-->')) inComment = false; continue; }
    if (line.startsWith('<!--')) { flush(); inComment = !line.includes('-->'); continue; }

    if (!line) { flush(); continue; }
    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      flush();
      const name = tidy(heading[2]);
      if (!(heading[1].length === 1 && FILE_TITLE.test(name))) topic = cleanTopic(name);
      continue;
    }
    if (/^\|/.test(line) || /^([-*_])(\s*\1){2,}$/.test(line) || /^!\[[^\]]*\]\([^)]*\)$/.test(line) || /^<\/?[a-z][^>]*>$/i.test(line)) { flush(); continue; }

    const body = line.replace(/^>\s?/, '');
    const bullet = /^([-*+]|\d{1,3}[.)])\s+(.*)$/.exec(body);
    const indent = raw.length - raw.trimStart().length;
    if (bullet) {
      flush();
      entries.push({ indent, text: bullet[2], topic, bullet: true });
      continue;
    }
    // A line under a bullet, indented: it continues that bullet (files). Otherwise a paragraph line.
    const last = entries[entries.length - 1];
    if (!paste && !para && last?.bullet && indent > last.indent && i > 0 && lines[i - 1].trim()) { last.text += ` ${body}`; continue; }
    if (paste) { entries.push({ indent, text: body, topic, bullet: false }); continue; }
    if (para) para.text += ` ${body}`; else para = { indent, text: body, topic, bullet: false };
  }
  flush();

  // Sub-bullets under "Testing:" read "Testing: use vitest"; the "Testing:" line itself is not a fact.
  const out = [];
  const stack = []; // open bullets that end with ":", by indent
  for (let k = 0; k < entries.length; k++) {
    const e = entries[k];
    let text = tidy(e.text);
    if (e.bullet) {
      while (stack.length && stack[stack.length - 1].indent >= e.indent) stack.pop();
      if (stack.length) text = `${stack[stack.length - 1].prefix} ${text}`;
      const next = entries[k + 1];
      if (/:$/.test(text) && next?.bullet && next.indent > e.indent) { stack.push({ indent: e.indent, prefix: text }); continue; }
    } else stack.length = 0;
    let t = e.topic;
    if (t === FOCUS_TOPIC && !e.bullet) { if (text) out.push({ text, topic: t, focus: true }); continue; }
    if (t === PORTRAIT_TOPIC && !e.bullet) { if (text) out.push({ text, topic: t, portrait: true }); continue; }
    if (t === 'carrybrain export' && /^Exported \d{4}-\d{2}-\d{2}T/.test(text)) continue; // the export's own header line
    const kind = readKind(text);
    text = kind.text;
    if (paste && !kind.kind) {
      const split = splitTopicLine(text);
      if (split) { t = split.topic; text = split.text.charAt(0).toUpperCase() + split.text.slice(1); }
    }
    if (/:$/.test(text)) continue; // "Here you go:", "Run these commands:": a lead-in, not a fact
    const extra = kind.kind ? { kind: kind.kind, ...(kind.why ? { why: kind.why } : {}), ...(kind.project ? { project: kind.project } : {}) } : {};
    for (const part of splitLong(text)) if (part.replace(/[^\p{L}\p{N}]/gu, '').length >= 2) out.push({ text: part, topic: t, ...extra });
  }
  // The same line twice in one text is one candidate.
  const seen = new Set();
  return out.filter((x) => (seen.has(squash(x.text)) ? false : (seen.add(squash(x.text)), true)));
}

/**
 * Splits parseMarkdown's output into the facts, the "Current focus" and the portrait (the first of each; no key
 * without one). A portrait written over several lines of its section is read back as one paragraph.
 */
export function splitFocus(items) {
  const focus = items.find((i) => i.focus)?.text;
  const portrait = items.filter((i) => i.portrait).map((i) => i.text).join(' ').trim();
  return { items: items.filter((i) => !i.focus && !i.portrait), ...(focus ? { focus } : {}), ...(portrait ? { portrait } : {}) };
}

/** A pasted answer: one fact per line, `topic: fact`. */
export function parsePaste(text) {
  const lines = String(text ?? '').split(/\r\n?|\n/).filter((l) => l.trim()).length;
  if (lines > LIMITS.lines) return { items: [], lines, error: `That's over ${LIMITS.lines.toLocaleString('en')} lines. Paste it in parts.` };
  return { ...splitFocus(parseMarkdown(text, { paste: true })), lines };
}

// ---------------------------------------------------------------- SKILL.md

const unquote = (v) => {
  const t = String(v ?? '').trim().replace(/^[>|][-+]?\s*/, '');
  if (t.startsWith('"')) { try { return String(JSON.parse(t)); } catch { return t.slice(1, -1); } }
  if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  return t;
};

/**
 * A SKILL.md: name and description in the front matter, the steps below. Same reading as carrybrain import-skills
 * (app/src/skillfile.ts parseSkillFile). null when the text has no front matter with a name and a description.
 */
export function parseSkill(text, fallbackName = '') {
  const src = String(text ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(src);
  if (!m) return null;
  const meta = {};
  let lastKey = '';
  for (const raw of m[1].split('\n')) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(raw);
    if (kv) { lastKey = kv[1].toLowerCase(); meta[lastKey] = kv[2]; continue; }
    if (lastKey && /^\s+\S/.test(raw)) meta[lastKey] += ` ${raw.trim()}`;
  }
  const name = unquote(meta.name) || fallbackName;
  const description = unquote(meta.description).replace(/\s+/g, ' ').trim();
  if (!meta.name && !meta.description) return null;
  let body = m[2].split('\n').filter((l) => !SKILL_MARK.test(l)).join('\n').replace(/^\n+/, '');
  const heading = /^#\s+(.+)\n+/.exec(body);
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const display = heading && slug(heading[1]) === slug(name) ? heading[1].trim() : '';
  if (display) body = body.slice(heading[0].length);
  return { name: (display || name).trim(), description, body: body.trim() };
}

// ---------------------------------------------------------------- files

const MD = /\.(md|markdown|mdx|txt)$/i;

/**
 * One dropped or chosen file. path is the name (or folder/name when the browser knows it), text its contents.
 * Returns { label, items, skills, error }: label is what the file list shows ("weekly-report/SKILL.md").
 */
export function parseFile(path, text, size = String(text ?? '').length) {
  const name = String(path).split('/').pop() ?? String(path);
  const out = { label: String(path), items: [], skills: [], error: null };
  if (!MD.test(name)) return { ...out, error: 'Only Markdown files (.md) can be imported.' };
  if (size > LIMITS.fileBytes) return { ...out, error: 'Over 1 MB. Split it into smaller files.' };
  const lines = String(text).split('\n').length;
  if (lines > LIMITS.lines) return { ...out, error: `Over ${LIMITS.lines.toLocaleString('en')} lines. Split it into smaller files.` };

  const isSkillFile = /^skill\.md$/i.test(name);
  const folder = String(path).split('/').slice(-2, -1)[0] ?? '';
  const skill = parseSkill(text, folder || name.replace(MD, ''));
  if (skill && skill.description) {
    if (!skill.body) return { ...out, error: 'This SKILL.md has no steps below its name and description.' };
    const slug = skill.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'skill';
    return { ...out, label: isSkillFile && !folder ? `${slug}/SKILL.md` : out.label, skills: [skill] };
  }
  if (isSkillFile) return { ...out, error: 'Not a skill: a SKILL.md starts with --- name: … description: … ---' };
  return { ...out, ...splitFocus(parseMarkdown(text)) };
}
