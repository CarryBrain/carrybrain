// carrybrain login: "open a link and approve" (spec 6.19), a device authorization flow like `gh auth login`.
// The CLI asks the server for a code, prints it with <server>/#/device, opens the browser, and polls until the owner
// approves (a new agent key, saved like before in ~/.config/carrybrain/config.json, mode 600), denies, or the code
// expires (10 minutes). `carrybrain login --token <key>` stays as the fallback. The server side is src/device.ts.
// The standalone CLI (packages/cli) bundles this file: node: built-ins only, no server code.

import { hostname as osHostname } from 'node:os';
import { baseUrl, fetchBrief, readUserConfig, userConfigPath, writeLogin } from './sync.js';

export const DEFAULT_URL = 'https://app.carrybrain.com';
const USER_CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const DEVICE_CODE = /^[A-Za-z0-9_-]{43}$/;
const TOKEN = /^cb_[a-z0-9-]{1,64}_[A-Za-z0-9_-]{32,}$/;
/** Never wait longer than this for the server's expiry, whatever it says. */
const MAX_WAIT_MS = 15 * 60_000;

export interface LoginOptions {
  url?: string;
  /** The fallback: a key made on the Connect page. */
  token?: string;
  /** The agent's name on the approve page. Default "CLI on <hostname>". */
  name?: string;
  /** false: print the link only (also CARRYBRAIN_NO_OPEN=1). */
  open?: boolean;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  fetch?: typeof fetch;
  configPath?: string;
  hostname?: string;
  /** false: no "Next: carrybrain install" line (carrybrain setup goes on by itself). */
  next?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  openUrl?: (url: string) => Promise<boolean>;
}

const sleeper = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Text from a server, made safe for a terminal: no control characters, bidi marks or invisible characters, one line, short. */
const clean = (t: unknown, max = 300) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu, ' ').trim().slice(0, max);

async function postJson(f: typeof fetch, url: string, body: unknown): Promise<{ status: number; data: any; retryAfter: number | null }> {
  const res = await f(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  const ra = Number(res.headers.get('retry-after'));
  return { status: res.status, data, retryAfter: Number.isFinite(ra) && ra > 0 ? ra : null };
}

/** carrybrain login. Returns the exit code. */
export async function runLogin(o: LoginOptions = {}): Promise<number> {
  const env = o.env ?? process.env;
  const log = o.log ?? ((l: string) => console.log(l));
  const f = o.fetch ?? fetch;
  const path = o.configPath ?? userConfigPath(env);
  const base = baseUrl(o.url ?? env.CARRYBRAIN_URL ?? DEFAULT_URL); // refuses plain http off this machine

  if (o.token) {
    const brief = await fetchBrief({ url: base, token: o.token, topics: [] });
    const saved = writeLogin(base, o.token, path);
    log(`Signed in to ${base} as agent "${clean(brief?.agent?.name ?? '?', 80)}" (${clean(brief?.agent?.scope ?? '?', 10)}). Key saved in ${saved} (chmod 600).`);
    return 0;
  }

  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? sleeper;
  const host = clean(o.hostname ?? osHostname(), 64) || 'this computer';
  let start;
  try {
    start = await postJson(f, `${base}/agent/device/code`, { client_name: clean(o.name, 80) || `CLI on ${host}`, hostname: host });
  } catch (e) { throw new Error(`Can't reach ${base}: ${(e as Error).message}`); }
  if (start.status === 404) throw new Error(`${base} doesn't have link sign-in yet. Make a key on its Connect page and run: carrybrain login --url ${base} --token <key>`);
  if (start.status !== 200) throw new Error(clean(start.data?.error_description ?? start.data?.error) || `The server answered ${start.status}.`);
  const { device_code: deviceCode, user_code: userCode } = start.data ?? {};
  if (typeof deviceCode !== 'string' || !DEVICE_CODE.test(deviceCode) || typeof userCode !== 'string' || !USER_CODE.test(userCode)) {
    throw new Error('The server answered with something that is not a sign-in code.');
  }
  const expiresMs = Math.min(Math.max(Number(start.data.expires_in) || 600, 60), MAX_WAIT_MS / 1000) * 1000;
  let interval = Math.min(Math.max(Number(start.data.interval) || 5, 1), 60);
  // The link is built here from the server you named, never taken from the answer: a hostile server can't make the
  // CLI open (or print) anything else.
  const link = `${base}/#/device`;
  if (new URL(link).origin !== new URL(base).origin) throw new Error('Refusing to open a link off your CarryBrain server.');

  log(`First copy your one-time code: ${userCode}`);
  log(`Then open ${link} in your browser, sign in, enter the code and approve "${clean(o.name, 80) || `CLI on ${host}`}".`);
  const opened = o.open === false || env.CARRYBRAIN_NO_OPEN ? false : await (o.openUrl ?? (async () => false))(link).catch(() => false);
  if (!opened) log('(Open the link above in your browser.)');
  log('Waiting for you to approve… (the code works for 10 minutes; Ctrl+C to stop)');

  const deadline = now() + expiresMs;
  let netFails = 0;
  while (now() < deadline) {
    await sleep(interval * 1000);
    let r;
    try {
      r = await postJson(f, `${base}/agent/device/token`, { device_code: deviceCode });
      netFails = 0;
    } catch (e) {
      // A blip: keep trying until the code expires, a little slower each time.
      if (++netFails >= 5) interval = Math.min(interval + 5, 60);
      continue;
    }
    if (r.status === 200) {
      const token = r.data?.access_token;
      if (typeof token !== 'string' || !TOKEN.test(token)) throw new Error('The server answered with something that is not a CarryBrain key.');
      // Signed in here before with the link: the old login key (and the keys it made for each agent) is revoked, so
      // re-running login never leaves keys behind. A key from the Connect page (--token) can't do this and is left alone.
      let old: string | undefined;
      try { old = readUserConfig(path).servers?.[base]?.token; } catch { old = undefined; }
      if (old && old !== token) {
        try {
          const res = await f(`${base}/agent/agents/self`, { method: 'DELETE', headers: { Authorization: `Bearer ${old}` }, signal: AbortSignal.timeout(10_000) });
          if (res.ok) log('Revoked the earlier sign-in of this computer and the keys it made. Run carrybrain install again to give your agents new ones.');
          await res.arrayBuffer().catch(() => undefined);
        } catch { /* offline: the old key stays; revoke it on the Connect page */ }
      }
      const saved = writeLogin(base, token, path);
      const agent = r.data?.agent ?? {};
      log(`Signed in to ${base} as "${clean(agent.name ?? '?', 80)}" (${agent.scope === 'read' ? 'read only' : 'read and write'}). Key saved in ${saved} (chmod 600).`);
      if (o.next !== false) log('Next: carrybrain install');
      return 0;
    }
    const err = typeof r.data?.error === 'string' ? r.data.error : '';
    if (err === 'authorization_pending') continue;
    if (err === 'slow_down') { interval = Math.min(Math.max(Number(r.data?.interval) || interval + 5, interval), 60); continue; }
    if (r.status === 429) { interval = Math.min(Math.max(r.retryAfter ?? interval + 5, interval), 60); continue; }
    if (err === 'access_denied') { log('Denied in the browser. Nothing was connected.'); return 1; }
    if (err === 'expired_token') { log('The code expired. Run carrybrain login again.'); return 1; }
    throw new Error(clean(r.data?.error_description) || `The server answered ${r.status}.`);
  }
  log('The code expired. Run carrybrain login again.');
  return 1;
}
