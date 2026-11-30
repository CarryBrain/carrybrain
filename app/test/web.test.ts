// Pure helpers from the web UI (app/web/), run in Node. DOM behaviour (focus, copy buttons, sign-out) is checked
// in a real browser (see the QA notes); these cover the text the UI shows.
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JS module from the web UI
import { activityLine, agentStatus } from '../web/connect.js';
// @ts-expect-error plain JS module from the web UI
import { bannerInfo, countsText, pointName, pointShort, restoreError, setAsideNote, waitForBrain } from '../web/restore.js';
// @ts-expect-error plain JS module from the web UI
import { globalFailure, retryDelay } from '../web/api.js';
// @ts-expect-error plain JS module from the web UI
import { createNavigator, parseHash, runView } from '../web/nav.js';
// @ts-expect-error plain JS module from the web UI
import { authGate, charCount, methodsText, oauthErrorText, passwordMin, providerState, resendLabel } from '../web/auth.js';
import { readFileSync } from 'node:fs';

describe('agent card text', () => {
  it('before the first connection the card says "Not connected yet", never "Added 0 things"', () => {
    const fresh = { revoked_at: null, last_seen_at: null, last_read_at: null, learned_count: 0, reads_today: 0, learned_today: 0, activity: { kind: 'quiet' } };
    expect(activityLine(fresh).text).toBe('Not connected yet');
    expect(agentStatus(fresh).text).toBe('Not connected yet');
    const seen = { ...fresh, last_seen_at: new Date().toISOString() };
    expect(activityLine(seen).text).toBe("Hasn't read the brain yet");
  });
});

describe('restore a day text', () => {
  const now = new Date(2026, 10, 29, 15, 30); // 29 Nov 2026, local
  const at = (d: number, h = 3, m = 0) => new Date(2026, 10, d, h, m).toISOString();
  const day = (d: number) => ({ id: `day:2026-11-${String(d).padStart(2, '0')}`, kind: 'day', at: at(d), label: `${d} Nov 2026` });

  it('names rows "Today, now", "Yesterday, 28 Nov", "27 Nov" and before-restore points clearly', () => {
    expect(pointName({ id: 'now', kind: 'now', at: now.toISOString(), label: 'Now' }, now)).toBe('Today, now');
    expect(pointName(day(29), now)).toBe('Today, 03:00');
    expect(pointName(day(28), now)).toBe('Yesterday, 28 Nov');
    expect(pointName(day(27), now)).toBe('27 Nov');
    expect(pointName({ id: 'pre:4', kind: 'before_restore', at: at(28, 14, 2), label: 'x' }, now)).toBe('Before the restore on 28 Nov, 14:02');
    expect(pointShort(day(27), now)).toBe('27 Nov');
    expect(pointShort(day(29), now)).toBe('today, 03:00');
  });

  it('counts are left out when unknown, and the confirm note promises the 7-day undo', () => {
    expect(countsText({ facts: 118, skills: 1, routines: 3 })).toBe('118 facts · 1 skill · 3 routines');
    expect(countsText(undefined)).toBe('');
    expect(setAsideNote(day(27), now)).toBe('Everything after 27 Nov 03:00 is set aside. You can undo this for 7 days.');
  });

  it('the banner shows only while the undo lasts', () => {
    const points = [{ id: 'now', kind: 'now', at: now.toISOString(), label: 'Now', counts: { facts: 118, skills: 5, routines: 3 } }, day(27)];
    const undo = { id: 3, kind: 'restore', point: 'day:2026-11-27', label: '27 Nov 2026', at: at(29, 10), undo_until: at(36, 10) };
    const info = bannerInfo({ points, undo, method: 'snapshots' }, now);
    expect(info).toMatchObject({ text: 'Your brain is back to 27 Nov', facts: '118 facts', button: 'Undo restore', until: 'available until 6 Dec' });
    expect(bannerInfo({ points, undo: null, method: 'snapshots' }, now)).toBeNull();
    expect(bannerInfo({ points, undo: { ...undo, undo_until: at(29, 9) }, method: 'snapshots' }, now)).toBeNull();
    expect(bannerInfo({ points, undo: { ...undo, point: 'r2:pre-restore-2026-11-28T10-00-00-000Z.json.gz' }, method: 'pitr' }, now)!.text)
      .toBe('Your brain is back to a saved backup');
  });

  it('waits by Retry-After when sent, else backs off briefly; a 429 says when to try again', () => {
    expect(retryDelay(0, '2')).toBe(2000);
    expect(retryDelay(0, '600')).toBe(10_000);
    expect(retryDelay(0, null)).toBe(500);
    expect(retryDelay(10, null)).toBe(4000);
    expect(restoreError({ status: 429, retryAfter: '45', message: 'x' })).toBe('One restore every 2 minutes. Try again in 45 seconds.');
    expect(restoreError({ status: 404, message: 'No snapshot for 2026-11-20.' })).toBe('No snapshot for 2026-11-20.');
  });

  it('waits for the restarted brain: 503 with Retry-After, then 200', async () => {
    const answers = [503, 503, 200];
    const seen: number[] = [];
    const fetchFn = async () => { const status = answers.shift()!; seen.push(status); return { ok: status === 200, headers: new Headers({ 'Retry-After': '0.5' }) }; };
    expect(await waitForBrain({ fetchFn, timeoutMs: 10_000 })).toBe(true);
    expect(seen).toEqual([503, 503, 200]);
  });
});

describe('hash router: only the latest navigation draws', () => {
  /** Stand-ins for #main and a view's root: they record what was drawn into them. */
  const el = (name: string) => ({ name, children: [] as unknown[], replaceChildren(...c: unknown[]) { this.children = c; } });
  const deferred = () => { let open!: () => void; const p = new Promise<void>((ok) => { open = ok; }); return { p, open }; };

  it('a slow screen that finishes after a newer one never draws over it, and its cleanup runs', async () => {
    const nav = createNavigator();
    const main = el('main');
    const gate = deferred();
    const cleaned: string[] = [];
    const errors: unknown[] = [];
    let slowSignal: AbortSignal | undefined;
    const slowView = async (root: any, ctx: any) => {
      root.replaceChildren('Loading Connect…');
      slowSignal = ctx.signal;
      await gate.p; // a slow fetch
      root.replaceChildren('Connect');
      return () => cleaned.push('connect');
    };
    const fastView = async (root: any) => { root.replaceChildren('Brain'); return () => cleaned.push('brain'); };

    // #/connect, then #/brain before Connect has loaded.
    const t1 = nav.begin();
    const r1 = el('connect-root');
    const first = runView({ token: t1, host: main, root: r1, view: slowView, ctx: {}, onError: (e: unknown) => errors.push(e) });
    expect(main.children).toEqual([r1]); // its loading state shows at once
    const t2 = nav.begin();
    const r2 = el('brain-root');
    const second = runView({ token: t2, host: main, root: r2, view: fastView, ctx: {}, onError: (e: unknown) => errors.push(e) });
    const keep = await second;
    gate.open();
    expect(await first).toBeNull();

    expect(t1.isCurrent()).toBe(false);
    expect(slowSignal!.aborted).toBe(true); // superseded: a view can pass the signal to its fetches
    expect(t2.isCurrent()).toBe(true);
    expect(main.children).toEqual([r2]); // the newer screen stays
    expect(r2.children).toEqual(['Brain']);
    expect(cleaned).toEqual(['connect']); // the stale screen's timers and listeners are torn down
    keep();
    expect(cleaned).toEqual(['connect', 'brain']);
    expect(errors).toEqual([]);
  });

  it("a stale screen's error is dropped; the current screen's error is shown", async () => {
    const nav = createNavigator();
    const main = el('main');
    const errors: string[] = [];
    const gate = deferred();
    const failing = async () => { await gate.p; throw new Error('stale failure'); };
    const t1 = nav.begin();
    const first = runView({ token: t1, host: main, root: el('a'), view: failing, ctx: {}, onError: (e: Error) => errors.push(e.message) });
    const t2 = nav.begin();
    await runView({ token: t2, host: main, root: el('b'), view: async () => { throw new Error('current failure'); }, ctx: {}, onError: (e: Error) => errors.push(e.message) });
    gate.open();
    await first;
    expect(errors).toEqual(['current failure']);
  });

  it('a navigation superseded before it starts (the sign-in screen took over) draws nothing', async () => {
    const nav = createNavigator();
    const main = el('main');
    const t = nav.begin();
    nav.begin(); // showLogin()
    let ran = false;
    expect(await runView({ token: t, host: main, root: el('x'), view: async () => { ran = true; }, ctx: {}, onError: () => {} })).toBeNull();
    expect(ran).toBe(false);
    expect(main.children).toEqual([]);
  });
});

describe('hosted accounts (web/auth.js)', () => {
  it('reads the screen, the rest and the query from the hash', () => {
    const a = parseHash('#/signin?error=oauth_denied');
    expect(a.screen).toBe('signin');
    expect(a.rest).toEqual([]);
    expect(a.params.get('error')).toBe('oauth_denied');
    const b = parseHash('#/verify/abc_DEF-123');
    expect([b.screen, b.rest[0], b.params.get('x')]).toEqual(['verify', 'abc_DEF-123', null]);
    expect(parseHash('').screen).toBe('brain');
    expect(parseHash('#/').screen).toBe('brain');
    expect(parseHash('#/account?reauth=ok').params.get('reauth')).toBe('ok');
  });

  it('sends each visitor to the right screen', () => {
    const out = { authenticated: false, verified: false };
    const unverified = { authenticated: true, verified: false };
    const inside = { authenticated: true, verified: true };
    expect(authGate(out, 'brain', { emptyHash: true })).toBe('signup');
    expect(authGate(out, 'connect')).toBe('signin');
    expect(authGate(out, 'account')).toBe('signin');
    expect(authGate(out, 'forgot')).toBeNull();
    expect(authGate(unverified, 'brain')).toBe('check-email');
    expect(authGate(unverified, 'check-email')).toBeNull();
    expect(authGate(inside, 'signin')).toBe('brain');
    expect(authGate(inside, 'check-email')).toBe('brain');
    expect(authGate(inside, 'more')).toBeNull();
    for (const who of [out, unverified, inside]) {
      expect(authGate(who, 'verify')).toBeNull();
      expect(authGate(who, 'reset')).toBeNull();
    }
  });

  it('turns every OAuth error code into a plain sentence, without em dashes', () => {
    const codes = ['oauth_state', 'oauth_denied', 'oauth_failed', 'provider_email_unverified', 'account_unverified', 'beta_full',
      'account_disabled', 'provider_off', 'signed_out', 'reauth_mismatch'];
    const texts = codes.map(oauthErrorText);
    expect(new Set(texts).size).toBe(codes.length);
    for (const t of texts) { expect(t).toMatch(/\.$/); expect(t).not.toContain('\u2014'); }
    expect(oauthErrorText('something_new')).toBe("Sign-in didn't work. Try again.");
    expect(oauthErrorText(null)).toBe('');
  });

  it('shows only the providers that are on, and knows when sign-up is closed', () => {
    expect(providerState({ providers: { password: true, google: false, github: true } })).toEqual({ google: false, github: true, password: true, oauth: true, open: true });
    expect(providerState({ providers: { password: false, google: false, github: false } }).open).toBe(false);
    expect(providerState(undefined).open).toBe(false);
  });

  it('small text helpers', () => {
    expect(charCount('héllo😀')).toBe(6);
    expect(resendLabel(42)).toBe('Resend in 42s');
    expect(resendLabel(0)).toBe('Resend the link');
    expect(methodsText(['google'], false)).toBe('You sign in with Google.');
    expect(methodsText(['github', 'google'], true)).toBe('You sign in with GitHub, Google and a password.');
    expect(methodsText([], true)).toBe('You sign in with a password.');
  });

  it('a lost session or an unconfirmed email is the whole app\'s business; a wrong password is the form\'s', () => {
    expect(globalFailure(401, '/brain', null)).toBe('signed_out'); // self-host: no code
    expect(globalFailure(401, '/brain', 'signed_out')).toBe('signed_out');
    expect(globalFailure(401, '/login', 'wrong_credentials')).toBeNull();
    expect(globalFailure(401, '/account/password', 'wrong_password')).toBeNull();
    expect(globalFailure(403, '/agents', 'email_unverified')).toBe('unverified');
    expect(globalFailure(403, '/account/delete', 'reauth_required')).toBeNull();
    expect(globalFailure(403, '/agents', 'limit_agents')).toBeNull();
  });
});

describe('hosted auth screens: phone layout and the server\'s password rule (deep review finding 13)', () => {
  const css = readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');
  const account = readFileSync(new URL('../web/account.js', import.meta.url), 'utf8');

  it('the Google/GitHub labels shorten by the row\'s own width, the same on sign-in and sign-up', () => {
    expect(css).toMatch(/\.oauth-row \{[^}]*container-type: inline-size/);
    expect(css).toMatch(/@container \(max-width: \d+px\) \{\s*\.oauth-row \.oauth-prefix \{ display: none; \}/);
    // No viewport media query decides it any more (that is what left sign-in with 3-line buttons).
    expect(css).not.toMatch(/@media[^{]*\{\s*\.oauth-prefix \{ display: none/);
  });

  it('the CarryBrain wordmark always shows next to the mark on the auth screens', () => {
    const rule = /\n\.auth \.auth-logo \.logo-word \{ display: inline; \}/;
    expect(css).toMatch(rule);
    expect(css.slice(0, css.search(rule))).not.toMatch(/@media[^{]*\{[^}]*$/); // top level, not inside a media query
  });

  it('the password minimum comes from /api/auth/config, on the account page too', () => {
    expect(passwordMin({ password: { min: 12, max: 256 } })).toBe(12);
    expect(passwordMin({})).toBe(10);
    expect(passwordMin(null)).toBe(10);
    expect(account).toContain('passwordMin(cfg)');
    expect(account).not.toMatch(/< 10\b|least 10 characters/);
  });
});

describe('fact source labels', () => {
  it('an agent\'s save is never labelled "its own conclusion": source_kind agent also covers what the user said', async () => {
    // Agents can't claim source_kind "user" (it protects a fact), so a quote of the user, saved by an agent, is kind
    // "agent" too. The label must not tell the owner the agent made it up.
    // @ts-expect-error plain JS module from the web UI
    const { sourceKindLabel } = await import('../web/ui.js');
    expect(sourceKindLabel('agent')).not.toMatch(/conclusion/i);
    expect(sourceKindLabel('agent')).toBe('from its session');
    expect(sourceKindLabel('user')).toBe('from what you said');
    expect(sourceKindLabel('web')).toBe('from a web page');
    expect(sourceKindLabel('tool_output')).toBe('from a tool result');
  });
});
