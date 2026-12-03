// Small wrapper around the CarryBrain REST API (app/src/server.ts).

export class ApiError extends Error {
  /** retryAfter: the Retry-After header (seconds), on a 429 or 503. code: the server's error code (hosted), if any. */
  constructor(status, message, retryAfter = null, code = null) { super(message); this.status = status; this.retryAfter = retryAfter; this.code = code; }
}

let onUnauthorized = () => {};
export const setUnauthorizedHandler = (fn) => { onUnauthorized = fn; };
// Hosted: a signed-in user whose email isn't confirmed gets 403 email_unverified from every brain route.
let onUnverified = () => {};
export const setUnverifiedHandler = (fn) => { onUnverified = fn; };

/** Plain words for the beta limits, in case a server sends the code without a message. */
const LIMIT_TEXT = {
  limit_facts: 'Your brain is full for the beta. Forget some facts to make room.',
  limit_agents: 'You have the most agents the beta allows. Revoke one to add another.',
  limit_skills: 'You have the most skills the beta allows. Forget one to add another.',
  limit_storage: 'Your brain holds the most fact versions the beta allows. Export it, or forget facts you no longer need.',
};

/**
 * What a failed response means for the whole app: 'signed_out' (show sign-in), 'unverified' (show check-email) or
 * null (the screen handles it). A 401 from sign-in or an account route with its own code (wrong_password,
 * wrong_credentials) is that form's error, not a lost session.
 */
export function globalFailure(status, path, code) {
  if (status === 401 && path !== '/login' && (!code || code === 'signed_out')) return 'signed_out';
  if (status === 403 && code === 'email_unverified') return 'unverified';
  return null;
}

// While the brain finishes a restore (or restarts into one, on Workers) every route answers 503 with Retry-After.
// Requests then wait and try again, and the app shows "CarryBrain is finishing a restore…" instead of an error.
let onRestoring = () => {};
export const setRestoringHandler = (fn) => { onRestoring = fn; };
const RESTORE_503 = /restor/i;
const RESTORE_WAIT_MS = 3 * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** How long to wait before try `attempt + 1`: Retry-After (seconds, clamped to 0.5–10 s) when sent, else a short backoff. */
export function retryDelay(attempt, retryAfter) {
  const s = Number(retryAfter);
  if (retryAfter !== null && retryAfter !== undefined && retryAfter !== '' && Number.isFinite(s)) return Math.min(Math.max(s * 1000, 500), 10_000);
  return Math.min(Math.round(500 * 1.5 ** attempt), 4000);
}

async function request(method, path, body, { waitForRestore = true } = {}) {
  const started = Date.now();
  let waiting = false;
  try {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(`/api${path}`, {
          method,
          // X-CarryBrain: the server refuses writes without it (a cross-site page can't send it without a CORS preflight).
          headers: method === 'GET' ? { 'X-CarryBrain': '1' } : { 'X-CarryBrain': '1', 'Content-Type': 'application/json' },
          body: body === undefined ? (method === 'GET' || method === 'DELETE' ? undefined : '{}') : JSON.stringify(body),
          credentials: 'same-origin',
        });
      } catch {
        throw new ApiError(0, "Can't reach the CarryBrain server. Is it running?");
      }
      const data = (res.headers.get('content-type') ?? '').includes('json') ? await res.json().catch(() => null) : await res.text();
      const code = (data && typeof data.code === 'string' && data.code) || null;
      const message = (data && typeof data.error === 'string' && data.error) || LIMIT_TEXT[code] || `Something went wrong (${res.status}).`;
      const retryAfter = res.headers.get('Retry-After') ?? (data && data.retry_after != null ? String(data.retry_after) : null);
      if (res.status === 503 && waitForRestore && RESTORE_503.test(message) && Date.now() - started < RESTORE_WAIT_MS) {
        if (!waiting) { waiting = true; onRestoring(true); }
        await sleep(retryDelay(attempt, retryAfter));
        continue;
      }
      if (!res.ok) {
        const failure = globalFailure(res.status, path, code);
        if (failure === 'signed_out') onUnauthorized();
        if (failure === 'unverified') onUnverified();
        throw new ApiError(res.status, message, retryAfter, code);
      }
      return data;
    }
  } finally {
    if (waiting) onRestoring(false);
  }
}

const qs = (params) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

export const api = {
  session: () => request('GET', '/session'),
  login: (password) => request('POST', '/login', { password }),
  logout: () => request('POST', '/logout'),

  // Hosted accounts (src/hosted/accounts.ts). Google and GitHub are full-page links (/auth/<provider>), not fetches.
  authConfig: () => request('GET', '/auth/config'),
  signIn: (email, password) => request('POST', '/login', { email, password }),
  /** turnstileToken: only when the server has Turnstile on (/api/auth/config turnstile). */
  signUp: (email, password, turnstileToken) => request('POST', '/auth/signup', { email, password, ...(turnstileToken ? { turnstile_token: turnstileToken } : {}) }),
  verifyEmail: (token, password) => request('POST', '/auth/verify', password === undefined ? { token } : { token, password }),
  resendVerify: (email) => request('POST', '/auth/verify/resend', { email }),
  forgot: (email) => request('POST', '/auth/forgot', { email }),
  resetPassword: (token, password) => request('POST', '/auth/reset', { token, password }),
  me: () => request('GET', '/me'),
  settings: () => request('GET', '/settings'),
  setSettings: (patch) => request('PATCH', '/settings', patch),
  changePassword: (body) => request('POST', '/account/password', body),
  deleteAccount: (body) => request('POST', '/account/delete', body),

  /** A topic page (offset: "Load more"), Everything (each topic's first facts), or q: search results only. */
  brain: ({ topic, q, offset, kind, limit, lean } = {}) => request('GET', `/brain${qs({ topic, q, offset: offset || undefined, kind, limit, lean: lean ? 1 : undefined })}`),
  fact: (id) => request('GET', `/facts/${id}`),
  editFact: (id, patch) => request('PATCH', `/facts/${id}`, patch),
  restore: (id) => request('POST', `/facts/${id}/restore`),
  /** The owner's split of a fact that bundles several (round 13): one event, one Undo. */
  splitFact: (id, parts) => request('POST', `/facts/${id}/split`, { parts }),

  // A new agent's first-day handover (spec 7.4): the banner and the review. An older server has none.
  handover: () => request('GET', '/handover').catch((e) => {
    if (e.status === 404) return { handover: null };
    throw e;
  }),
  handoverSeen: (agentId, through) => request('POST', '/handover/seen', { agent_id: agentId, through }),

  // The current focus (spec 6.23): set or clear it; approve or dismiss an agent's change that waits.
  setFocus: (text) => request('PUT', '/focus', { text }),
  clearFocus: () => request('DELETE', '/focus'),
  focusAction: (id, action) => request('POST', `/focus/${id}`, { action }),
  // The portrait (spec 7.8): write or clear it; approve or dismiss an agent's change that waits.
  setPortrait: (text) => request('PUT', '/portrait', { text }),
  clearPortrait: () => request('DELETE', '/portrait'),
  portraitAction: (id, action) => request('POST', `/portrait/${id}`, { action }),
  /** Round 16: the Brain page's document (the brief as agents read it, with its size) and its map. */
  brainDocument: () => request('GET', '/brain/document'),
  brainMap: () => request('GET', '/brain/map'),

  review: () => request('GET', '/review'),
  decide: (id, action, opts = {}) => request('POST', `/review/${id}`, { action, ...opts }),
  /** Round 14: approve or dismiss several ({kind, id} each) as one event, so one Undo takes them all back. */
  reviewBulk: (action, items) => request('POST', '/review/bulk', { action, items }),

  /** Agents with today's activity; "today" starts at the browser's local midnight. */
  agents: () => {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    return request('GET', `/agents${qs({ today_since: midnight.toISOString() })}`);
  },

  /** Round 18: move every fact of one topic to another; the look-alike topics worth merging; "Not now". */
  moveTopic: (from, to) => request('POST', '/topics/move', { from, to }),
  topicSuggestion: () => request('GET', '/topics/suggestion'),
  dismissTopicSuggestion: (key) => request('POST', '/topics/suggestion/dismiss', { key }),

  /** History (spec 7.10): changes, newest first, 50 a page (before = the last page's next). */
  history: ({ before, agent, q } = {}) => request('GET', `/history${qs({ before, agent, q, tz_offset: new Date().getTimezoneOffset() })}`),

  /** Recent agent reads and saves, newest first, for the Brain page's Live card. An older server has none. */
  activity: () => request('GET', '/activity').catch((e) => {
    if (e.status === 404) return { events: [] };
    throw e;
  }),

  // A server started before phase 3a has no /handoffs yet (web/ is served from disk, so the UI can be newer).
  handoffs: () => request('GET', '/handoffs').catch((e) => {
    if (e.status === 404) return { active: [], held: [], recent: [] };
    throw e;
  }),
  handoffAction: (id, action) => request('POST', `/handoffs/${id}`, { action }),
  addAgent: (name, kind) => request('POST', '/agents', { name, kind }),
  // The CLI's link sign-in (spec 6.19): #/device looks a code up, then approves or denies it.
  deviceLookup: (code) => request('POST', '/device/lookup', { user_code: code }),
  deviceApprove: (code, name, scope) => request('POST', '/device/approve', { user_code: code, name, scope }),
  deviceDeny: (code) => request('POST', '/device/deny', { user_code: code }),
  updateAgent: (id, patch) => request('PATCH', `/agents/${id}`, patch),
  revokeAgent: (id) => request('DELETE', `/agents/${id}`),

  // Skills (phase 3b) and routines (3c).
  skills: () => request('GET', '/skills'),
  skill: (id) => request('GET', `/skills/${id}`),
  createSkill: (skill) => request('POST', '/skills', skill),
  editSkill: (id, patch) => request('PATCH', `/skills/${id}`, patch),
  skillAction: (id, action) => request('POST', `/skills/${id}`, { action }),
  routines: () => request('GET', '/routines'),
  routineAction: (id, action) => request('POST', `/routines/${id}`, { action }),
  moveRoutines: (ids, agentId) => request('POST', '/routines/move', { ids, agent_id: agentId }),

  // Import (phase 4): a dry run that writes nothing, then the import itself (one event, one Undo).
  importPreview: (body) => request('POST', '/import/preview', body),
  importApply: (body) => request('POST', '/import', body),
  // Scan drafts (spec 6.22): what carrybrain scan found, loaded into the preview, removed after Save or Cancel.
  importDraft: (id) => request('GET', `/import-drafts/${encodeURIComponent(id)}`),
  deleteDraft: (id) => request('DELETE', `/import-drafts/${encodeURIComponent(id)}`),
  /** The newest scan still waiting ({ draft: { id, items } | null }), for the first run. An older server has no list. */
  latestDraft: () => request('GET', '/import-drafts').catch((e) => {
    if (e.status === 404) return { draft: null, waiting: 0 };
    throw e;
  }),

  // Restore a day (src/restore.ts). The restore itself never waits out a 503: its own screen says what happened.
  restorePoints: () => request('GET', '/restore-points'),
  restoreTo: (point) => request('POST', '/restore', { point }, { waitForRestore: false }),
  undoRestore: () => request('POST', '/restore/undo', undefined, { waitForRestore: false }),

  undo: (eventId) => request('POST', `/undo/${eventId}`),
  exportUrl: (format) => `/api/export?format=${format}`,
};
