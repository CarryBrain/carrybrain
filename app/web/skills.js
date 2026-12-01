// Skills (spec 6.14; round-3 picks A and B): the list under the Brain sidebar, and one skill opened with its steps,
// who wrote it, its versions, Edit and Forget. Everything here can be undone from the toast.

import { api } from './api.js';
import { rerender, setNeedsALook } from './app.js';
import { paintSidebar } from './brain.js';
import { paintBar } from './review.js';
import { parseSkill } from './importparse.js';
import { renderMarkdown } from './md.js';
import { day, errorBox, h, icon, loading, mark, shortDate, toast } from './ui.js';

export async function renderSkills(main, { rest }) {
  const sel = rest[0] === 'new' ? 'new' : rest[0] ? Number(rest[0]) : null;
  main.replaceChildren(h('div', { class: 'page' }, loading('Loading skills…')));
  const [brain, list, detail] = await Promise.all([
    api.brain({ lean: true }), api.skills(), typeof sel === 'number' && sel > 0 ? api.skill(sel).catch((e) => ({ error: e })) : null,
  ]);
  setNeedsALook(brain.needs_a_look);

  const sidebar = h('nav', { class: 'topics', 'aria-label': 'Topics' });
  paintSidebar(sidebar, brain, null, 'skills');
  const bar = h('div', { class: 'needs-slot' });
  // Round 14: only the skills that wait, at the top (the Brain page lists everything).
  paintBar(bar, brain.skills_held ?? 0, rerender, { only: 'skills' });

  if (detail) {
    const nav = h('nav', { class: 'skill-nav', 'aria-label': 'Skills' }, h('ul', {}, list.skills.map((s) => {
      const on = detail.skill && s.root_id === detail.skill.root_id;
      return h('li', {}, h('a', { class: `skill-nav-link${on ? ' is-active' : ''}`, href: `#/skills/${s.id}`, 'aria-current': on ? 'page' : null }, s.name));
    })));
    const section = h('section', { class: 'brain-main skill-detail', 'aria-labelledby': 'skill-title' }, bar);
    if (detail.error) section.append(errorBox(detail.error.message, rerender));
    else section.append(...detailView(detail).filter(Boolean));
    main.replaceChildren(h('div', { class: 'brain brain-skill' }, sidebar, nav, section));
    return null;
  }

  const formSlot = h('div', { class: 'skill-form-slot' });
  const newBtn = h('button', {
    type: 'button', class: 'btn btn-quiet btn-sm skill-new', 'aria-expanded': String(sel === 'new'), 'aria-controls': 'skill-form',
    onclick: () => { location.hash = sel === 'new' ? '#/skills' : '#/skills/new'; },
  }, icon('plus', 16), 'New skill');

  const rows = list.skills.length
    ? h('ul', { class: 'skill-list' }, list.skills.map((s) => h('li', {},
      h('a', { class: 'skill-row', href: `#/skills/${s.id}` },
        h('span', { class: 'skill-row-main' }, h('span', { class: 'skill-name' }, s.name), h('span', { class: 'skill-one' }, s.description)),
        h('span', { class: 'agent-tag' }, mark(s.source.agent_kind, s.source.agent_name, 'xs'), s.source.agent_name)))))
    : h('div', { class: 'list-empty' },
      h('p', { class: 'list-empty-title' }, 'No skills yet.'),
      h('p', { class: 'muted' }, 'Agents hand theirs over when they connect. You can also write one, or ', h('a', { href: '#/more/import/files' }, 'import SKILL.md files'), '.'));

  main.replaceChildren(h('div', { class: 'brain' }, sidebar,
    h('section', { class: 'brain-main', 'aria-labelledby': 'skills-title' },
      bar,
      h('div', { class: 'section-head' },
        h('div', {}, h('h1', { class: 'brain-title', id: 'skills-title', tabindex: '-1' }, 'Skills'),
          h('p', { class: 'section-lede-lg' }, 'How you do things. Every agent can use them.')),
        newBtn),
      formSlot,
      rows)));

  if (sel === 'new') {
    formSlot.append(skillForm({
      title: 'New skill', submit: 'Save skill',
      onSave: async (v) => {
        const r = await api.createSkill(v);
        toast('Saved. Every agent can use it now.', { eventId: r.event_id, onUndone: () => { location.hash = '#/skills'; rerender(); } });
        location.hash = `#/skills/${r.skill.id}`;
      },
      onCancel: () => { location.hash = '#/skills'; },
    }));
    formSlot.querySelector('input')?.focus();
  }
  return null;
}

// ---------------------------------------------------------------- one skill (pick B)

function detailView(d) {
  const s = d.skill;
  const live = s.status === 'live';
  const pending = d.versions.find((v) => v.status === 'held');
  const body = h('div', { class: 'skill-body' }, renderMarkdown(s.body));
  const title = h('h1', { class: 'skill-title', id: 'skill-title', tabindex: '-1' }, s.name);
  const use = h('p', { class: 'skill-use' }, `Use when: ${s.description}`);
  const chips = h('p', { class: 'skill-chips' },
    h('span', { class: 'chip chip-source' }, 'Written by', mark(s.source.agent_kind, s.source.agent_name, 'xs'), s.source.agent_name),
    h('span', { class: 'chip-sep', 'aria-hidden': 'true' }, '·'),
    h('span', { class: 'chip' }, `v${s.version}`),
    h('span', { class: 'chip-sep', 'aria-hidden': 'true' }, '·'),
    h('span', { class: 'chip' }, shortDate(s.updated_at)),
    s.source.via === 'file_import' || s.source.via === 'import' ? h('span', { class: 'muted skill-via' }, 'imported from a SKILL.md') : null);

  const versions = h('div', { class: 'skill-versions', id: 'skill-versions', hidden: true },
    h('h2', { class: 'detail-label' }, 'Versions'),
    h('ul', { class: 'history' }, d.versions.map((v) => h('li', { class: 'history-row version-row' },
      h('span', { class: 'history-text' }, `v${v.version}`),
      h('span', { class: 'history-meta' }, ` · ${v.source.agent_name} · ${day(v.updated_at)} · ${v.status === 'live' ? 'live' : v.status === 'held' ? 'waits for your OK' : v.status === 'forgotten' ? 'forgotten' : 'earlier'}`),
      v.id === s.id && v.status !== 'held' ? h('span', { class: 'muted' }, '(this one)') : null,
      v.id !== s.id ? h('a', { class: 'link-btn', href: `#/skills/${v.id}` }, 'Open') : null,
      (v.status === 'replaced' || v.status === 'forgotten') ? h('button', {
        type: 'button', class: 'link-btn', 'aria-label': `Restore v${v.version}`,
        onclick: async () => {
          try {
            const r = await api.skillAction(v.id, 'restore');
            toast(`Restored v${v.version}. Every agent uses it now.`, { eventId: r.event_id, onUndone: rerender });
            if (Number(location.hash.split('/')[2]) === v.id) rerender(); else location.hash = `#/skills/${v.id}`;
          } catch (e) { toast(e.message, { error: true }); }
        },
      }, 'Restore') : null))));

  const versionsBtn = h('button', {
    type: 'button', class: 'btn btn-quiet btn-sm', 'aria-expanded': 'false', 'aria-controls': 'skill-versions',
    onclick: () => {
      versions.hidden = !versions.hidden;
      versionsBtn.setAttribute('aria-expanded', String(!versions.hidden));
    },
  }, 'Versions');
  const foot = h('div', { class: 'skill-foot' });
  const editSlot = h('div', { class: 'skill-edit-slot' });
  const normalFoot = () => foot.replaceChildren(...[
    live ? h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: startEdit }, 'Edit') : null,
    versionsBtn,
    live ? h('button', {
      type: 'button', class: 'btn btn-quiet btn-sm',
      onclick: async () => {
        try {
          const r = await api.skillAction(s.id, 'forget');
          toast(`Forgot ${s.name}. Agents no longer see it.`, { eventId: r.event_id, onUndone: () => { location.hash = `#/skills/${s.id}`; rerender(); } });
          location.hash = '#/skills';
        } catch (e) { toast(e.message, { error: true }); }
      },
    }, 'Forget') : null,
    !live && s.status !== 'held' ? h('button', {
      type: 'button', class: 'btn btn-outline btn-sm',
      onclick: async () => {
        try {
          const r = await api.skillAction(s.id, 'restore');
          toast(`Restored v${s.version}.`, { eventId: r.event_id, onUndone: rerender });
          rerender();
        } catch (e) { toast(e.message, { error: true }); }
      },
    }, 'Restore this version') : null].filter(Boolean));

  function startEdit() {
    const form = skillForm({
      title: `Edit ${s.name}`, initial: s, submit: 'Save new version',
      onSave: async (v) => {
        const r = await api.editSkill(s.id, v);
        if (!r.event_id) { toast('Nothing changed.'); cancel(); return; }
        toast(`Saved v${r.skill.version}. Every agent uses it now.`, { eventId: r.event_id, onUndone: () => { location.hash = `#/skills/${s.id}`; rerender(); } });
        location.hash = `#/skills/${r.skill.id}`;
      },
      onCancel: () => cancel(),
    });
    const cancel = () => { editSlot.replaceChildren(); body.hidden = false; use.hidden = false; chips.hidden = false; normalFoot(); title.focus(); };
    body.hidden = true; use.hidden = true; chips.hidden = true;
    foot.replaceChildren();
    editSlot.replaceChildren(form);
    form.querySelector('input')?.focus();
  }
  normalFoot();

  const status = !live ? h('p', { class: 'skill-status' }, h('span', { class: `status status-${s.status}` },
    s.status === 'held' ? 'waits for your OK' : s.status === 'replaced' ? 'an earlier version' : s.status), d.live_id && d.live_id !== s.id ? h('a', { href: `#/skills/${d.live_id}` }, 'Open the live version') : null) : null;

  return [
    h('a', { class: 'back-link', href: '#/skills' }, icon('back', 16), 'All skills'),
    status, title, use, chips,
    pending && live ? h('p', { class: 'skill-pending' }, h('span', { class: 'dot dot-orange', 'aria-hidden': 'true' }),
      `${pending.source.agent_name} wrote a newer version (v${pending.version}). It waits for your OK in Needs a look.`) : null,
    editSlot, body, versions, foot,
  ];
}

// ---------------------------------------------------------------- new and edit

function skillForm({ title, initial = { name: '', description: '', body: '' }, submit, onSave, onCancel }) {
  const err = h('p', { class: 'field-error', role: 'alert', id: 'skill-form-error' });
  const name = h('input', { class: 'text-input', id: 'skill-name', maxlength: 80, required: true, autocomplete: 'off', 'aria-describedby': 'skill-form-error' });
  const desc = h('input', { class: 'text-input', id: 'skill-desc', maxlength: 500, required: true, autocomplete: 'off', placeholder: "It's Friday or the user asks for the weekly report" });
  const steps = h('textarea', { class: 'editor editor-steps', id: 'skill-body', rows: 10, maxlength: 20000, required: true, 'aria-describedby': 'skill-body-hint', placeholder: '1. First step\n2. Second step' });
  name.value = initial.name; desc.value = initial.description; steps.value = initial.body;
  steps.addEventListener('paste', () => setTimeout(() => {
    const p = parseSkill(steps.value);
    if (!p) return;
    if (!name.value.trim() && p.name) name.value = p.name;
    if (!desc.value.trim() && p.description) desc.value = p.description;
    steps.value = p.body;
  }));
  const save = h('button', { type: 'submit', class: 'btn btn-main btn-sm' }, submit);
  return h('form', {
    class: 'skill-form', id: 'skill-form', 'aria-label': title,
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      save.disabled = true;
      try { await onSave({ name: name.value, description: desc.value, body: steps.value }); } catch (x) { err.textContent = x.message; } finally { save.disabled = false; }
    },
  },
  h('h2', { class: 'skill-form-title' }, title),
  h('label', { class: 'label', for: 'skill-name' }, 'Name'), name,
  h('label', { class: 'label', for: 'skill-desc' }, 'Use when (one line)'), desc,
  h('label', { class: 'label', for: 'skill-body' }, 'Steps'), steps,
  h('p', { class: 'fineprint', id: 'skill-body-hint' }, 'Markdown: numbered steps, - bullets, # headings and `code`. You can also paste a whole SKILL.md here.'),
  err,
  h('div', { class: 'skill-form-actions' }, save, h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: onCancel }, 'Cancel')));
}
