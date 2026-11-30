// Hosted only: the Account section of More (also opened as #/account, where Google/GitHub send you back after
// "confirm it's you"). Email and sign-in methods, change or set a password, sign out everywhere, export, delete.
//   A password change or a delete needs the current password, or, for an account without one, a Google/GitHub
//   sign-in in the last 5 minutes (/auth/<provider>?intent=reauth, back to #/account?reauth=ok). The server answers
//   403 reauth_required when that is missing; then we send them to confirm and remember what they were doing.

import { api } from './api.js';
import { authConfig, busy, charCount, field, formError, methodsText, oauthButton, oauthErrorText, passwordMin } from './auth.js';
import { h, icon, toast } from './ui.js';

const KEY_REAUTH_FOR = 'cb-reauth-for';
const KEY_REAUTH_AT = 'cb-reauth-at';
const REAUTH_MS = 5 * 60_000;
const DELETE_WORD = 'delete';

const store = {
  get(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { if (v === null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); } catch { /* private mode */ } },
};

const oauthProviders = (me) => (me.providers ?? []).filter((p) => p === 'google' || p === 'github');
const recentlyConfirmed = () => Date.now() - Number(store.get(KEY_REAUTH_AT) ?? 0) < REAUTH_MS;

/**
 * The section element. params: the #/account query (reauth=ok, error=reauth_mismatch).
 * onDeleted(): the account is gone (app.js shows the goodbye screen).
 */
export async function accountSection({ params, onSignedOut, onDeleted }) {
  const [me, cfg] = await Promise.all([api.me(), authConfig().catch(() => null)]);
  const minLen = passwordMin(cfg); // the server's rule (/api/auth/config), not a copy of it
  let opened = null; // which inline form is open: 'password' | 'delete'

  if (params?.get('reauth') === 'ok') store.set(KEY_REAUTH_AT, String(Date.now()));
  const resume = params?.get('reauth') === 'ok' ? store.get(KEY_REAUTH_FOR) : null;
  store.set(KEY_REAUTH_FOR, null);

  const banner = params?.get('error')
    ? h('p', { class: 'auth-notice', role: 'alert' }, oauthErrorText(params.get('error')))
    : params?.get('reauth') === 'ok' && resume
      ? h('p', { class: 'auth-notice auth-notice-ok', role: 'status' }, 'Thanks, that was you. Finish within 5 minutes.')
      : null;

  /** "Confirm it's you" with each linked provider; remembers what to reopen on the way back. */
  const reauthBox = (forWhat, text) => h('div', { class: 'reauth' },
    h('p', {}, text),
    h('div', { class: 'reauth-actions' }, oauthProviders(me).map((p) => {
      const a = oauthButton(p, { intent: 'reauth', label: `Confirm with ${p === 'google' ? 'Google' : 'GitHub'}` });
      a.classList.add('btn-sm');
      a.addEventListener('click', () => store.set(KEY_REAUTH_FOR, forWhat));
      return a;
    })));

  // ------------------------------------------------ password
  const pwRow = h('li', { class: 'more-row' });
  const paintPassword = () => {
    const has = me.has_password;
    const openBtn = h('button', {
      type: 'button', class: 'btn btn-outline btn-sm',
      onclick: () => { opened = 'password'; paintPassword(); pwRow.querySelector('input')?.focus(); },
    }, has ? 'Change password' : 'Set a password');
    pwRow.replaceChildren(
      h('div', { class: 'more-row-text' },
        h('p', { class: 'more-row-title' }, 'Password'),
        h('p', { class: 'muted' }, has ? 'Changing it signs you out on every other device.' : 'Add one to sign in with your email too.')),
      ...(opened === 'password' ? [] : [openBtn]));
    if (opened !== 'password') return;

    if (!has && !recentlyConfirmed()) {
      pwRow.append(h('div', { class: 'confirm confirm-plain' },
        reauthBox('password', "To keep your account safe, confirm it's you first."),
        h('div', { class: 'confirm-actions' }, h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: () => { opened = null; paintPassword(); } }, 'Cancel'))));
      return;
    }
    const current = has ? field({ label: 'Current password', type: 'password', name: 'current-password', autocomplete: 'current-password' }) : null;
    const next = field({ label: 'New password', type: 'password', name: 'new-password', autocomplete: 'new-password', hint: `At least ${minLen} characters` });
    const err = formError();
    const save = h('button', { class: 'btn btn-main btn-sm', type: 'submit' }, 'Save password');
    const form = h('form', {
      class: 'confirm confirm-plain account-form', novalidate: true,
      onsubmit: async (e) => {
        e.preventDefault();
        err.textContent = '';
        if (current && !current.input.value) { current.setError('Enter your current password.'); current.input.focus(); return; }
        if (charCount(next.input.value) < minLen) { next.setError(`Use at least ${minLen} characters.`); next.input.focus(); return; }
        await busy(save, 'Saving…', async () => {
          try {
            await api.changePassword({ new_password: next.input.value, ...(current ? { current_password: current.input.value } : {}) });
            me.has_password = true;
            opened = null;
            paintPassword();
            paintMethods();
            toast('Password saved. Other devices are signed out.');
          } catch (x) {
            if (x.code === 'wrong_password') { current?.setError(x.message); current?.input.select(); } else if (String(x.code).startsWith('password_')) { next.setError(x.message); next.input.focus(); } else if (x.code === 'reauth_required') {
              store.set(KEY_REAUTH_AT, null);
              form.replaceWith(h('div', { class: 'confirm confirm-plain' }, reauthBox('password', `${x.message} Then try again.`)));
            } else err.textContent = x.message;
          }
        });
      },
    },
    h('input', { type: 'email', name: 'username', autocomplete: 'username', hidden: true, value: me.email }),
    current?.wrap, next.wrap, err,
    h('div', { class: 'confirm-actions' }, save,
      h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: () => { opened = null; paintPassword(); } }, 'Cancel')));
    pwRow.append(form);
  };

  // ------------------------------------------------ who
  const methods = h('p', { class: 'muted' });
  const paintMethods = () => { methods.textContent = methodsText(oauthProviders(me), me.has_password); };
  paintMethods();

  // ------------------------------------------------ sign out
  const signOutBtn = h('button', {
    type: 'button', class: 'btn btn-outline btn-sm',
    onclick: async () => {
      await busy(signOutBtn, 'Signing out…', async () => {
        try { await api.logout(); onSignedOut(); } catch (e) { toast(e.message, { error: true }); }
      });
    },
  }, icon('exit', 16), 'Sign out');

  // ------------------------------------------------ delete
  const delRow = h('li', { class: 'more-row' });
  const paintDelete = () => {
    const openBtn = h('button', {
      type: 'button', class: 'btn btn-outline btn-sm btn-danger',
      onclick: () => {
        opened = 'delete';
        paintDelete();
        delRow.querySelector('input:not([hidden]), .btn-oauth')?.focus({ preventScroll: true });
        delRow.lastElementChild?.scrollIntoView({ block: 'nearest' });
      },
    }, 'Delete account');
    delRow.replaceChildren(
      h('div', { class: 'more-row-text' },
        h('p', { class: 'more-row-title' }, 'Delete account'),
        h('p', { class: 'muted' }, 'Deletes your brain, its history and backups, and cuts off every agent.')),
      ...(opened === 'delete' ? [] : [openBtn]));
    if (opened !== 'delete') return;

    const cancel = h('button', { type: 'button', class: 'btn btn-quiet btn-sm', onclick: () => { opened = null; paintDelete(); openBtnFocus(); } }, 'Cancel');
    const exportLine = h('p', { class: 'fineprint' }, 'Want a copy first? ',
      h('a', { href: api.exportUrl('json'), download: '' }, 'Download everything (JSON)'), '.');

    if (!me.has_password && !recentlyConfirmed()) {
      delRow.append(h('div', { class: 'confirm', role: 'group', 'aria-label': 'Delete account' },
        h('p', {}, "Deleting can't be undone."), exportLine,
        reauthBox('delete', "To keep your account safe, confirm it's you first."),
        h('div', { class: 'confirm-actions' }, cancel)));
      return;
    }
    const typed = field({ label: `Type ${DELETE_WORD} to confirm`, name: 'confirm-delete', autocomplete: 'off' });
    typed.input.setAttribute('spellcheck', 'false');
    typed.input.setAttribute('autocapitalize', 'off');
    const pw = me.has_password ? field({ label: 'Your password', type: 'password', name: 'delete-password', autocomplete: 'current-password' }) : null;
    const err = formError();
    const go = h('button', { class: 'btn btn-outline btn-sm btn-danger', type: 'submit', disabled: true }, 'Delete my account');
    const ready = () => typed.input.value.trim().toLowerCase() === DELETE_WORD && (!pw || pw.input.value.length > 0);
    typed.input.addEventListener('input', () => { go.disabled = !ready(); });
    pw?.input.addEventListener('input', () => { go.disabled = !ready(); });
    const form = h('form', {
      class: 'confirm account-form', novalidate: true, 'aria-label': 'Delete account',
      onsubmit: async (e) => {
        e.preventDefault();
        if (!ready()) return;
        err.textContent = '';
        await busy(go, 'Deleting…', async () => {
          try {
            await api.deleteAccount(pw ? { password: pw.input.value } : {});
            onDeleted();
          } catch (x) {
            if (x.code === 'wrong_password') { pw?.setError(x.message); pw?.input.select(); } else if (x.code === 'reauth_required') {
              store.set(KEY_REAUTH_AT, null);
              form.replaceWith(h('div', { class: 'confirm' }, reauthBox('delete', `${x.message} Then try again.`), h('div', { class: 'confirm-actions' }, cancel)));
            } else err.textContent = x.message;
          }
        });
        go.disabled = !ready();
      },
    },
    h('p', {}, `This deletes ${me.email}, your brain and its backups. Every agent token stops working. It can't be undone.`),
    exportLine,
    h('input', { type: 'email', name: 'username', autocomplete: 'username', hidden: true, value: me.email }),
    typed.wrap, pw?.wrap, err,
    h('div', { class: 'confirm-actions' }, go, cancel));
    delRow.append(form);
  };
  const openBtnFocus = () => delRow.querySelector('button')?.focus();

  if (resume === 'password' || resume === 'delete') opened = resume;
  paintPassword();
  paintDelete();

  const section = h('section', { class: 'more-section', id: 'account', 'aria-labelledby': 'more-account', tabindex: '-1' },
    h('h2', { class: 'section-title', id: 'more-account' }, 'Account'),
    banner,
    h('ul', { class: 'more-list' },
      h('li', { class: 'more-row' },
        h('div', { class: 'more-row-text' }, h('p', { class: 'more-row-title account-email' }, me.email), methods)),
      pwRow,
      h('li', { class: 'more-row' },
        h('div', { class: 'more-row-text' }, h('p', { class: 'more-row-title' }, 'Sign out'),
          h('p', { class: 'muted' }, 'Signs you out on every device. Your agents stay connected.')),
        signOutBtn),
      h('li', { class: 'more-row' },
        h('div', { class: 'more-row-text' }, h('p', { class: 'more-row-title' }, 'Your data'),
          h('p', { class: 'muted' }, 'Everything your brain holds, with full history.')),
        h('a', { class: 'btn btn-outline btn-sm', href: api.exportUrl('json'), download: '' }, icon('download', 16), 'Export')),
      delRow));
  return { section, focus: resume === 'password' || resume === 'delete' ? () => (resume === 'password' ? pwRow : delRow).querySelector('input:not([hidden])')?.focus() : null };
}

/** After a delete: a calm goodbye, with no app around it. */
export function goodbye() {
  const title = h('h1', { class: 'auth-title', tabindex: '-1' }, 'Your account is deleted');
  const el = h('div', { class: 'auth auth-center' },
    h('a', { class: 'auth-logo auth-logo-lg', href: 'https://carrybrain.com', 'aria-label': 'CarryBrain' },
      h('img', { class: 'logo-tile', src: '/carrybrain-mark.svg', width: '56', height: '61', alt: '' }),
      h('span', { class: 'logo-word' }, 'CarryBrain')),
    h('div', { class: 'auth-card auth-card-center' },
      title,
      h('p', { class: 'auth-lede' }, 'Your brain, its backups and your agent tokens are gone. Thanks for trying CarryBrain.'),
      h('a', { class: 'btn btn-outline btn-block', href: 'https://carrybrain.com' }, 'Go to carrybrain.com')));
  queueMicrotask(() => title.focus());
  return el;
}
