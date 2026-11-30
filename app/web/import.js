// Import (spec 6.10; round-5 pick "A or C → B"): bring in what another AI or your files already know.
//   A  #/more/import        copy a prompt into any AI, paste its answer (one fact per line, topic: fact)
//   C  #/more/import/files  drop AGENTS.md, CLAUDE.md, notes or SKILL.md; parsed here, in the browser
//   B  "Before we save"     the server's dry run (POST /api/import/preview) grouped as New, Already known,
//                           Needs a look and Skills; Save applies it (POST /api/import) as one event with one Undo.

import { api } from './api.js';
import { COPY_PROMPT, LIMITS, parseFile, parsePaste } from './importparse.js';
import { copyText, h, icon, plural, toast } from './ui.js';

/** Kept while the app is open, so Back (and switching between Paste and Files) never loses what was entered. */
const state = { paste: '', files: [], seq: 0, known: null };

/** The JSON body must stay under the server's 1 MB limit. */
const MAX_BODY_CHARS = 950_000;

export async function renderImport(main, { rest }) {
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
    if (!parsed.items.length) { err.textContent = 'No facts found. Paste lines like "stack: Cloudflare Workers".'; return; }
    if (parsed.items.length > LIMITS.items) { err.textContent = `That's ${parsed.items.length} facts; one import takes up to ${LIMITS.items}. Paste the rest in a second go.`; return; }
    busy(preview, true);
    try {
      const result = await api.importPreview({ items: parsed.items });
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

  const payload = () => ({
    items: state.files.flatMap((f) => (f.error ? [] : f.items)),
    skills: state.files.flatMap((f) => (f.error ? [] : f.skills)),
  });
  const tooMuch = (p) => p.items.length > LIMITS.items ? `That's ${p.items.length} facts; one import takes up to ${LIMITS.items}. Remove a file and import it in a second go.`
    : p.skills.length > LIMITS.skills ? `That's ${p.skills.length} skills; one import takes up to ${LIMITS.skills}.`
      : JSON.stringify(p).length > MAX_BODY_CHARS ? 'That is too much text for one import. Remove a file and import it in a second go.' : null;

  /** "M already known" per file: the server's dry run, in the background, whenever the files change. */
  async function refreshKnown() {
    const p = payload();
    const key = JSON.stringify(p);
    if (!p.items.length && !p.skills.length || tooMuch(p)) { state.known = null; paint(); return; }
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
    const n = p.items.length + p.skills.length;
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
  const save = h('button', { type: 'button', class: 'btn btn-main' });
  const err = h('p', { class: 'field-error', role: 'alert' });

  const label = () => {
    const nf = sel.size;
    const ns = skillSel.size;
    if (!nf && !ns) return known.length || look.length ? 'Save' : 'Nothing to save';
    if (!ns) return `Save ${plural(nf, 'fact')}`;
    if (!nf) return `Save ${plural(ns, 'skill')}`;
    return `Save ${plural(nf, 'fact')} and ${plural(ns, 'skill')}`;
  };
  const paintSave = () => {
    save.replaceChildren(label());
    save.disabled = !sel.size && !skillSel.size && !known.length && !look.length;
  };

  const check = (id, checked, onchange, ...children) => h('li', {},
    h('label', { class: 'pv-row pv-check', for: id }, h('input', { type: 'checkbox', id, checked, onchange }), h('span', { class: 'pv-text' }, ...children)));
  const group = (title, count, cls, list, note, after) => (list.length ? h('section', { class: `pv-group ${cls}` },
    h('h2', { class: 'pv-head' }, title, h('span', { class: 'pv-count' }, ` · ${count}`), note ? h('span', { class: 'pv-note' }, ` ${note}`) : null),
    h('ul', { class: 'pv-list' }, list),
    after ? h('p', { class: 'fineprint pv-after' }, after) : null) : null);
  const topicOf = (v) => h('span', { class: 'pv-topic' }, ` — ${v.topic}`);

  const groups = [
    group('New', fresh.length, 'pv-new', fresh.map((v) => check(`pv-${v.i}`, true, (e) => { if (e.currentTarget.checked) sel.add(v.i); else sel.delete(v.i); paintSave(); }, v.text, topicOf(v)))),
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
    const pick = (v) => ({ text: v.text, topic: v.topic });
    const body = {
      items: [...fresh.filter((v) => sel.has(v.i)), ...known, ...look].map(pick),
      skills: pickable.filter((s) => skillSel.has(s.i)).map((s) => ctx.skills[s.i]),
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
  const undo = r.event_id ? h('button', {
    type: 'button', class: 'btn btn-outline',
    onclick: async () => {
      undo.disabled = true;
      try {
        await api.undo(r.event_id);
        toast('Import undone. Nothing from it is left in your brain.');
        ctx.back();
      } catch (e) { toast(e.message, { error: true }); undo.disabled = false; }
    },
  }, 'Undo import') : null;
  if (r.event_id) toast(line, { eventId: r.event_id, onUndone: ctx.back });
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
