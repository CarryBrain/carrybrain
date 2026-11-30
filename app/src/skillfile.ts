// SKILL.md files and the text that goes into agent instruction files (AGENTS.md, CLAUDE.md, SKILL.md).
// Pure: no I/O, no server code. Used by the server (slugs, the import route) and by sync.ts, which the
// standalone CLI (packages/cli) bundles, so keep this file free of runtime imports.

/** The marker strings CarryBrain writes into files. Saved text may never contain them (see rules.detectMarker). */
export const MARKER_WORDS = /carrybrain:(?:start|end|skill)\b/i;

/** Single-line fields (fact text, topics, names, one-liners): CR/LF and other line breaks become spaces. */
export function oneLine(s: string): string {
  return s.replace(/[\r\n\u2028\u2029\u0085\v\f]+/g, ' ');
}

/**
 * Text written into an agent instruction file can't open or close an HTML comment, so it can't fake or break out
 * of the <!-- carrybrain:start --> / <!-- carrybrain:end --> block or the SKILL.md header comment.
 */
export function neutralize(s: string): string {
  return s.replace(/<!--/g, '&lt;!--').replace(/--!?>/g, '--&gt;');
}

/** A single-line field, ready for a file. */
export const fileLine = (s: string): string => neutralize(oneLine(s)).trim();

/** Skill slugs are folder names: [a-z0-9-] only, no "..", no slashes, at most 64 characters (the SKILL.md name rule). */
export const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_SLUG = 64;

export function slugify(name: string): string {
  const s = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_SLUG).replace(/-+$/g, '');
  return s || 'skill';
}

export const isSafeSlug = (s: string): boolean => s.length <= MAX_SLUG && SLUG.test(s);

// ---------------------------------------------------------------- SKILL.md

/** The second line of every SKILL.md that carrybrain sync writes. A file without it was not written by CarryBrain. */
export const SKILL_FILE_MARK = '<!-- carrybrain:skill (written by carrybrain sync; edit this skill in CarryBrain, changes here are overwritten) -->';

export interface SkillFileInput { name: string; slug: string; description: string; body: string }

/**
 * A multi-line body, safe inside a SKILL.md: no comment open/close (so no marker), and no line that is only "---"
 * (a frontmatter delimiter) at the top or anywhere else. Such a line becomes "\---", which Markdown shows as text.
 */
export function safeBody(body: string): string {
  return neutralize(body.replace(/\r\n?/g, '\n'))
    .split('\n').map((l) => (/^\s*-{3,}\s*$/.test(l) ? l.replace('-', '\\-') : l)).join('\n')
    .trim();
}

/**
 * The SKILL.md shape: name and description in YAML frontmatter, then the steps. The name is the slug (the folder
 * name, as Claude Code expects); the human name heads the body. The description is a JSON string, which is valid
 * YAML, so quotes and colons can't change the frontmatter.
 */
export function renderSkillFile(s: SkillFileInput): string {
  if (!isSafeSlug(s.slug)) throw new Error(`Unsafe skill slug: ${JSON.stringify(s.slug)}`);
  return [
    '---',
    `name: ${s.slug}`,
    `description: ${JSON.stringify(fileLine(s.description))}`,
    '---',
    SKILL_FILE_MARK,
    '',
    `# ${fileLine(s.name)}`,
    '',
    safeBody(s.body),
    '',
  ].join('\n');
}

export interface ParsedSkill { name: string; description: string; body: string }

/** Reads a SKILL.md (frontmatter name/description, Markdown body). Throws with a reason when it isn't one. */
export function parseSkillFile(text: string, fallbackName = ''): ParsedSkill {
  const src = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(src);
  if (!m) throw new Error('no frontmatter (a SKILL.md starts with --- name: … description: … ---)');
  const meta: Record<string, string> = {};
  let lastKey = '';
  for (const raw of m[1].split('\n')) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(raw);
    if (kv) { lastKey = kv[1].toLowerCase(); meta[lastKey] = kv[2]; continue; }
    if (lastKey && /^\s+\S/.test(raw)) meta[lastKey] += ` ${raw.trim()}`; // folded continuation lines
  }
  const unquote = (v: string | undefined) => {
    const t = (v ?? '').trim().replace(/^[>|][-+]?\s*/, '');
    if (t.startsWith('"')) { try { return String(JSON.parse(t)); } catch { return t.slice(1, -1); } }
    if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    return t;
  };
  let body = m[2].replace(/^\n+/, '');
  // Our own files: drop the header comment and the "# Name" heading we added.
  body = body.split('\n').filter((l) => l !== SKILL_FILE_MARK).join('\n').replace(/^\n+/, '');
  const name = unquote(meta.name) || fallbackName;
  const heading = /^#\s+(.+)\n+/.exec(body);
  const display = heading && slugify(heading[1]) === slugify(name) ? heading[1].trim() : '';
  if (display) body = body.slice(heading![0].length);
  const description = oneLine(unquote(meta.description)).trim();
  if (!name.trim()) throw new Error('no name in the frontmatter');
  if (!description) throw new Error('no description in the frontmatter');
  if (!body.trim()) throw new Error('no steps below the frontmatter');
  return { name: (display || name).trim(), description, body: body.trim() };
}
