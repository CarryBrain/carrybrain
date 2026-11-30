// Hosted accounts (CARRYBRAIN_MODE=hosted): sign-up, sign-in, check-email, verify, forgot and reset.
// Self-host never loads these screens (app.js keeps its admin password screen).
//   Sign-up and sign-in: a split layout: the pitch on the left and the card
//   on the right; on a phone the form comes first and the pitch shrinks to the headline.
//   Check-email, verify, forgot and reset: one centered card.
// The contract is in app/README.md "Hosted accounts" (src/hosted/accounts.ts). The pure helpers at the top have no
// DOM, so test/web.test.ts runs them in Node.

import { api } from './api.js';
import { h, icon } from './ui.js';

// ---------------------------------------------------------------- pure helpers

/** Hash screens shown without the app around them. */
export const AUTH_SCREENS = ['signup', 'signin', 'forgot', 'reset', 'verify', 'check-email'];

const OAUTH_ERRORS = {
  oauth_state: 'That sign-in took too long or started in another tab. Try again.',
  oauth_denied: 'Sign-in was cancelled. Try again, or use your email.',
  oauth_failed: "We couldn't finish that sign-in. Try again, or use your email.",
  provider_email_unverified: 'Your Google or GitHub account has no verified email. Verify it there, or use your email here.',
  account_unverified: 'An account with this email is waiting for its confirmation link. Open that link, or use Forgot password to set a new one.',
  beta_full: "The beta is full right now. We'll open more seats soon.",
  account_disabled: 'This account is turned off. Write to hello@carrybrain.com.',
  provider_off: "That sign-in option isn't on for this server. Use your email instead.",
  signed_out: 'Sign in first.',
  reauth_mismatch: "That wasn't the Google or GitHub account linked to this CarryBrain account. Try again with the linked one.",
};

/** A plain sentence for an error code from the Google/GitHub redirect (#/signin?error=CODE, #/account?error=CODE). */
export function oauthErrorText(code) {
  if (!code) return '';
  return OAUTH_ERRORS[code] ?? "Sign-in didn't work. Try again.";
}

/**
 * Where a hosted visitor may be. Returns the screen to send them to instead, or null to stay.
 *   verify and reset links always open (they work signed in or out).
 *   Signed out: the auth screens; anything else goes to sign-in (or sign-up on a bare first visit).
 *   Signed in, email not confirmed: the auth screens; the app goes to check-email.
 *   Signed in and confirmed: sign-in, sign-up, forgot and check-email go to the brain.
 */
export function authGate({ authenticated, verified }, screen, { emptyHash = false } = {}) {
  if (screen === 'verify' || screen === 'reset') return null;
  const auth = AUTH_SCREENS.includes(screen);
  if (!authenticated) return auth ? null : emptyHash ? 'signup' : 'signin';
  if (!verified) return auth ? null : 'check-email';
  return auth ? 'brain' : null;
}

/** Which ways in are on: { google, github, password, oauth, open }. open: anyone can sign up right now. */
export function providerState(cfg) {
  const p = cfg?.providers ?? {};
  const google = !!p.google;
  const github = !!p.github;
  const password = !!p.password;
  return { google, github, password, oauth: google || github, open: google || github || password };
}

/** Length in characters (code points), as the server counts it. */
export const charCount = (s) => [...String(s ?? '')].length;

/** "Resend in 42s" while the cooldown lasts, else "Resend the link". */
export function resendLabel(secondsLeft) {
  return secondsLeft > 0 ? `Resend in ${secondsLeft}s` : 'Resend the link';
}

/** "Google", "Google and GitHub", "GitHub and a password"... for the account section. */
export function methodsText(providers = [], hasPassword = false) {
  const names = { google: 'Google', github: 'GitHub' };
  const parts = providers.filter((p) => names[p]).map((p) => names[p]);
  if (hasPassword) parts.push('a password');
  if (!parts.length) return '';
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return `You sign in with ${list}.`;
}

// ---------------------------------------------------------------- state kept across screens

const KEY_EMAIL = 'cb-check-email';
const KEY_COOLDOWN = 'cb-resend-until';
const RESEND_COOLDOWN_S = 60; // the server sends at most one link a minute per account

const store = {
  get(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { if (v === null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); } catch { /* private mode */ } },
};

let config = null;
/** GET /api/auth/config, once per page load. */
export async function authConfig() {
  if (!config) config = await api.authConfig();
  return config;
}

/** The password minimum the server asks for (/api/auth/config), or 10. Shared with account.js. */
export const passwordMin = (cfg) => (Number.isInteger(cfg?.password?.min) && cfg.password.min > 0 ? cfg.password.min : 10);

// ---------------------------------------------------------------- Turnstile (sign-up, only when the server has it on)

const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let turnstileLoad = null;

/** Loads Cloudflare's Turnstile script once (the CSP allows challenges.cloudflare.com only while Turnstile is on). */
function loadTurnstile() {
  if (!turnstileLoad) {
    turnstileLoad = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = TURNSTILE_SRC;
      s.async = true;
      s.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error('no turnstile')));
      s.onerror = () => { turnstileLoad = null; reject(new Error('turnstile did not load')); };
      document.head.append(s);
    });
  }
  return turnstileLoad;
}

/**
 * The "are you human" check: { el, token(), reset() }. token() is '' until the check passes (or after it expires).
 * onState(text): a line for the form when the check can't load.
 */
function turnstileBox(siteKey, onState) {
  const el = h('div', { class: 'turnstile' });
  let token = '';
  let widget = null;
  let ts = null;
  loadTurnstile().then((t) => {
    ts = t;
    widget = t.render(el, {
      sitekey: siteKey, theme: 'dark', size: 'flexible',
      callback: (v) => { token = v; onState(''); },
      'expired-callback': () => { token = ''; },
      'error-callback': () => { token = ''; },
    });
  }).catch(() => onState("The check didn't load. Turn off blockers for this page, or reload."));
  return {
    el,
    token: () => token,
    reset: () => { token = ''; try { if (ts && widget !== null) ts.reset(widget); } catch { /* gone */ } },
  };
}

// ---------------------------------------------------------------- brand marks (official assets, inline)

// Google "G": Google's own logo_googleg_48dp (gstatic.com/firebasejs/ui/2.0.0/images/auth/google.svg,
// "Copyright (c) 2016 Google Inc."), paths copied as they are.
const GOOGLE_G = '<svg width="18" height="18" viewBox="0 0 118 120" aria-hidden="true" focusable="false">' +
  '<path fill="#4285F4" d="M117.6,61.3636364 C117.6,57.1090909 117.218182,53.0181818 116.509091,49.0909091 L60,49.0909091 L60,72.3 L92.2909091,72.3 C90.9,79.8 86.6727273,86.1545455 80.3181818,90.4090909 L80.3181818,105.463636 L99.7090909,105.463636 C111.054545,95.0181818 117.6,79.6363636 117.6,61.3636364 L117.6,61.3636364 Z"/>' +
  '<path fill="#34A853" d="M60,120 C76.2,120 89.7818182,114.627273 99.7090909,105.463636 L80.3181818,90.4090909 C74.9454545,94.0090909 68.0727273,96.1363636 60,96.1363636 C44.3727273,96.1363636 31.1454545,85.5818182 26.4272727,71.4 L6.38181818,71.4 L6.38181818,86.9454545 C16.2545455,106.554545 36.5454545,120 60,120 L60,120 Z"/>' +
  '<path fill="#FBBC05" d="M26.4272727,71.4 C25.2272727,67.8 24.5454545,63.9545455 24.5454545,60 C24.5454545,56.0454545 25.2272727,52.2 26.4272727,48.6 L26.4272727,33.0545455 L6.38181818,33.0545455 C2.31818182,41.1545455 0,50.3181818 0,60 C0,69.6818182 2.31818182,78.8454545 6.38181818,86.9454545 L26.4272727,71.4 L26.4272727,71.4 Z"/>' +
  '<path fill="#EA4335" d="M60,23.8636364 C68.8090909,23.8636364 76.7181818,26.8909091 82.9363636,32.8363636 L100.145455,15.6272727 C89.7545455,5.94545455 76.1727273,0 60,0 C36.5454545,0 16.2545455,13.4454545 6.38181818,33.0545455 L26.4272727,48.6 C31.1454545,34.4181818 44.3727273,23.8636364 60,23.8636364 L60,23.8636364 Z"/>' +
  '</svg>';

// GitHub mark: Primer Octicons mark-github-24 (github.com/primer/octicons), in the text colour.
const GITHUB_MARK = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">' +
  '<path d="M10.226 17.284c-2.965-.36-5.054-2.493-5.054-5.256 0-1.123.404-2.336 1.078-3.144-.292-.741-.247-2.314.09-2.965.898-.112 2.111.36 2.83 1.01.853-.269 1.752-.404 2.853-.404 1.1 0 1.999.135 2.807.382.696-.629 1.932-1.1 2.83-.988.315.606.36 2.179.067 2.942.72.854 1.101 2 1.101 3.167 0 2.763-2.089 4.852-5.098 5.234.763.494 1.28 1.572 1.28 2.807v2.336c0 .674.561 1.056 1.235.786 4.066-1.55 7.255-5.615 7.255-10.646C23.5 6.188 18.334 1 11.978 1 5.62 1 .5 6.188.5 12.545c0 4.986 3.167 9.12 7.435 10.669.606.225 1.19-.18 1.19-.786V20.63a2.9 2.9 0 0 1-1.078.224c-1.483 0-2.359-.808-2.987-2.313-.247-.607-.517-.966-1.034-1.033-.27-.023-.359-.135-.359-.27 0-.27.45-.471.898-.471.652 0 1.213.404 1.797 1.235.45.651.921.943 1.483.943.561 0 .92-.202 1.437-.719.382-.381.674-.718.944-.943"/>' +
  '</svg>';

function brandMark(svg) {
  const span = h('span', { class: 'oauth-mark' });
  span.innerHTML = svg; // a constant from this file, never user data
  return span;
}

const PROVIDER = {
  google: { name: 'Google', svg: GOOGLE_G },
  github: { name: 'GitHub', svg: GITHUB_MARK },
};

/** A full-page link to /auth/<provider> (the server redirects to Google or GitHub). intent: 'reauth' for the account page. */
export function oauthButton(provider, { intent, label } = {}) {
  const p = PROVIDER[provider];
  const href = `/auth/${provider}${intent ? `?intent=${intent}` : ''}`;
  // On a phone the two buttons sit side by side as just "Google" and "GitHub" (the prefix hides, see styles.css).
  const text = label ?? [h('span', { class: 'oauth-prefix' }, 'Continue with '), p.name];
  return h('a', { class: 'btn btn-oauth', href, 'aria-label': label ? null : `Continue with ${p.name}` }, brandMark(p.svg), h('span', {}, text));
}

// ---------------------------------------------------------------- form pieces (shared with account.js)

let uid = 0;

/** A labelled input with its own error line. Returns { wrap, input, error, setError }. */
export function field({ label, type = 'text', name, autocomplete, placeholder, hint, extraLabel, required = true }) {
  const id = `f-${name}-${++uid}`;
  const errId = `${id}-error`;
  const hintId = hint ? `${id}-hint` : null;
  const input = h('input', {
    id, name, type, autocomplete, placeholder, required, spellcheck: type === 'email' ? 'false' : null,
    autocapitalize: type === 'email' ? 'off' : null, class: 'text-input',
    'aria-describedby': [hintId, errId].filter(Boolean).join(' '),
  });
  const error = h('p', { class: 'field-error', id: errId, 'aria-live': 'polite' });
  const setError = (msg) => {
    error.textContent = msg ?? '';
    if (msg) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
  };
  input.addEventListener('input', () => { if (error.textContent) setError(''); });

  let control = input;
  if (type === 'password') {
    const toggle = h('button', {
      type: 'button', class: 'pw-toggle', 'aria-controls': id, 'aria-pressed': 'false', 'aria-label': `Show ${label.toLowerCase()}`,
      onclick: () => {
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        toggle.textContent = show ? 'Hide' : 'Show';
        toggle.setAttribute('aria-pressed', String(show));
        toggle.setAttribute('aria-label', `${show ? 'Hide' : 'Show'} ${label.toLowerCase()}`);
      },
    }, 'Show');
    control = h('div', { class: 'pw-wrap' }, input, toggle);
  }
  const labelRow = extraLabel
    ? h('div', { class: 'label-row' }, h('label', { class: 'label', for: id }, label), extraLabel)
    : h('label', { class: 'label', for: id }, label);
  const wrap = h('div', { class: 'auth-field' }, labelRow, control, hint ? h('p', { class: 'field-hint', id: hintId }, hint) : null, error);
  return { wrap, input, error, setError };
}

/** The form-wide error line (role=alert, so it is read out when it appears). */
export const formError = () => h('p', { class: 'form-error', role: 'alert' });

/** Disables the submit button while `work` runs, with a short busy label. */
export async function busy(button, text, work) {
  const label = button.textContent;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.textContent = text;
  try { return await work(); } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.textContent = label;
  }
}

/** The Retry-After seconds of a 429, else 0. */
const waitOf = (e) => (e?.status === 429 ? Math.max(1, Math.ceil(Number(e.retryAfter) || 0)) : 0);

const passwordCodes = new Set(['password_too_short', 'password_too_long', 'password_common', 'password_is_email']);

// ---------------------------------------------------------------- layouts

const logoRow = (size = 'md') => h('a', { class: `auth-logo auth-logo-${size}`, href: 'https://carrybrain.com', 'aria-label': 'CarryBrain' },
  h('img', { class: 'logo-tile', src: '/carrybrain-mark.svg', width: '56', height: '61', alt: '' }),
  h('span', { class: 'logo-word' }, 'CarryBrain'));

const POINTS = ['Your agents remember what you told the others', 'Suspicious saves wait for your OK', 'Export or self-host any time'];

/** Layout B: pitch left, card right. On a phone: logo, card, then the headline. */
function splitLayout(card) {
  return h('div', { class: 'auth auth-split' },
    h('div', { class: 'auth-brand' }, logoRow('lg')),
    h('section', { class: 'auth-pitch', 'aria-label': 'About CarryBrain' },
      h('p', { class: 'auth-headline' }, 'One brain. Every agent you connect shares it.'),
      h('ul', { class: 'auth-points' }, POINTS.map((t) => h('li', {}, icon('check', 20), t)))),
    h('div', { class: 'auth-main' }, card));
}

/** Layout C: the logo, then one centered card. */
function centerLayout(card) {
  return h('div', { class: 'auth auth-center' }, logoRow('lg'), card);
}

const card = (...children) => h('div', { class: 'auth-card' }, ...children);

function terms() {
  return h('p', { class: 'auth-terms' }, 'By continuing you agree to the ',
    h('a', { href: 'https://carrybrain.com/terms.html' }, 'Terms'), ' and ',
    h('a', { href: 'https://carrybrain.com/privacy.html' }, 'Privacy'), '.');
}

function oauthRow(ps) {
  if (!ps.oauth) return null;
  const buttons = [ps.google && oauthButton('google'), ps.github && oauthButton('github')].filter(Boolean);
  return h('div', { class: `oauth-row${buttons.length === 1 ? ' is-single' : ''}` }, buttons);
}

const orLine = () => h('div', { class: 'or-line', role: 'presentation' }, h('span', {}, 'or'));

/** A notice line at the top of a card (an OAuth error from the redirect). */
const notice = (text) => (text ? h('p', { class: 'auth-notice', role: 'alert' }, text) : null);

function focusFirst(root) {
  queueMicrotask(() => root.querySelector('input:not([type=hidden]), .auth-card h1')?.focus({ preventScroll: true }));
}

// ---------------------------------------------------------------- screens

/**
 * Renders one hosted auth screen into main. ctx: { screen, rest, params, session, enterApp(user), onSignedOut() }.
 * enterApp(user): the user is signed in (app.js takes them to the brain, or to check-email if unconfirmed).
 */
export async function renderAuth(main, ctx) {
  const cfg = await authConfig();
  const screens = {
    signup: signUp, signin: signIn, forgot, reset, verify, 'check-email': checkEmail,
  };
  return (screens[ctx.screen] ?? signIn)(main, { ...ctx, cfg, ps: providerState(cfg) });
}

function signUp(main, { cfg, ps }) {
  const minLen = passwordMin(cfg);
  if (cfg.beta_full || !ps.open) {
    const full = cfg.beta_full;
    const c = card(
      h('h1', { class: 'auth-title', tabindex: '-1' }, full ? 'The beta is full' : "Sign-up isn't open yet"),
      h('p', { class: 'auth-lede' }, full ? "We're opening more seats soon. Thanks for your patience." : 'Check back soon.'),
      h('p', { class: 'auth-switch' }, 'Already have an account? ', h('a', { href: '#/signin' }, 'Sign in')));
    main.replaceChildren(splitLayout(c));
    focusFirst(c);
    return null;
  }

  const email = field({ label: 'Email', type: 'email', name: 'email', autocomplete: 'email', placeholder: 'you@example.com' });
  const password = field({ label: 'Password', type: 'password', name: 'password', autocomplete: 'new-password', hint: `At least ${minLen} characters` });
  const err = formError();
  const submit = h('button', { class: 'btn btn-main btn-block', type: 'submit' }, 'Create account');
  const fullBox = h('div', { hidden: true });
  const human = ps.password && cfg.turnstile?.site_key ? turnstileBox(cfg.turnstile.site_key, (t) => { err.textContent = t; }) : null;

  const form = h('form', {
    class: 'auth-form', novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      const em = email.input.value.trim();
      if (!em || !email.input.checkValidity()) { email.setError(em ? "That doesn't look like an email address." : 'Enter your email.'); email.input.focus(); return; }
      if (charCount(password.input.value) < minLen) { password.setError(`Use at least ${minLen} characters.`); password.input.focus(); return; }
      if (human && !human.token()) { err.textContent = 'Finish the check above the button first.'; return; }
      await busy(submit, 'Creating…', async () => {
        try {
          const r = await api.signUp(em, password.input.value, human?.token());
          store.set(KEY_EMAIL, r.email ?? em);
          store.set(KEY_COOLDOWN, String(Date.now() + RESEND_COOLDOWN_S * 1000));
          location.hash = '#/check-email';
        } catch (x) {
          if (x.code === 'invalid_email') { email.setError(x.message); email.input.focus(); } else if (passwordCodes.has(x.code)) { password.setError(x.message); password.input.focus(); } else if (x.code === 'beta_full') {
            fullBox.replaceChildren(notice(x.message));
            fullBox.hidden = false;
          } else {
            err.textContent = x.message;
            if (x.code === 'challenge_failed') human?.reset(); // a token works once: get a new one
          }
        }
      });
    },
  },
  ps.password ? [email.wrap, password.wrap, human?.el, submit, err] : null);

  const c = card(
    h('div', { class: 'auth-card-head' }, h('h1', { class: 'auth-title', tabindex: '-1' }, 'Create your brain'), h('span', { class: 'pill' }, 'Free beta')),
    fullBox,
    oauthRow(ps),
    ps.oauth && ps.password ? orLine() : null,
    ps.password ? form : h('p', { class: 'muted auth-lede' }, 'Sign-up with email is off on this server. Use Google or GitHub.'),
    h('p', { class: 'auth-switch' }, 'Already have one? ', h('a', { href: '#/signin' }, 'Sign in')),
    terms());
  main.replaceChildren(splitLayout(c));
  focusFirst(c);
  return null;
}

function signIn(main, { ps, params, enterApp }) {
  // Forgot needs email; a server without a mailer (providers.password false) can't send the link.
  const forgotLink = ps.password ? h('a', { class: 'label-link', href: '#/forgot' }, 'Forgot password?') : null;
  const email = field({ label: 'Email', type: 'email', name: 'email', autocomplete: 'email', placeholder: 'you@example.com' });
  const password = field({ label: 'Password', type: 'password', name: 'password', autocomplete: 'current-password', extraLabel: forgotLink });
  const err = formError();
  const submit = h('button', { class: 'btn btn-main btn-block', type: 'submit' }, 'Sign in');

  const form = h('form', {
    class: 'auth-form', novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      const em = email.input.value.trim();
      if (!em || !email.input.checkValidity()) { email.setError(em ? "That doesn't look like an email address." : 'Enter your email.'); email.input.focus(); return; }
      if (!password.input.value) { password.setError('Enter your password.'); password.input.focus(); return; }
      await busy(submit, 'Signing in…', async () => {
        try {
          const r = await api.signIn(em, password.input.value);
          if (!r.user?.email_verified) store.set(KEY_EMAIL, r.user?.email ?? em);
          enterApp(r.user);
        } catch (x) {
          if (x.code === 'invalid_email') { email.setError(x.message); email.input.focus(); return; }
          err.textContent = x.code === 'wrong_credentials' ? 'Wrong email or password. Try again.' : x.message;
          password.input.select();
        }
      });
    },
  }, email.wrap, password.wrap, submit, err);

  const c = card(
    h('h1', { class: 'auth-title', tabindex: '-1' }, 'Welcome back'),
    notice(oauthErrorText(params.get('error'))),
    oauthRow(ps),
    ps.oauth ? orLine() : null,
    form,
    ps.open ? h('p', { class: 'auth-switch' }, 'New here? ', h('a', { href: '#/signup' }, 'Create your brain')) : null,
    terms());
  main.replaceChildren(splitLayout(c));
  if (params.get('error')) dropToken('signin'); // shown once: a reload doesn't repeat it
  focusFirst(c);
  return null;
}

function forgot(main, { cfg }) {
  const email = field({ label: 'Email', type: 'email', name: 'email', autocomplete: 'email', placeholder: 'you@example.com' });
  email.input.value = store.get(KEY_EMAIL) ?? '';
  const err = formError();
  const submit = h('button', { class: 'btn btn-main btn-block', type: 'submit' }, 'Send the link');
  const c = card();
  const form = h('form', {
    class: 'auth-form', novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      const em = email.input.value.trim();
      if (!em || !email.input.checkValidity()) { email.setError(em ? "That doesn't look like an email address." : 'Enter your email.'); email.input.focus(); return; }
      await busy(submit, 'Sending…', async () => {
        try {
          await api.forgot(em);
          const title = h('h1', { class: 'auth-title', tabindex: '-1' }, 'Check your email');
          c.replaceChildren(
            title,
            h('p', { class: 'auth-lede' }, 'If there is an account for ', h('strong', {}, em), ', we sent it a link to pick a new password.'),
            h('p', { class: 'auth-note' }, `The link works for ${cfg.link_minutes ?? 30} minutes.`),
            h('a', { class: 'btn btn-outline btn-block', href: '#/signin' }, 'Back to sign in'));
          title.focus();
        } catch (x) {
          if (x.code === 'invalid_email') { email.setError(x.message); email.input.focus(); } else err.textContent = x.message;
        }
      });
    },
  }, email.wrap, submit, err);
  c.append(
    h('h1', { class: 'auth-title', tabindex: '-1' }, 'Reset your password'),
    h('p', { class: 'auth-lede' }, "We'll email you a link to pick a new one."),
    form,
    h('p', { class: 'auth-switch' }, h('a', { href: '#/signin' }, 'Back to sign in')));
  main.replaceChildren(centerLayout(c));
  focusFirst(c);
  return null;
}

/** Takes the one-use token out of the address bar and history, once it's read. */
function dropToken(hashPath) {
  try { history.replaceState(null, '', `${location.pathname}#/${hashPath}`); } catch { /* ignore */ }
}

function linkError(c, x, { forgot: isReset = false } = {}) {
  const title = h('h1', { class: 'auth-title', tabindex: '-1' }, "This link didn't work");
  c.replaceChildren(
    title,
    h('p', { class: 'auth-lede', role: 'alert' }, x.message),
    isReset
      ? h('a', { class: 'btn btn-main btn-block', href: '#/forgot' }, 'Get a new link')
      : h('a', { class: 'btn btn-main btn-block', href: '#/check-email' }, 'Get a new link'),
    h('p', { class: 'auth-switch' }, h('a', { href: '#/signin' }, 'Sign in')));
  title.focus();
}

function verify(main, { rest, session, enterApp }) {
  const token = rest[0] ?? '';
  const c = card(h('p', { class: 'loading', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Confirming your email…'));
  main.replaceChildren(centerLayout(c));
  dropToken('verify');
  const done = (r) => {
    store.set(KEY_EMAIL, null);
    store.set(KEY_COOLDOWN, null);
    enterApp(r.user, { welcome: 'Your email is confirmed. Your brain is ready.' });
  };
  const failed = (x) => {
    // Opened twice while already confirmed and signed in: just go in.
    if (x.code === 'link_used' && session.authenticated && session.user?.email_verified) { enterApp(session.user); return; }
    if (x.code === 'password_required') { askPassword(); return; }
    linkError(c, x);
  };
  // The link was opened in another browser than the one that signed up: the password chosen at sign-up proves it.
  const askPassword = () => {
    const password = field({ label: 'Password', type: 'password', name: 'password', autocomplete: 'current-password' });
    const err = formError();
    const submit = h('button', { class: 'btn btn-main btn-block', type: 'submit' }, 'Confirm my email');
    const title = h('h1', { class: 'auth-title', tabindex: '-1' }, 'One more step');
    c.replaceChildren(
      title,
      h('p', { class: 'auth-lede' }, 'You opened the link on another device. Enter the password you chose when you signed up.'),
      h('form', {
        class: 'auth-form', novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          if (!password.input.value) { password.setError('Enter your password.'); password.input.focus(); return; }
          await busy(submit, 'Confirming…', async () => {
            try { done(await api.verifyEmail(token, password.input.value)); } catch (x) {
              if (x.code === 'password_required') { password.setError("That isn't the password you chose. Try again."); password.input.select(); } else failed(x);
            }
          });
        },
      },
      h('input', { type: 'email', name: 'username', autocomplete: 'username', hidden: true, value: store.get(KEY_EMAIL) ?? '' }),
      password.wrap, submit, err));
    password.input.focus();
  };
  (async () => {
    try { done(await api.verifyEmail(token)); } catch (x) { failed(x); }
  })();
  return null;
}

function reset(main, { rest, cfg, enterApp }) {
  const token = rest[0] ?? '';
  dropToken('reset');
  const minLen = passwordMin(cfg);
  const password = field({ label: 'New password', type: 'password', name: 'new-password', autocomplete: 'new-password', hint: `At least ${minLen} characters` });
  const err = formError();
  const submit = h('button', { class: 'btn btn-main btn-block', type: 'submit' }, 'Save and sign in');
  const c = card();
  const form = h('form', {
    class: 'auth-form', novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      if (charCount(password.input.value) < minLen) { password.setError(`Use at least ${minLen} characters.`); password.input.focus(); return; }
      await busy(submit, 'Saving…', async () => {
        try {
          const r = await api.resetPassword(token, password.input.value);
          enterApp(r.user, { welcome: 'Your new password is saved. Other devices are signed out.' });
        } catch (x) {
          if (passwordCodes.has(x.code)) { password.setError(x.message); password.input.focus(); } else if (String(x.code).startsWith('link_')) linkError(c, x, { forgot: true });
          else err.textContent = x.message;
        }
      });
    },
  },
  // A hidden username field helps password managers save the new password against the right account.
  h('input', { type: 'text', name: 'username', autocomplete: 'username', hidden: true, value: store.get(KEY_EMAIL) ?? '' }),
  password.wrap, submit, err);
  c.append(
    h('h1', { class: 'auth-title', tabindex: '-1' }, 'Pick a new password'),
    h('p', { class: 'auth-lede' }, 'Saving it signs you out on every other device.'),
    form);
  main.replaceChildren(centerLayout(c));
  focusFirst(c);
  return null;
}

function checkEmail(main, { cfg, session, onSignedOut }) {
  const known = (session.authenticated && session.user?.email) || store.get(KEY_EMAIL);
  const minutes = cfg.link_minutes ?? 30;
  const c = card();

  if (!known) {
    // Opened without an email we know (a new tab, or "Get a new link" from a dead link): ask for it.
    const email = field({ label: 'Email', type: 'email', name: 'email', autocomplete: 'email', placeholder: 'you@example.com' });
    const err = formError();
    const submit = h('button', { class: 'btn btn-main btn-block', type: 'submit' }, 'Send the link');
    c.append(
      h('h1', { class: 'auth-title', tabindex: '-1' }, 'Get a new link'),
      h('p', { class: 'auth-lede' }, 'Enter the email you signed up with. We send a new link if it still needs confirming.'),
      h('form', {
        class: 'auth-form', novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          const em = email.input.value.trim();
          if (!em || !email.input.checkValidity()) { email.setError(em ? "That doesn't look like an email address." : 'Enter your email.'); email.input.focus(); return; }
          await busy(submit, 'Sending…', async () => {
            try {
              await api.resendVerify(em);
              store.set(KEY_EMAIL, em);
              store.set(KEY_COOLDOWN, String(Date.now() + RESEND_COOLDOWN_S * 1000));
              checkEmail(main, { cfg, session, onSignedOut });
            } catch (x) { if (x.code === 'invalid_email') email.setError(x.message); else err.textContent = x.message; }
          });
        },
      }, email.wrap, submit, err),
      h('p', { class: 'auth-switch' }, h('a', { href: '#/signin' }, 'Back to sign in')));
    main.replaceChildren(centerLayout(c));
    focusFirst(c);
    return null;
  }

  const status = h('p', { class: 'auth-status', role: 'status', 'aria-live': 'polite' });
  const resend = h('button', { class: 'btn btn-outline btn-block', type: 'button' }, 'Resend the link');
  let timer = null;
  const tick = () => {
    const left = Math.ceil((Number(store.get(KEY_COOLDOWN) ?? 0) - Date.now()) / 1000);
    resend.textContent = resendLabel(left);
    resend.disabled = left > 0;
    if (left <= 0) { clearInterval(timer); timer = null; }
  };
  const startCooldown = (s) => {
    store.set(KEY_COOLDOWN, String(Date.now() + s * 1000));
    clearInterval(timer);
    timer = setInterval(tick, 1000);
    tick();
  };
  resend.addEventListener('click', async () => {
    status.textContent = '';
    resend.disabled = true;
    try {
      await api.resendVerify(known);
      status.textContent = 'Sent. Check your inbox and spam folder.';
      startCooldown(RESEND_COOLDOWN_S);
    } catch (x) {
      status.textContent = x.message;
      if (x.status === 429) startCooldown(waitOf(x)); else tick();
    }
  });
  const different = h('button', {
    type: 'button', class: 'link-btn auth-different',
    onclick: async () => {
      store.set(KEY_EMAIL, null);
      store.set(KEY_COOLDOWN, null);
      if (session.authenticated) { try { await api.logout(); } catch { /* signed out anyway below */ } onSignedOut?.(); }
      location.hash = '#/signup';
    },
  }, 'Use a different email');

  c.classList.add('auth-card-center');
  c.append(
    h('h1', { class: 'auth-title', tabindex: '-1' }, 'Check your email'),
    h('p', { class: 'auth-lede' }, 'We sent a link to ', h('strong', {}, known), '. Open it to finish creating your brain.'),
    h('p', { class: 'auth-note' }, `The link works for ${minutes} minutes.`),
    resend,
    status,
    different);
  main.replaceChildren(centerLayout(c));
  if (Number(store.get(KEY_COOLDOWN) ?? 0) > Date.now()) startCooldown(Math.ceil((Number(store.get(KEY_COOLDOWN)) - Date.now()) / 1000));
  focusFirst(c);
  return () => clearInterval(timer);
}
