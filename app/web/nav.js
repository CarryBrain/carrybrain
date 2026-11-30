// Navigation tokens for the hash router (app.js). Changing the hash twice quickly starts two renders; the slower one
// must never draw over the newer screen. Each navigation gets a token (and an AbortSignal the view may pass to its
// fetches) and its own root element. Only the latest navigation's root is in the page, and only its cleanup is kept.
// No DOM globals here, so test/web.test.ts runs it in Node.

/** One per router. begin() starts a navigation and supersedes the one before it (its signal aborts). */
export function createNavigator() {
  let latest = null;
  return {
    begin() {
      latest?.abort();
      const controller = new AbortController();
      latest = controller;
      return { signal: controller.signal, isCurrent: () => latest === controller };
    },
  };
}

/**
 * Runs one view for one navigation. The view's root goes into `host` at once (so its loading state shows), and the
 * view draws only into that root. A newer navigation replaces the root, so an older view that finishes late draws
 * into a detached element nobody sees. Returns the view's cleanup while the navigation is current; a superseded
 * view's cleanup runs at once and null is returned. onError(e, root) is called only for the current navigation.
 */
export async function runView({ token, host, root, view, ctx, onError }) {
  if (!token.isCurrent()) return null;
  host.replaceChildren(root);
  let cleanup;
  try {
    cleanup = (await view(root, { ...ctx, signal: token.signal })) ?? null;
  } catch (e) {
    if (token.isCurrent()) onError(e, root);
    return null;
  }
  if (!token.isCurrent()) { cleanup?.(); return null; }
  return cleanup;
}

/**
 * "#/signin?error=oauth_denied" -> { screen: 'signin', rest: [], params: URLSearchParams }. An empty hash is the
 * brain. The query is only ever on the last part (the hosted OAuth redirects add it).
 */
export function parseHash(hash) {
  const raw = String(hash ?? '').replace(/^#\/?/, '');
  const q = raw.indexOf('?');
  const path = q === -1 ? raw : raw.slice(0, q);
  const params = new URLSearchParams(q === -1 ? '' : raw.slice(q + 1));
  const [screen, ...rest] = (path || 'brain').split('/');
  return { screen: screen || 'brain', rest, params };
}
