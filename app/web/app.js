// Boot, sign-in and hash routing between Brain, Connect and More.
// Self-host: the admin password screen (showLogin). Hosted: the account screens in auth.js, and Account in More.

import { api, setRestoringHandler, setUnauthorizedHandler, setUnverifiedHandler } from './api.js';
import { h, errorBox, toast } from './ui.js';
import { renderBrain } from './brain.js';
import { renderConnect } from './connect.js';
import { renderDevice } from './device.js';
import { renderMore } from './more.js';
import { renderHistory } from './history.js';
import { renderSkills } from './skills.js';
import { renderRoutines } from './routines.js';
import { renderReviewNew } from './handover.js';
import { hideBanner, refreshBanner } from './restore.js';
import { createNavigator, parseHash, runView } from './nav.js';
import { AUTH_SCREENS, authGate, renderAuth } from './auth.js';
import { goodbye } from './account.js';

const main = document.getElementById('main');
const topbar = document.getElementById('topbar');
export const session = { passwordRequired: false, mode: 'self-host', authenticated: false, user: null };

let cleanup = null; // the current view's teardown (timers, listeners)
// Every render and the sign-in screen is a navigation: only the latest one may draw or keep a cleanup (nav.js).
const navs = createNavigator();

const hosted = () => session.mode === 'hosted';

// #/device (carrybrain login's approve page) asked for while signed out (hosted): sign in first, then come back.
// Only this one hash is ever kept, never anything a link put there (no code: it is always typed by hand).
const RETURN_KEY = 'cb-return-to';
const DEVICE_HASH = /^#\/device$/;
function rememberReturn() {
  try { sessionStorage.setItem(RETURN_KEY, '#/device'); } catch { /* storage off: they come back by hand */ }
}
function takeReturn() {
  try {
    const h = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    return h && DEVICE_HASH.test(h) ? h : null;
  } catch { return null; }
}

/** Hosted: go to a hash, rendering even when it is already the current one. replace: keep it out of history. */
function go(hash, { replace = true } = {}) {
  if (location.hash === hash) { render(); return; }
  if (replace) location.replace(hash); else location.hash = hash;
}

/** Dates in the brief follow the user's time zone: tell the brain this browser's, once, when it differs. Best effort. */
async function syncTimeZone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && (await api.settings()).timezone !== tz) await api.setSettings({ timezone: tz });
  } catch { /* the brief stays in UTC */ }
}

/** Hosted: signed in (sign-in, the verify or reset link). Unconfirmed emails wait on check-email. */
function enterApp(user, { welcome } = {}) {
  session.authenticated = true;
  session.user = user;
  if (!user?.email_verified) { go('#/check-email'); return; }
  refreshBanner();
  syncTimeZone();
  go(takeReturn() ?? '#/brain');
  if (welcome) toast(welcome);
}

/** Hosted: the session is gone (sign-out, or a 401 signed_out from any route). */
function signedOut() {
  session.authenticated = false;
  session.user = null;
  hideBanner();
  go('#/signin');
}

async function render() {
  const token = navs.begin();
  cleanup?.();
  cleanup = null;
  let { screen, rest, params } = parseHash(location.hash);

  if (hosted()) {
    if (screen === 'device' && !(session.authenticated && session.user?.email_verified)) rememberReturn();
    if (session.authenticated && session.user?.email_verified && screen !== 'device') {
      // Back from Google or GitHub (they land on #/): finish what the visitor came for.
      const back = takeReturn();
      if (back) { go(back); return; }
    }
    const target = authGate({ authenticated: session.authenticated, verified: !!session.user?.email_verified }, screen, { emptyHash: !location.hash || location.hash === '#' });
    if (target) {
      history.replaceState(null, '', `${location.pathname}#/${target}`);
      ({ screen, rest, params } = parseHash(location.hash));
    }
    if (AUTH_SCREENS.includes(screen)) {
      topbar.hidden = true;
      hideBanner();
      document.body.dataset.screen = 'auth';
      const done = await runView({
        token, host: main, root: h('div', { class: 'view-root' }), view: renderAuth,
        ctx: { screen, rest, params, session, enterApp, onSignedOut: () => { session.authenticated = false; session.user = null; } },
        onError: (e, root) => root.replaceChildren(h('div', { class: 'page' }, errorBox(e.message, render))),
      });
      if (token.isCurrent()) cleanup = done;
      return;
    }
  }

  // #/account (hosted): More, opened at the Account section. Google and GitHub send you back here.
  const account = screen === 'account'
    ? { params, focusAccount: true, onSignedOut: signedOut, onDeleted }
    : { params: null, focusAccount: false, onSignedOut: signedOut, onDeleted };
  if (screen === 'account') screen = 'more';
  if (screen === 'device') {
    // carrybrain login's approve page: no tab is current.
    for (const a of topbar.querySelectorAll('.tab')) { a.classList.remove('is-active'); a.removeAttribute('aria-current'); }
    topbar.hidden = false;
    document.body.dataset.screen = 'device';
    const done = await runView({
      token, host: main, root: h('div', { class: 'view-root' }), view: renderDevice, ctx: { rest, params, session },
      onError: (e, root) => { if (e.status !== 401) root.replaceChildren(h('div', { class: 'page' }, errorBox(e.message, render))); },
    });
    if (token.isCurrent()) cleanup = done;
    return;
  }
  // Skills and Routines live under the Brain tab (sidebar rows below the topics).
  const tab = ['brain', 'connect', 'history', 'more'].includes(screen) ? screen : 'brain';
  // #/review-new: a new agent's handover, reviewed (spec 7.4).
  const section = ['skills', 'routines', 'review-new'].includes(screen) ? screen : null;
  for (const a of topbar.querySelectorAll('.tab')) {
    const on = a.dataset.tab === tab;
    a.classList.toggle('is-active', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  topbar.hidden = false;
  document.body.dataset.screen = tab;
  const view = section === 'skills' ? renderSkills : section === 'routines' ? renderRoutines : section === 'review-new' ? renderReviewNew
    : { brain: renderBrain, connect: renderConnect, history: renderHistory, more: renderMore }[tab];
  const done = await runView({
    token, host: main, root: h('div', { class: 'view-root' }), view, ctx: { rest, screen, session, account },
    onError: (e, root) => {
      if (e.status === 401 || e.code === 'email_unverified') return;
      root.replaceChildren(h('div', { class: 'page' }, errorBox(e.message, render)));
    },
  });
  if (token.isCurrent()) cleanup = done;
}

/** Orange dot on the Brain tab when something needs a look. */
export function setNeedsALook(n) {
  const dot = topbar.querySelector('.tab-dot');
  dot.hidden = !n;
  const tab = topbar.querySelector('[data-tab="brain"]');
  tab.setAttribute('aria-label', n ? `Brain, ${n} ${n === 1 ? 'thing needs' : 'things need'} a look` : 'Brain');
}

function showLogin(message) {
  navs.begin(); // a render still loading must not draw over the sign-in screen
  cleanup?.();
  cleanup = null;
  topbar.hidden = true;
  hideBanner();
  document.body.dataset.screen = 'login';
  const error = h('p', { class: 'field-error', role: 'alert', id: 'login-error' }, message ?? '');
  const input = h('input', {
    id: 'password', name: 'password', type: 'password', autocomplete: 'current-password', required: true,
    'aria-describedby': 'login-error',
  });
  const button = h('button', { class: 'btn btn-main btn-block', type: 'submit' }, 'Open my brain');
  const form = h('form', {
    class: 'login-card',
    onsubmit: async (e) => {
      e.preventDefault();
      button.disabled = true;
      error.textContent = '';
      try {
        await api.login(input.value);
        if (!location.hash) location.hash = '#/brain';
        refreshBanner();
        await render();
      } catch (err) {
        error.textContent = err.status === 401 ? 'That password is not right. Try again.' : err.message;
        input.select();
      } finally { button.disabled = false; }
    },
  },
  h('img', { class: 'logo-tile logo-tile-lg', src: '/carrybrain-mark.svg', width: '56', height: '61', alt: '' }),
  h('h1', { class: 'login-title' }, 'CarryBrain'),
  h('p', { class: 'muted' }, 'One brain, shared by every agent you connect.'),
  h('label', { class: 'label', for: 'password' }, 'Password'),
  input,
  error,
  button,
  h('p', { class: 'fineprint' }, 'The password is the ADMIN_PASSWORD this server was started with.'));
  main.replaceChildren(h('div', { class: 'login' }, form));
  input.focus();
}

/** Hosted: the account is deleted. The session is gone too, so show the goodbye with nothing around it. */
function onDeleted() {
  navs.begin();
  cleanup?.();
  cleanup = null;
  session.authenticated = false;
  session.user = null;
  topbar.hidden = true;
  hideBanner();
  document.body.dataset.screen = 'auth';
  history.replaceState(null, '', location.pathname);
  main.replaceChildren(goodbye());
}

setUnauthorizedHandler(() => (hosted() ? signedOut() : showLogin()));
setUnverifiedHandler(() => {
  if (!hosted()) return;
  if (session.user) session.user.email_verified = false;
  go('#/check-email');
});

// Any request that meets "the brain is finishing a restore" (503) waits and retries; this says so meanwhile.
const restoreWait = document.getElementById('restore-wait');
setRestoringHandler((on) => {
  restoreWait.replaceChildren(...(on ? [h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'CarryBrain is finishing a restore…'] : []));
});
window.addEventListener('hashchange', () => { render(); main.focus({ preventScroll: true }); });

async function boot() {
  let s;
  try {
    s = await api.session();
  } catch (e) {
    main.replaceChildren(h('div', { class: 'page' }, errorBox(e.message, boot)));
    return;
  }
  session.passwordRequired = s.password_required;
  session.mode = s.mode;
  session.authenticated = !!s.authenticated;
  session.user = s.user ?? null;
  if (hosted()) {
    if (session.authenticated && session.user?.email_verified) { refreshBanner(); syncTimeZone(); }
    await render();
    return;
  }
  if (!s.authenticated) return showLogin();
  refreshBanner();
  syncTimeZone();
  await render();
}

export const rerender = () => render();

boot();
