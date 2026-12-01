// Import (spec 6.10; round-5 pick "A or C → B"): bring in what another AI or your files already know.
//   A  #/more/import        copy a prompt into any AI, paste its answer (one fact per line, topic: fact)
//   C  #/more/import/files  drop AGENTS.md, CLAUDE.md, notes or SKILL.md; parsed here, in the browser
//   B  "Before we save"     the server's dry run (POST /api/import/preview) grouped as New, Already known,
//                           Needs a look and Skills; Save applies it (POST /api/import) as one event with one Undo.
//   D  #/more/import/scan/<id>  what `carrybrain scan` found (spec 6.22; round-8 pick D): "Found on your computer",
//                           a source filter and the tabs New / Already known / Needs a look. Same preview and save
//                           routes as B, in batches of 500; the draft is deleted after Save or Cancel.

import { api } from './api.js';
import { COPY_PROMPT, LIMITS, parseFile, parsePaste } from './importparse.js';
import { copyText, h, icon, mark, plural, toast } from './ui.js';

/** Kept while the app is open, so Back (and switching between Paste and Files) never loses what was entered. */
const state = { paste: '', files: [], seq: 0, known: null };

/** The JSON body must stay under the server's 1 MB limit. */
const MAX_BODY_CHARS = 950_000;

export async function renderImport(main, { rest }) {
  if (rest[0] === 'scan' && rest[1]) return scanView(main, rest[1]);
  const mode = rest[0] === 'files' ? 'files' : 'paste';
  if (mode === 'files') filesView(main); else pasteView(main);
  return null;
}

function top(mode) {
  const opt = (m, href, label) => h('a', { class: `import-switch-opt${mode === m ? ' is-on' : ''}`, href, 'aria-current': mode === m ? 'page' : null }, label);
  return h('div', { class: 'import-top' },
    h('a', { class: 'import-back', href: '#/more' }, icon('back', 16), 'More'),
    h('nav', { class: 'import-switch', 'aria-label': 'Import from' }, opt('paste', '#/more/import', 'Paste'), opt('files', '#/more/import/files', 'Files')));
}

function busy(btn, on, label) {
  btn.disabled = on;
  btn.replaceChildren(...(on ? [h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Checking…'] : [label]));
}

// ---------------------------------------------------------------- A: paste

function pasteView(main) {
  const err = h('p', { class: 'field-error', role: 'alert', id: 'import-paste-error' });
  const ta = h('textarea', {
    class: 'editor import-paste', id: 'import-paste', rows: 9, spellcheck: 'false', autocomplete: 'off',
    placeholder: 'stack: Cloudflare Workers + D1\nstyle: short answer first\nclients: Acme invoices on the 1st',
    'aria-describedby': 'import-paste-error',
  });
  ta.value = state.paste;
  const preview = h('button', { type: 'button', class: 'btn btn-main', disabled: !state.paste.trim() }, 'Preview');
  ta.addEventListener('input', () => { state.paste = ta.value; preview.disabled = !ta.value.trim(); err.textContent = ''; });
  preview.addEventListener('click', async () => {
    const parsed = parsePaste(ta.value);
    err.textContent = '';
    if (parsed.error) { err.textContent = parsed.error; return; }
    if (!parsed.items.length && !parsed.focus && !parsed.portrait) { err.textContent = 'No facts found. Paste lines like "stack: Cloudflare Workers".'; return; }
    if (parsed.items.length > LIMITS.items) { err.textContent = `That's ${parsed.items.length} facts; one import takes up to ${LIMITS.items}. Paste the rest in a second go.`; return; }
    busy(preview, true);
    try {
      const result = await api.importPreview({ items: parsed.items, ...(parsed.focus ? { focus: parsed.focus } : {}), ...(parsed.portrait ? { portrait: parsed.portrait } : {}) });
      showPreview(main, { subtitle: `From your paste · ${plural(parsed.lines, 'line')}`, items: parsed.items, skills: [], result, back: () => pasteView(main) });
    } catch (e) { err.textContent = e.message; busy(preview, false, 'Preview'); }
  });

  const copyBtn = h('button', {
    type: 'button', class: 'btn btn-copy prompt-copy',
    onclick: async () => {
      const ok = await copyText(COPY_PROMPT);
      copyBtn.replaceChildren(ok ? 'Copied' : 'Select and copy', icon(ok ? 'check' : 'copy', 14));
      setTimeout(() => copyBtn.replaceChildren('Copy', icon('copy', 14)), 2000);
    },
  }, 'Copy', icon('copy', 14));

  main.replaceChildren(h('div', { class: 'page import-page' },
    top('paste'),
    h('h1', { class: 'import-title', tabindex: '-1' }, 'Bring in what an AI already knows'),
    h('div', { class: 'import-cols' },
      h('section', { class: 'import-col', 'aria-labelledby': 'import-step-1' },
        h('h2', { class: 'import-step', id: 'import-step-1' }, '1. Copy this prompt into ChatGPT, Gemini or any AI'),
        h('div', { class: 'prompt-box' }, copyBtn, h('p', { class: 'prompt-text' }, COPY_PROMPT))),
      h('section', { class: 'import-col', 'aria-labelledby': 'import-step-2' },
        h('h2', { class: 'import-step', id: 'import-step-2' }, h('label', { for: 'import-paste' }, '2. Paste its answer here')),
        ta, err)),
    h('div', { class: 'import-foot' },
      h('p', { class: 'fineprint' }, 'Nothing is saved until you check it on the next step.'),
      preview)));
}

// ---------------------------------------------------------------- C: files

function filesView(main) {
  const err = h('p', { class: 'field-error', role: 'alert' });
  const list = h('ul', { class: 'file-list', 'aria-label': 'Files to import' });
  const preview = h('button', { type: 'button', class: 'btn btn-main' });
  const input = h('input', {
    type: 'file', multiple: true, class: 'sr-only', id: 'import-file-input', tabindex: '-1', 'aria-hidden': 'true',
    accept: '.md,.markdown,.mdx,.txt,text/markdown,text/plain',
    // currentTarget is null after an await: keep the element. Clearing it lets the same file be chosen again.
    onchange: async (e) => { const el = e.currentTarget; await addFiles([...el.files]); el.value = ''; },
  });
  const zone = h('div', { class: 'dropzone' },
    icon('upload', 26),
    h('p', { class: 'dropzone-text' }, 'Drop AGENTS.md, CLAUDE.md, SKILL.md or notes here'),
    h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: () => input.click() }, 'Choose files'),
    input);
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('is-over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('is-over'));
  zone.addEventListener('drop', async (e) => {
    e.preventDefault();
    zone.classList.remove('is-over');
    await addFiles([...(e.dataTransfer?.files ?? [])]);
  });

  async function addFiles(files) {
    err.textContent = '';
    for (const file of files) {
      const path = file.webkitRelativePath || file.name;
      const parsed = file.size > LIMITS.fileBytes ? parseFile(path, '', file.size) : parseFile(path, await file.text(), file.size);
      const entry = { id: ++state.seq, ...parsed };
      const same = state.files.findIndex((f) => f.label === entry.label);
      if (same >= 0) state.files[same] = entry; else state.files.push(entry);
    }
    paint();
    refreshKnown();
  }

  const payload = () => {
    // A CarryBrain export's "Current focus" (spec 6.23): the first file that has one.
    const focus = state.files.find((f) => !f.error && f.focus)?.focus;
    // Its portrait (spec 7.8), the same way.
    const portrait = state.files.find((f) => !f.error && f.portrait)?.portrait;
    return {
      items: state.files.flatMap((f) => (f.error ? [] : f.items)),
      skills: state.files.flatMap((f) => (f.error ? [] : f.skills)),
      ...(focus ? { focus } : {}),
      ...(portrait ? { portrait } : {}),
    };
  };
  const tooMuch = (p) => p.items.length > LIMITS.items ? `That's ${p.items.length} facts; one import takes up to ${LIMITS.items}. Remove a file and import it in a second go.`
    : p.skills.length > LIMITS.skills ? `That's ${p.skills.length} skills; one import takes up to ${LIMITS.skills}.`
      : JSON.stringify(p).length > MAX_BODY_CHARS ? 'That is too much text for one import. Remove a file and import it in a second go.' : null;

  /** "M already known" per file: the server's dry run, in the background, whenever the files change. */
  async function refreshKnown() {
    const p = payload();
    const key = JSON.stringify(p);
    if (!p.items.length && !p.skills.length && !p.focus && !p.portrait || tooMuch(p)) { state.known = null; paint(); return; }
    if (state.known?.key === key) return;
    state.known = { key, result: null };
    try {
      const result = await api.importPreview(p);
      if (state.known?.key === key) { state.known.result = result; paint(); }
    } catch { if (state.known?.key === key) state.known = null; }
  }

  function paint() {
    const p = payload();
    const result = state.known?.key === JSON.stringify(p) ? state.known.result : null;
    let offset = 0;
    list.replaceChildren(...state.files.map((f) => {
      const known = result && !f.error ? result.items.slice(offset, offset + f.items.length).filter((v) => v.verdict === 'duplicate' && v.duplicate_of?.id).length : null;
      if (!f.error) offset += f.items.length;
      const bits = f.error ? [] : [
        f.items.length || !f.skills.length ? plural(f.items.length, 'fact') : null,
        known ? `${known} already known` : null,
        f.skills.length ? plural(f.skills.length, 'skill') : null,
      ].filter(Boolean);
      return h('li', { class: `file-row${f.error ? ' has-error' : ''}` },
        h('span', { class: 'file-ico', 'aria-hidden': 'true' }, /\.md$/i.test(f.label) && !f.skills.length ? 'MD' : icon('file', 20)),
        h('span', { class: 'file-name' }, f.label),
        h('span', { class: 'file-meta' }, f.error ?? bits.join(', ')),
        h('button', {
          type: 'button', class: 'icon-btn icon-btn-plain file-remove', 'aria-label': `Remove ${f.label}`,
          onclick: () => { state.files = state.files.filter((x) => x.id !== f.id); paint(); refreshKnown(); list.querySelector('.file-remove')?.focus(); },
        }, icon('x', 18)));
    }));
    list.hidden = !state.files.length;
    const n = p.items.length + p.skills.length + (p.focus ? 1 : 0) + (p.portrait ? 1 : 0);
    const label = n ? `Preview ${plural(n, 'item')}` : 'Preview';
    preview.replaceChildren(label);
    preview.disabled = !n;
    preview.onclick = async () => {
      err.textContent = '';
      const problem = tooMuch(p);
      if (problem) { err.textContent = problem; return; }
      busy(preview, true);
      try {
        const res = state.known?.key === JSON.stringify(p) && state.known.result ? state.known.result : await api.importPreview(p);
        const files = state.files.filter((f) => !f.error).length;
        showPreview(main, { subtitle: `From ${plural(files, 'file')} · ${plural(n, 'item')}`, items: p.items, skills: p.skills, result: res, back: () => filesView(main) });
      } catch (e) { err.textContent = e.message; busy(preview, false, label); }
    };
  }

  main.replaceChildren(h('div', { class: 'page import-page' },
    top('files'),
    h('div', { class: 'import-panel' },
      h('h1', { class: 'import-title', tabindex: '-1' }, 'Import from files'),
      zone,
      list,
      h('div', { class: 'import-foot' },
        h('p', { class: 'fineprint' }, 'Read in your browser. Up to 1 MB and 2,000 lines per file.'),
        preview),
      err)));
  paint();
  refreshKnown();
}

// ---------------------------------------------------------------- B: before we save

const HOLD_BADGE = { conflict: 'Conflict', instruction: 'Reads like an instruction', source: 'From the web' };
const REFUSE_BADGE = { secret: 'Secret', marker: 'CarryBrain marker', too_long: 'Too long', empty: 'Empty', not_lasting: 'Not lasting', replaces_gone: 'Refused', invalid: 'Incomplete', same_name: 'Same name twice', instruction: 'Refused' };

const badge = (text, cls = '') => h('span', { class: `pv-badge ${cls}` }, text);

function showPreview(main, ctx) {
  const { result } = ctx;
  const rows = result.items.map((v, i) => ({ ...v, i }));
  const fresh = rows.filter((v) => v.verdict === 'new');
  const known = rows.filter((v) => v.verdict === 'duplicate' && v.duplicate_of?.id);
  const look = rows.filter((v) => v.verdict === 'held');
  const refused = rows.filter((v) => v.verdict === 'refused');
  const skills = result.skills.map((v, i) => ({ ...v, i }));
  const pickable = skills.filter((s) => ['new', 'update', 'held'].includes(s.verdict));
  const skillsKnown = skills.filter((s) => s.verdict === 'duplicate');
  const skillsRefused = skills.filter((s) => s.verdict === 'refused');

  const sel = new Set(fresh.map((v) => v.i));
  const skillSel = new Set();
  // An imported "Current focus" (spec 6.23): ticked when it is new, and saved as the focus.
  // One that reads like an instruction is not ticked: if ticked, it waits in "needs a look" (the server holds it).
  const focus = result.focus?.status === 'saved' || result.focus?.status === 'held' ? result.focus : null;
  let focusOn = focus?.status === 'saved';
  // The imported portrait (spec 7.8), the same way.
  const portrait = result.portrait?.status === 'saved' || result.portrait?.status === 'held' ? result.portrait : null;
  let portraitOn = portrait?.status === 'saved';
  const save = h('button', { type: 'button', class: 'btn btn-main' });
  const err = h('p', { class: 'field-error', role: 'alert' });

  const label = () => {
    const nf = sel.size;
    const ns = skillSel.size;
    if (!nf && !ns) return known.length || look.length || focusOn || portraitOn ? 'Save' : 'Nothing to save';
    if (!ns) return `Save ${plural(nf, 'fact')}`;
    if (!nf) return `Save ${plural(ns, 'skill')}`;
    return `Save ${plural(nf, 'fact')} and ${plural(ns, 'skill')}`;
  };
  const paintSave = () => {
    save.replaceChildren(label());
    save.disabled = !sel.size && !skillSel.size && !known.length && !look.length && !focusOn && !portraitOn;
  };

  const check = (id, checked, onchange, ...children) => h('li', {},
    h('label', { class: 'pv-row pv-check', for: id }, h('input', { type: 'checkbox', id, checked, onchange }), h('span', { class: 'pv-text' }, ...children)));
  const group = (title, count, cls, list, note, after) => (list.length ? h('section', { class: `pv-group ${cls}` },
    h('h2', { class: 'pv-head' }, title, h('span', { class: 'pv-count' }, ` · ${count}`), note ? h('span', { class: 'pv-note' }, ` ${note}`) : null),
    h('ul', { class: 'pv-list' }, list),
    after ? h('p', { class: 'fineprint pv-after' }, after) : null) : null);
  const topicOf = (v) => h('span', { class: 'pv-topic' }, ` — ${v.topic}`);
  const kindOf = (v) => (v.kind === 'decision' || v.kind === 'lesson' ? badge(v.kind === 'decision' ? 'Decision' : 'Lesson') : null);

  const groups = [
    portrait ? group('Portrait', 1, 'pv-focus', [check('pv-portrait', portraitOn, (e) => { portraitOn = e.currentTarget.checked; paintSave(); }, portrait.text,
      portrait.status === 'held' ? [badge('Reads like an instruction: it will wait', 'pv-badge-held'), h('span', { class: 'pv-why' }, portrait.reason)] : h('span', { class: 'pv-topic' }, ' — replaces your portrait'))]) : null,
    focus ? group('Current focus', 1, 'pv-focus', [check('pv-focus', focusOn, (e) => { focusOn = e.currentTarget.checked; paintSave(); }, focus.text,
      focus.status === 'held' ? [badge('Reads like an instruction: it will wait', 'pv-badge-held'), h('span', { class: 'pv-why' }, focus.reason)] : h('span', { class: 'pv-topic' }, ' — replaces your current focus'))]) : null,
    group('New', fresh.length, 'pv-new', fresh.map((v) => check(`pv-${v.i}`, true, (e) => { if (e.currentTarget.checked) sel.add(v.i); else sel.delete(v.i); paintSave(); }, v.text, topicOf(v), kindOf(v)))),
    group('Already known', known.length + skillsKnown.length, 'pv-known', [
      ...known.map((v) => h('li', { class: 'pv-row' }, h('span', { class: 'pv-text' },
        v.text, h('span', { class: 'pv-topic' }, v.duplicate_of.status === 'held' ? ' — already waits for your OK' : ' — will add as a source')))),
      ...skillsKnown.map((s) => h('li', { class: 'pv-row' }, h('span', { class: 'pv-text' }, s.name, h('span', { class: 'pv-topic' }, ' — this skill is already live')))),
    ]),
    group('Needs a look', look.length, 'pv-look', look.map((v) => h('li', { class: 'pv-row pv-row-look' },
      h('span', { class: 'pv-text' }, v.text,
        v.conflict_with ? h('span', { class: 'pv-topic' }, ` — disagrees with ${v.conflict_with.text}`) : null,
        badge(HOLD_BADGE[v.code] ?? 'Held', 'pv-badge-held')),
      v.code !== 'conflict' ? h('span', { class: 'pv-why' }, v.reason) : null)), null, 'These are saved as waiting. You decide on each one at the top of the Brain page.'),
    group('Skills', pickable.length, 'pv-skills', pickable.map((s) => check(`pvs-${s.i}`, false, (e) => { if (e.currentTarget.checked) skillSel.add(s.i); else skillSel.delete(s.i); paintSave(); },
      h('span', { class: 'pv-skill-name' }, s.name), h('span', { class: 'pv-topic' }, ` — ${s.description}`),
      s.verdict === 'update' ? badge(`New version of ${s.update_of.name}`) : null,
      s.verdict === 'held' ? badge('Reads risky: it will wait', 'pv-badge-held') : null,
      s.verdict === 'held' ? h('span', { class: 'pv-why' }, s.reason) : null)), '(each waits for your OK)'),
    group('Won\'t be saved', refused.length + skillsRefused.length, 'pv-refused', [
      ...refused.map((v) => h('li', { class: 'pv-row' }, h('span', { class: 'pv-text' },
        v.code === 'secret' ? h('span', { class: 'pv-hidden' }, 'A line hidden here') : v.text.length > 140 ? `${v.text.slice(0, 140)}…` : v.text,
        badge(REFUSE_BADGE[v.code] ?? 'Refused')), h('span', { class: 'pv-why' }, v.reason))),
      ...skillsRefused.map((s) => h('li', { class: 'pv-row' }, h('span', { class: 'pv-text' }, s.name || 'A skill', badge(REFUSE_BADGE[s.code] ?? 'Refused')), h('span', { class: 'pv-why' }, s.reason))),
    ]),
  ].filter(Boolean);

  save.addEventListener('click', async () => {
    err.textContent = '';
    const pick = (v) => ({ text: v.text, topic: v.topic, ...(v.kind ? { kind: v.kind } : {}), ...(v.why ? { why: v.why } : {}), ...(v.project ? { project: v.project } : {}) });
    const body = {
      items: [...fresh.filter((v) => sel.has(v.i)), ...known, ...look].map(pick),
      skills: pickable.filter((s) => skillSel.has(s.i)).map((s) => ctx.skills[s.i]),
      ...(focus && focusOn ? { focus: focus.text } : {}),
      ...(portrait && portraitOn ? { portrait: portrait.text } : {}),
    };
    save.disabled = true;
    save.replaceChildren(h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Saving…');
    try {
      const r = await api.importApply(body);
      showDone(main, r, ctx);
    } catch (e) { err.textContent = e.message; paintSave(); }
  });
  paintSave();

  const empty = !groups.length ? h('p', { class: 'muted pv-empty' }, 'Nothing to import here.') : null;
  main.replaceChildren(h('div', { class: 'page import-page' },
    h('div', { class: 'import-panel pv' },
      h('h1', { class: 'import-title pv-title', tabindex: '-1' }, 'Before we save'),
      h('p', { class: 'pv-sub' }, ctx.subtitle),
      empty, ...groups,
      h('div', { class: 'import-foot pv-foot' },
        h('button', { type: 'button', class: 'btn btn-quiet', onclick: ctx.back }, 'Back'),
        save),
      err)));
  main.querySelector('.pv-title').focus();
}

// ---------------------------------------------------------------- after saving

/** "Saved 12 · 3 already known · 1 waits for you" (and the skills, when there were any). */
export function resultLine(c) {
  const waits = c.held + c.skills_held;
  return [
    `Saved ${c.saved}`,
    c.known ? `${c.known} already known` : null,
    waits ? `${waits} ${waits === 1 ? 'waits' : 'wait'} for you` : null,
    c.skills_saved ? `${plural(c.skills_saved, 'skill')} live` : null,
    c.refused + c.skills_refused ? `${c.refused + c.skills_refused} not saved` : null,
  ].filter(Boolean).join(' · ');
}

function showDone(main, r, ctx) {
  const line = resultLine(r.counts);
  // A scan saves in batches (one event each): Undo takes back all of them, newest first.
  const ids = r.event_ids ?? (r.event_id ? [r.event_id] : []);
  const undoAll = async () => { for (const id of [...ids].reverse()) await api.undo(id); };
  const undo = ids.length ? h('button', {
    type: 'button', class: 'btn btn-outline',
    onclick: async () => {
      undo.disabled = true;
      try {
        await undoAll();
        toast('Import undone. Nothing from it is left in your brain.');
        ctx.back();
      } catch (e) { toast(e.message, { error: true }); undo.disabled = false; }
    },
  }, 'Undo import') : null;
  if (ids.length === 1) toast(line, { eventId: ids[0], onUndone: ctx.back });
  else if (ids.length) toast(line, { undo: undoAll, onUndone: ctx.back });
  // The text is in the brain now; start the next import fresh.
  state.paste = '';
  state.files = [];
  state.known = null;
  main.replaceChildren(h('div', { class: 'page import-page' },
    h('div', { class: 'import-panel import-done' },
      h('p', { class: 'done-mark', 'aria-hidden': 'true' }, icon('check', 22)),
      h('h1', { class: 'import-title', tabindex: '-1' }, 'In your brain'),
      h('p', { class: 'done-line', role: 'status' }, line),
      r.counts.held + r.counts.skills_held ? h('p', { class: 'muted done-note' }, 'What waits for you is under "needs a look" at the top of the Brain page.') : null,
      h('div', { class: 'done-actions' },
        h('a', { class: 'btn btn-main', href: '#/brain' }, 'Open the Brain'),
        undo,
        h('a', { class: 'btn btn-quiet', href: '#/more/import', onclick: () => { if (location.hash === '#/more/import') pasteView(main); } }, 'Import more')))));
  main.querySelector('.import-title').focus();
}

// ---------------------------------------------------------------- D: found on your computer (carrybrain scan)

/** The source filter: what each kind of file is called, and its mark. */
export const SCAN_SOURCES = {
  'claude-memory': { label: 'Claude Code memory', kind: 'claude_code' },
  'claude-md': { label: 'CLAUDE.md', icon: 'file' },
  'agents-md': { label: 'AGENTS.md', icon: 'file' },
  cursor: { label: 'Cursor rules', kind: 'cursor' },
  gemini: { label: 'GEMINI.md', kind: 'gemini' },
  devin: { label: 'Devin rules', icon: 'file' },
  copilot: { label: 'Copilot instructions', icon: 'file' },
  cline: { label: 'Cline rules', icon: 'file' },
  skills: { label: 'Skills', icon: 'layers' },
};
const BATCH = { items: LIMITS.items, skills: LIMITS.skills, chars: 900_000 };

/**
 * A draft's candidates, flat: facts and skills with their source. The same fact text twice is one candidate (it keeps
 * the first file it came from), so batches never disagree about a duplicate.
 */
export function flattenDraft(draft) {
  const facts = [];
  const skills = [];
  const seen = new Set();
  for (const f of draft.files ?? []) {
    const src = { kind: SCAN_SOURCES[f.kind] ? f.kind : 'claude-md', file: String(f.label ?? '').split('/').pop(), project: f.project ?? null };
    for (const it of f.items ?? []) {
      const key = String(it.text).toLowerCase().replace(/\s+/g, ' ').trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      facts.push({ text: it.text, topic: it.topic, src });
    }
    for (const k of f.skills ?? []) skills.push({ skill: { name: k.name, description: k.description, body: k.body }, src: { ...src, kind: 'skills' } });
  }
  return { facts, skills };
}

/** Splits facts and skills into requests the server takes (500 facts, 50 skills, under 1 MB). */
export function batches(facts, skills) {
  const out = [];
  let cur = { items: [], skills: [], chars: 0 };
  const push = () => { if (cur.items.length || cur.skills.length) out.push(cur); cur = { items: [], skills: [], chars: 0 }; };
  for (const f of facts) {
    const c = JSON.stringify(f).length;
    if (cur.items.length >= BATCH.items || cur.chars + c > BATCH.chars) push();
    cur.items.push(f); cur.chars += c;
  }
  for (const s of skills) {
    const c = JSON.stringify(s).length;
    if (cur.skills.length >= BATCH.skills || cur.chars + c > BATCH.chars) push();
    cur.skills.push(s); cur.chars += c;
  }
  push();
  return out.map(({ items, skills: sk }) => ({ items, skills: sk }));
}

async function scanView(main, id) {
  main.replaceChildren(h('div', { class: 'page import-page' }, h('p', { class: 'loading', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Opening what was found…')));
  let draft;
  try { draft = await api.importDraft(id); } catch (e) {
    if (e.status !== 404) throw e;
    main.replaceChildren(h('div', { class: 'page import-page' }, h('div', { class: 'import-panel import-done' },
      h('h1', { class: 'import-title', tabindex: '-1' }, 'This scan is gone'),
      h('p', { class: 'done-line' }, e.message),
      h('p', { class: 'muted done-note' }, 'Run carrybrain scan again to find what your agents know.'),
      h('div', { class: 'done-actions' }, h('a', { class: 'btn btn-main', href: '#/more' }, 'Back to More')))));
    return null;
  }
  const { facts, skills } = flattenDraft(draft);
  // The server's dry run, a batch at a time (it writes nothing).
  const verdicts = [];
  const skillVerdicts = [];
  for (const b of batches(facts.map((f) => ({ text: f.text, topic: f.topic })), skills.map((s) => s.skill))) {
    const r = await api.importPreview(b);
    verdicts.push(...r.items);
    skillVerdicts.push(...r.skills);
  }
  const rows = [
    ...facts.map((f, i) => ({ ...verdicts[i], src: f.src, i, type: 'fact' })),
    ...skills.map((s, i) => ({ ...skillVerdicts[i], src: s.src, i, type: 'skill', skill: s.skill })),
  ];
  const tabOf = (r) => {
    if (r.type === 'skill') return r.verdict === 'duplicate' ? 'known' : r.verdict === 'refused' ? 'refused' : r.verdict === 'held' ? 'look' : 'new';
    if (r.verdict === 'new') return 'new';
    if (r.verdict === 'duplicate') return 'known';
    if (r.verdict === 'held') return 'look';
    return 'refused';
  };
  for (const r of rows) r.tab = tabOf(r);
  // New facts are ticked; skills (instructions by nature) each need their own tick, as in the file import.
  const sel = new Set(rows.filter((r) => r.tab === 'new' && r.type === 'fact').map((r) => `${r.type}:${r.i}`));
  const keyOf = (r) => `${r.type}:${r.i}`;
  const projects = new Set(draft.files.map((f) => f.project).filter(Boolean)).size;
  const total = rows.length;
  let filter = 'all';
  let tab = 'new';

  const side = h('nav', { class: 'scan-side', 'aria-label': 'Sources' });
  const tabs = h('div', { class: 'scan-tabs', role: 'tablist', 'aria-label': 'What happens to each' });
  const list = h('ul', { class: 'scan-list', id: 'scan-list', role: 'tabpanel' });
  const foot = h('p', { class: 'fineprint scan-refused' });
  const save = h('button', { type: 'button', class: 'btn btn-main scan-save' });
  const err = h('p', { class: 'field-error', role: 'alert' });

  const inFilter = (r) => filter === 'all' || r.src.kind === filter;
  const srcIcon = (k) => { const s = SCAN_SOURCES[k] ?? SCAN_SOURCES['claude-md']; return s.kind ? mark(s.kind, s.label, 'xs') : icon(s.icon, 18); };

  function paint() {
    const counts = {};
    for (const r of rows) counts[r.src.kind] = (counts[r.src.kind] ?? 0) + 1;
    const opt = (k, label, n, ico) => h('button', {
      type: 'button', class: `scan-src${filter === k ? ' is-on' : ''}`, 'aria-pressed': filter === k ? 'true' : 'false',
      onclick: () => { filter = k; paint(); side.querySelector('.is-on')?.focus(); },
    }, h('span', { class: 'scan-src-ico' }, ico), h('span', { class: 'scan-src-label' }, label), h('span', { class: 'scan-src-n' }, String(n)));
    side.replaceChildren(opt('all', 'All sources', total, icon('all', 18)),
      ...Object.keys(SCAN_SOURCES).filter((k) => counts[k]).map((k) => opt(k, SCAN_SOURCES[k].label, counts[k], srcIcon(k))));

    const shown = rows.filter(inFilter);
    const n = (t) => shown.filter((r) => r.tab === t).length;
    const tabBtn = (t, label) => h('button', {
      type: 'button', role: 'tab', class: `scan-tab${tab === t ? ' is-on' : ''}`, 'aria-selected': tab === t ? 'true' : 'false', 'aria-controls': 'scan-list',
      onclick: () => { tab = t; paint(); tabs.querySelector('.is-on')?.focus(); },
    }, label, h('span', { class: 'scan-tab-n' }, String(n(t))));
    tabs.replaceChildren(tabBtn('new', 'New'), tabBtn('known', 'Already known'), tabBtn('look', 'Needs a look'));

    const meta = (r) => h('span', { class: 'scan-meta' }, ` · ${r.type === 'skill' ? 'SKILL.md' : r.src.file}${r.src.project ? ` · ${r.src.project}` : ''}`);
    const text = (r) => (r.type === 'skill' ? [h('span', { class: 'pv-skill-name' }, r.name || r.skill.name), h('span', { class: 'pv-badge' }, 'Skill')] : [r.text]);
    const items = shown.filter((r) => r.tab === tab);
    list.replaceChildren(...(items.length ? items.map((r) => {
      if (tab === 'new') {
        const id = `scan-${r.type}-${r.i}`;
        return h('li', {}, h('label', { class: 'scan-row scan-check', for: id },
          h('input', { type: 'checkbox', id, checked: sel.has(keyOf(r)), onchange: (e) => { if (e.currentTarget.checked) sel.add(keyOf(r)); else sel.delete(keyOf(r)); paintSave(); } }),
          h('span', { class: 'scan-text' }, ...text(r), meta(r),
            r.verdict === 'update' ? h('span', { class: 'pv-why' }, `New version of ${r.update_of.name}`) : null)));
      }
      const why = tab === 'known'
        ? (r.duplicate_of?.status === 'held' ? 'Already waits for your OK' : r.type === 'skill' ? 'This skill is already live' : r.duplicate_of?.index !== undefined ? 'Same as another line here' : 'Will add as a source')
        : r.conflict_with ? `Disagrees with: ${r.conflict_with.text}` : r.reason;
      return h('li', {}, h('div', { class: 'scan-row' }, h('span', { class: 'scan-text' }, ...text(r), meta(r), why ? h('span', { class: 'pv-why' }, why) : null)));
    }) : [h('li', { class: 'scan-empty muted' }, tab === 'new' ? 'Nothing new here.' : tab === 'known' ? 'Nothing your brain already knows.' : 'Nothing needs a look.')]));
    const refused = shown.filter((r) => r.tab === 'refused').length;
    foot.textContent = tab === 'look' && n('look') ? 'These are saved as waiting. You decide on each one at the top of the Brain page.'
      : refused ? `${plural(refused, 'line')} won't be saved (secrets, CarryBrain markers or too long).` : '';
    paintSave();
  }

  const chosen = () => rows.filter((r) => r.tab === 'new' && sel.has(keyOf(r)));
  function paintSave() {
    const nf = chosen().length;
    const extra = rows.filter((r) => r.type === 'fact' && (r.tab === 'known' || r.tab === 'look')).length;
    save.replaceChildren(nf ? `Save ${nf} to your brain` : extra ? 'Save to your brain' : 'Nothing to save');
    save.disabled = !nf && !extra;
  }

  save.addEventListener('click', async () => {
    err.textContent = '';
    save.disabled = true;
    save.replaceChildren(h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Saving…');
    const pickFacts = rows.filter((r) => r.type === 'fact' && ((r.tab === 'new' && sel.has(keyOf(r))) || r.tab === 'known' || r.tab === 'look')).map((r) => ({ text: r.text, topic: r.topic }));
    const pickSkills = rows.filter((r) => r.type === 'skill' && r.tab === 'new' && sel.has(keyOf(r))).map((r) => r.skill);
    const sum = { saved: 0, known: 0, held: 0, refused: 0, skills_saved: 0, skills_held: 0, skills_known: 0, skills_refused: 0 };
    const ids = [];
    try {
      for (const b of batches(pickFacts, pickSkills)) {
        const r = await api.importApply(b);
        for (const k of Object.keys(sum)) sum[k] += r.counts[k] ?? 0;
        if (r.event_id) ids.push(r.event_id);
      }
      try { await api.deleteDraft(id); } catch { /* it expires anyway */ }
      showDone(main, { counts: sum, event_ids: ids }, { back: () => { location.hash = '#/more'; } });
    } catch (e) {
      err.textContent = ids.length ? `${e.message} Part of it was saved; Undo on the next screen takes it back.` : e.message;
      paintSave();
    }
  });

  const cancel = h('button', {
    type: 'button', class: 'btn btn-quiet',
    onclick: async () => {
      cancel.disabled = true;
      try { await api.deleteDraft(id); } catch { /* it expires anyway */ }
      toast('Cancelled. Nothing was saved, and the scan is gone from CarryBrain.');
      location.hash = '#/more';
    },
  }, 'Cancel');

  paint();
  main.replaceChildren(h('div', { class: 'page scan-page' },
    h('div', { class: 'scan-head' },
      h('h1', { class: 'scan-title', tabindex: '-1' }, 'Found on your computer'),
      h('p', { class: 'scan-sub' }, `${plural(total, 'thing')}${projects ? ` from ${plural(projects, 'project')}` : ''}. Nothing is saved until you say so.`)),
    h('div', { class: 'scan-grid' }, side, h('div', { class: 'scan-main' }, tabs, list, foot)),
    h('div', { class: 'scan-foot' }, err, save, cancel)));
  main.querySelector('.scan-title').focus();
  return null;
}
