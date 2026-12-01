// More: per-agent access (read only / read + write), revoke, import, export, restore a day, sign out.
// Hosted: the Account section (account.js) takes the place of the plain Sign out; #/account opens More there.

import { api } from './api.js';
import { agentRow } from './connect.js';
import { renderImport } from './import.js';
import { renderRestore } from './restore.js';
import { accountSection } from './account.js';
import { h, icon, loading, toast } from './ui.js';

export async function renderMore(main, { session, rest = [], account = null }) {
  if (rest[0] === 'import') return renderImport(main, { rest: rest.slice(1) });
  if (rest[0] === 'restore') return renderRestore(main);
  main.replaceChildren(h('div', { class: 'page page-narrow' }, loading()));
  const hosted = session.mode === 'hosted';
  const [{ agents }, acct] = await Promise.all([
    api.agents(),
    hosted ? accountSection({ params: account?.params, onSignedOut: account?.onSignedOut, onDeleted: account?.onDeleted }) : null,
  ]);

  const agentList = h('ul', { class: 'more-list' });
  const paintAgents = (list) => {
    if (!list.length) {
      agentList.replaceChildren(h('li', { class: 'more-row' }, h('p', { class: 'muted' }, 'No agents yet. ', h('a', { href: '#/connect' }, 'Connect one'), '.')));
      return;
    }
    agentList.replaceChildren(...list.map((a) => h('li', { class: `more-row agent-row${a.revoked_at ? ' is-revoked' : ''}` }, agentRow(a, reloadAgents))));
  };
  async function reloadAgents() {
    try { paintAgents((await api.agents()).agents); } catch (e) { toast(e.message, { error: true }); }
  }
  paintAgents(agents);

  main.replaceChildren(h('div', { class: 'page page-narrow' },
    h('h1', { class: 'page-title' }, 'More'),

    h('section', { class: 'more-section', 'aria-labelledby': 'more-agents' },
      h('h2', { class: 'section-title', id: 'more-agents' }, 'Agents'),
      h('p', { class: 'muted section-lede' }, 'Every agent can read and write by default. Make one read only, or revoke it to cut it off right away.'),
      agentList),

    h('section', { class: 'more-section', 'aria-labelledby': 'more-import' },
      h('h2', { class: 'section-title', id: 'more-import' }, 'Import'),
      h('p', { class: 'muted section-lede' }, 'Bring in what another AI or your files already know. You see everything before it is saved.'),
      h('ul', { class: 'more-list' },
        h('li', { class: 'more-row' },
          h('div', { class: 'more-row-text' }, h('p', { class: 'more-row-title' }, 'Paste from any AI'), h('p', { class: 'muted' }, 'Copy a prompt into ChatGPT, Gemini or any AI, then paste its answer.')),
          h('a', { class: 'btn btn-outline btn-sm', href: '#/more/import' }, icon('import', 16), 'Import')),
        h('li', { class: 'more-row' },
          h('div', { class: 'more-row-text' }, h('p', { class: 'more-row-title' }, 'Files'), h('p', { class: 'muted' }, 'AGENTS.md, CLAUDE.md, Markdown notes and SKILL.md files.')),
          h('a', { class: 'btn btn-outline btn-sm', href: '#/more/import/files' }, icon('upload', 16), 'Import')))),

    h('section', { class: 'more-section', 'aria-labelledby': 'more-export' },
      h('h2', { class: 'section-title', id: 'more-export' }, 'Export'),
      h('p', { class: 'muted section-lede' }, 'Take everything with you, any time.'),
      h('ul', { class: 'more-list' },
        h('li', { class: 'more-row' },
          h('div', { class: 'more-row-text' }, h('p', { class: 'more-row-title' }, 'Markdown'), h('p', { class: 'muted' }, 'What your brain knows now, grouped by topic.')),
          h('a', { class: 'btn btn-outline btn-sm', href: api.exportUrl('md'), download: '' }, icon('download', 16), 'Download')),
        h('li', { class: 'more-row' },
          h('div', { class: 'more-row-text' }, h('p', { class: 'more-row-title' }, 'JSON'), h('p', { class: 'muted' }, 'Everything, with full history, sources and activity.')),
          h('a', { class: 'btn btn-outline btn-sm', href: api.exportUrl('json'), download: '' }, icon('download', 16), 'Download')))),

    h('section', { class: 'more-section', 'aria-labelledby': 'more-restore' },
      h('h2', { class: 'section-title', id: 'more-restore' }, 'Restore'),
      h('p', { class: 'muted section-lede' }, 'Picked the wrong day to tidy up? Put your brain back to how it was.'),
      h('ul', { class: 'more-list' },
        h('li', { class: 'more-row' },
          h('div', { class: 'more-row-text' }, h('p', { class: 'more-row-title' }, 'Restore a day'), h('p', { class: 'muted' }, 'Any of the last 30 days. You can undo it for 7 days.')),
          h('a', { class: 'btn btn-outline btn-sm', href: '#/more/restore' }, icon('history', 16), 'Restore a day')))),

    acct ? acct.section : session.passwordRequired ? h('section', { class: 'more-section', 'aria-labelledby': 'more-account' },
      h('h2', { class: 'section-title', id: 'more-account' }, 'Account'),
      h('ul', { class: 'more-list' },
        h('li', { class: 'more-row' },
          h('div', { class: 'more-row-text' }, h('p', { class: 'more-row-title' }, 'Sign out'), h('p', { class: 'muted' }, 'Your agents stay connected.')),
          h('button', {
            type: 'button', class: 'btn btn-outline btn-sm',
            onclick: async () => {
              // A full load of / (no hash change first): re-rendering a signed-in view here would only log 401s.
              try { await api.logout(); location.replace('/'); } catch (e) { toast(e.message, { error: true }); }
            },
          }, icon('exit', 16), 'Sign out')))) : null));
  // #/account (and the way back from "confirm it's you"): bring the Account section into view.
  if (acct && account?.focusAccount) {
    acct.section.scrollIntoView({ block: 'start' });
    (acct.focus ?? (() => acct.section.focus({ preventScroll: true })))();
  }
  return null;
}
