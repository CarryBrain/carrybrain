// #/device: "Connect this computer as an agent?" (spec 6.19). The other half of `carrybrain login`: the terminal shows
// a one-time code; the signed-in owner types it here, sees which computer asked (its name, the address it asked from
// and when), names it, picks read and write or read only, and approves or denies. The code is bound to this brain only
// when approved; the CLI then gets its own key. Hosted: signed-out visitors sign in first and come back here (app.js).

import { api } from './api.js';
import { ago, copyText, h, icon, toast } from './ui.js';

/** "wdjb mjht" -> "WDJB-MJHT" as it is typed (letters only, a dash after four). */
export function formatCodeInput(v) {
  const letters = String(v ?? '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 8);
  return letters.length > 4 ? `${letters.slice(0, 4)}-${letters.slice(4)}` : letters;
}

/**
 * "the same address you're on now" / "a different address from yours": a hint, not proof (VPNs, phones). null: the
 * server can't tell (a local or private address, as behind a proxy without TRUST_PROXY, where everyone looks alike).
 */
export const addressHint = (same) => (same === null || same === undefined
  ? "a local or private address, so it can't tell if it's yours"
  : same ? "the same address you're on now" : 'a different address from yours');

/**
 * The code is always typed by hand, never taken from the link: carrybrain login opens plain #/device, so a link with
 * a code in it can only come from someone else (RFC 8628 5.4, remote phishing). Typing it is the check.
 */
export function renderDevice(main) {
  const card = h('section', { class: 'flow device-card', 'aria-labelledby': 'device-title' });
  main.replaceChildren(h('div', { class: 'page page-narrow device-page' }, card));
  const state = { step: 'enter', code: '', info: null, busy: false, error: '' };

  const title = (text) => h('h1', { class: 'flow-title', id: 'device-title', tabindex: '-1' }, text);
  const fail = (e) => {
    state.error = e.status === 429 ? e.message : e.message || 'Something went wrong.';
    state.busy = false;
    paint();
  };

  function paint() {
    if (state.step === 'enter') return paintEnter();
    if (state.step === 'confirm') return paintConfirm();
    if (state.step === 'approved') return paintDone(true);
    return paintDone(false);
  }

  function paintEnter() {
    const input = h('input', {
      id: 'device-code', class: 'text-input device-code-input', name: 'code', autocomplete: 'off', autocapitalize: 'characters',
      spellcheck: 'false', maxlength: '9', placeholder: 'WDJB-MJHT', 'aria-describedby': 'device-code-help device-error', required: true,
    });
    input.value = state.code;
    input.addEventListener('input', () => {
      const at = input.value.length === input.selectionStart;
      input.value = formatCodeInput(input.value);
      state.code = input.value;
      if (at) input.setSelectionRange(input.value.length, input.value.length);
    });
    const button = h('button', { type: 'submit', class: 'btn btn-main', disabled: state.busy }, 'Continue');
    card.replaceChildren(
      title('Connect a computer'),
      h('p', { class: 'device-lede', id: 'device-code-help' }, 'Type the code your terminal shows after carrybrain login.'),
      h('form', {
        class: 'device-enter',
        onsubmit: async (e) => {
          e.preventDefault();
          if (state.busy) return;
          state.busy = true;
          state.error = '';
          button.disabled = true;
          try {
            state.info = await api.deviceLookup(state.code);
            state.step = 'confirm';
            state.busy = false;
            paint();
            card.querySelector('#device-title')?.focus?.();
          } catch (err) { fail(err); }
        },
      },
      h('label', { class: 'label', for: 'device-code' }, 'Code'),
      h('div', { class: 'device-enter-row' }, input, button),
      h('p', { class: 'field-error', role: 'alert', id: 'device-error' }, state.error)));
    setTimeout(() => input.focus());
  }

  function paintConfirm() {
    const i = state.info;
    const name = h('input', { id: 'device-name', class: 'text-input', maxlength: '80', autocomplete: 'off', spellcheck: 'false' });
    name.value = i.client_name;
    const scope = (value, label, sub) => h('label', { class: 'device-scope', for: `scope-${value}` },
      h('input', { type: 'radio', name: 'scope', id: `scope-${value}`, value, checked: value === (state.scope ?? 'write') }),
      h('span', { class: 'device-scope-text' }, h('span', { class: 'device-scope-name' }, label), h('span', { class: 'device-scope-sub' }, sub)));
    const approve = h('button', { type: 'submit', class: 'btn btn-main', disabled: state.busy }, 'Approve');
    const deny = h('button', {
      type: 'button', class: 'btn btn-quiet', disabled: state.busy,
      onclick: async () => {
        state.busy = true;
        approve.disabled = true;
        deny.disabled = true;
        try { await api.deviceDeny(i.user_code); state.step = 'denied'; state.busy = false; paint(); } catch (err) { fail(err); }
      },
    }, 'Deny');
    const form = h('form', {
      class: 'device-confirm',
      onsubmit: async (e) => {
        e.preventDefault();
        if (state.busy) return;
        state.busy = true;
        state.error = '';
        approve.disabled = true;
        deny.disabled = true;
        state.scope = form.querySelector('input[name="scope"]:checked')?.value ?? 'write';
        try {
          state.result = await api.deviceApprove(i.user_code, name.value.trim(), state.scope);
          state.step = 'approved';
          state.busy = false;
          paint();
        } catch (err) { fail(err); }
      },
    },
    h('dl', { class: 'device-facts' },
      h('div', {}, h('dt', {}, 'Code'), h('dd', { class: 'device-code' }, i.user_code)),
      h('div', {}, h('dt', {}, 'Computer'), h('dd', {}, i.hostname)),
      h('div', {}, h('dt', {}, 'Asked from'), h('dd', {}, i.client_ip, h('span', { class: 'muted' }, ` · ${addressHint(i.same_ip)}`))),
      h('div', {}, h('dt', {}, 'When'), h('dd', {}, ago(i.requested_at)))),
    h('div', { class: 'warn', role: 'note' },
      h('p', { class: 'warn-title' }, 'Only approve if you just ran carrybrain login yourself.'),
      h('p', {}, "Whoever has this code gets a key to your brain. If someone sent it to you, deny it.")),
    h('label', { class: 'label device-label', for: 'device-name' }, 'Name'),
    name,
    h('fieldset', { class: 'device-scopes' },
      h('legend', { class: 'label' }, 'Access'),
      scope('write', 'Read and write', 'Reads your brain and saves what it learns. Each agent carrybrain install connects gets its own key.'),
      scope('read', 'Read only', 'Reads your brain, never saves.')),
    h('p', { class: 'field-error', role: 'alert' }, state.error),
    h('div', { class: 'flow-foot device-foot' }, deny, approve));
    card.replaceChildren(title('Connect this computer as an agent?'), form);
  }

  function paintDone(approved) {
    if (!approved) {
      card.replaceChildren(title('Denied'),
        h('p', { class: 'device-lede', role: 'status' }, 'Nothing was connected. The code no longer works.'),
        h('div', { class: 'flow-foot device-foot' }, h('a', { class: 'btn btn-outline', href: '#/connect' }, 'Back to Connect')));
      return;
    }
    const r = state.result ?? {};
    const cmd = 'carrybrain install';
    card.replaceChildren(title('Computer connected'),
      h('p', { class: 'conn-done device-done', role: 'status' }, h('span', { class: 'conn-done-mark' }, icon('check', 16)),
        `${r.name ?? 'It'} can ${r.scope === 'read' ? 'read' : 'read and save to'} your brain. Go back to your terminal.`),
      h('p', { class: 'muted' }, 'Started with npx @carrybrain/cli or carrybrain setup? It carries on by itself. After carrybrain login, run this next:'),
      h('div', { class: 'cmd' }, h('code', { class: 'cmd-text', 'aria-label': 'Install command' }, cmd),
        h('button', {
          type: 'button', class: 'btn btn-copy',
          onclick: async (e) => {
            const btn = e.currentTarget;
            if (await copyText(cmd).catch(() => false)) { btn.replaceChildren('Copied', icon('check', 14)); setTimeout(() => { if (btn.isConnected) btn.replaceChildren('Copy', icon('copy', 14)); }, 1600); }
            else toast('Copy did not work here. Select the text and copy it by hand.', { error: true });
          },
        }, 'Copy', icon('copy', 14))),
      h('p', { class: 'fineprint' }, 'Finds your agents and connects each one with its own key. Revoke this computer any time on the Connect page.'),
      h('div', { class: 'flow-foot device-foot' }, h('a', { class: 'btn btn-outline', href: '#/connect' }, 'Go to Connect')));
  }

  paint();
}
