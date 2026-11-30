// The client commands both CLIs share (spec 6.21, 6.22): install, uninstall, status, brief --hook, scan.
// app/src/cli.ts (the server install) and packages/cli/src/cli.ts (the standalone client) both call
// runClientCommand, so they can't drift apart. node: built-ins only.

import { defaultCtx, readHookInput, runHookBrief, runInstall, runStatus, runUninstall } from './install.js';
import { ask, openBrowser, runScan } from './scan.js';
import { DEFAULT_URL, runLogin } from './login.js';

export const CLIENT_HELP = `  Sign in (spec 6.19):
  carrybrain login [--url URL]        Prints a one-time code and opens URL/#/device (default ${DEFAULT_URL}).
                                      Approve this computer there; its key is saved in ~/.config/carrybrain/config.json
                                      (chmod 600). --name "CLI on my laptop", --no-open (print the link only)
  carrybrain login --url URL --token T  Or sign in with a key made on the Connect page

  Always read the brain (spec 6.21):
  carrybrain install [agent...]       Find your agents (or name them) and connect each one: the MCP server plus a
                                      session-start hook that loads your brain. Agents: claude-code, codex, cursor,
                                      gemini, vscode (devin, cline, antigravity, claude-desktop, grok, openbot: prints steps)
    --project      also the repo's files (Cursor's CLI reads only .cursor/hooks.json in the repo)
    --dry-run      change nothing, print every file it would change
    --inline-token Codex: the token in config.toml instead of the ${'$'}CARRYBRAIN_MCP_TOKEN reference
    --url, --token another server, or a separate token for one agent (saved for that agent)
    Signed in with the link, install gives each agent its own key (revoke one on the Connect page, or uninstall it).
  carrybrain uninstall [agent...]     Remove exactly what install added (--dry-run, --project)
  carrybrain status                   Per agent: found, MCP, reads every session, file modes
  carrybrain brief --hook <agent>     What the hooks run: prints the brief for that agent, never fails a session

  Move in what your agents already know (spec 6.22):
  carrybrain scan [--root DIR] [--depth N] [--dry-run] [--yes]
                                      Find CLAUDE.md, auto memory, AGENTS.md, Cursor rules and skills on this computer.
                                      Nothing is sent until you say yes; then you review it in CarryBrain before saving.`;

const flag = (args: string[], name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
/** Positional arguments: not flags and not the value after a flag that takes one. */
const positional = (args: string[], withValue: string[]) =>
  args.filter((a, i) => !a.startsWith('--') && !(i > 0 && withValue.includes(args[i - 1].replace(/^--/, ''))));

/** Runs a client command. Returns the exit code, or null when cmd isn't one of these. */
export async function runClientCommand(cmd: string, args: string[]): Promise<number | null> {
  if (cmd === 'brief' && args.includes('--hook')) {
    // Never fails: prints the brief or nothing, exit 0 (a session must always start).
    try {
      const agent = flag(args, 'hook') ?? '';
      const input = await readHookInput();
      const out = await runHookBrief({ agent, input });
      if (out) process.stdout.write(out + '\n');
    } catch { /* nothing */ }
    return 0;
  }
  if (!['login', 'install', 'uninstall', 'status', 'scan'].includes(cmd)) return null;
  if (args.includes('--help') || args.includes('-h')) { console.log(CLIENT_HELP); return 0; }
  const ctx = defaultCtx();
  const interactive = !!process.stdin.isTTY;
  const signIn = (url?: string) => runLogin({ url, open: !args.includes('--no-open'), name: flag(args, 'name'), openUrl: (u) => openBrowser(u) });
  const o = {
    dry: args.includes('--dry-run'), project: args.includes('--project'), inlineToken: args.includes('--inline-token'),
    url: flag(args, 'url'), token: flag(args, 'token'),
  };
  try {
    if (cmd === 'login') {
      return await runLogin({ url: o.url, token: o.token ?? process.env.CARRYBRAIN_TOKEN, name: flag(args, 'name'), open: !args.includes('--no-open'), openUrl: (u) => openBrowser(u) });
    }
    if (cmd === 'install') {
      // Not signed in yet: in a terminal, offer the link sign-in first.
      return await runInstall(ctx, positional(args, ['url', 'token', 'name']), {
        ...o, ...(interactive ? { confirm: (q: string) => ask(q), signIn: () => signIn(o.url) } : {}),
      });
    }
    if (cmd === 'uninstall') return await runUninstall(ctx, positional(args, ['url', 'token']), o);
    if (cmd === 'status') return runStatus(ctx);
    const depth = flag(args, 'depth');
    return await runScan({ ctx, root: flag(args, 'root'), depth: depth === undefined ? undefined : Number(depth), dry: o.dry, yes: args.includes('--yes') || args.includes('-y'), url: o.url });
  } catch (e) {
    console.error(`carrybrain: ${(e as Error).message}`);
    return 1;
  }
}
