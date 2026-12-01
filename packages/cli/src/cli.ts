// @carrybrain/cli: the client half of the carrybrain command (login, sync, import-skills, install, scan). No server code, no database.
// The sync logic is app/src/sync.ts itself, bundled in by build.mjs, so the server's own CLI and this
// package can't drift apart. Keep the sync branches here in step with app/src/cli.ts; login is shared (app/src/login.ts via clientcli.ts).

import { CLIENT_HELP, runClientCommand } from '../../../app/src/clientcli.js';
import { resolveSettings, runImportSkills, runSync, watchSync } from '../../../app/src/sync.js';

declare const __CLI_VERSION__: string;

const HELP = `carrybrain ${__CLI_VERSION__}: one brain, every agent you connect shares it.

  Start here: carrybrain setup (or npx @carrybrain/cli). It signs you in and connects your agents.

${CLIENT_HELP}

  File sync:
  carrybrain sync                       Write the brief into AGENTS.md and CLAUDE.md, between the
                                        <!-- carrybrain:start --> / <!-- carrybrain:end --> markers
  carrybrain sync --watch [--interval S] Keep the block current (polls every 30s, rewrites on change)
  carrybrain sync --pull                Save lines you typed inside the block (normal save checks), then sync.
                                        Under "## Decisions" a line is a decision ("Use D1 (why: one less service)"),
                                        under "## Lessons" a lesson for this repo
  carrybrain sync --check               Exit 1 if the block is stale (for CI); writes nothing

  sync options: --url, --token, --topic a,b, --project P, --force (overwrite lines that aren't in CarryBrain)
  Env: CARRYBRAIN_URL, CARRYBRAIN_TOKEN, CARRYBRAIN_CONFIG (config file path)
  Per repo: .carrybrain.json {"url": "...", "topics": ["stack"], "project": "billing-app"} (never put the token there)
  The open handoff for the project (default: the repo folder name) goes at the top of the block.

  carrybrain import-skills <path>       Send SKILL.md files to CarryBrain: <path>/SKILL.md, <path>/*/SKILL.md or one file.
                                        Each one waits for your OK on the Brain page (an agent token can't prove you
                                        ran this). To import without the wait, use More → Import in the web UI.
                                        Same --url / --token as sync.

  carrybrain --version                  Print the version
  carrybrain --help                     This help

  URL is your CarryBrain address, e.g. https://app.carrybrain.com or http://localhost:7411.
  More: https://carrybrain.com and https://github.com/carrybrain/carrybrain`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function fail(e: unknown) {
  console.error(`carrybrain: ${(e as Error).message}`);
  process.exitCode = 1;
}

async function main(argv: string[]) {
  // No command (npx @carrybrain/cli, or only flags such as --url): the one-command setup in a terminal. Piped or in
  // CI, with nothing at all: the help.
  const onlyFlags = argv.length > 0 && argv[0].startsWith('-') && !['--help', '-h', '--version', '-v'].includes(argv[0]);
  if ((!argv.length && process.stdin.isTTY && process.stdout.isTTY) || onlyFlags) argv = ['setup', ...argv];
  const [cmd] = argv;
  const args = argv.slice(1);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return console.log(HELP);
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') return console.log(__CLI_VERSION__);

  // install, uninstall, status, brief --hook, scan (spec 6.21, 6.22): shared with the server's CLI (app/src/clientcli.ts).
  const client = await runClientCommand(cmd, args);
  if (client !== null) { process.exitCode = client; return; }

  if (cmd === 'sync') {
    try {
      const settings = resolveSettings({
        cwd: process.cwd(), url: flag(args, 'url'), token: flag(args, 'token'),
        topics: flag(args, 'topic')?.split(','), project: flag(args, 'project'),
      });
      if (args.includes('--watch')) {
        const ac = new AbortController();
        process.on('SIGINT', () => ac.abort());
        process.on('SIGTERM', () => ac.abort());
        await watchSync({ settings, force: args.includes('--force'), intervalS: Number(flag(args, 'interval') ?? 30), signal: ac.signal });
        return;
      }
      const { code } = await runSync({ settings, check: args.includes('--check'), pull: args.includes('--pull'), force: args.includes('--force') });
      process.exitCode = code;
    } catch (e) { fail(e); }
    return;
  }

  if (cmd === 'import-skills') {
    const path = args.find((a, i, all) => !a.startsWith('--') && !all[i - 1]?.startsWith('--'));
    if (!path) { console.error('Usage: carrybrain import-skills <folder or SKILL.md> [--url URL --token T]'); process.exitCode = 1; return; }
    try {
      const settings = resolveSettings({ cwd: process.cwd(), url: flag(args, 'url'), token: flag(args, 'token') });
      process.exitCode = await runImportSkills({ settings, path });
    } catch (e) { fail(e); }
    return;
  }

  if (cmd === 'serve' || cmd === 'agent' || cmd === 'export') {
    console.error(`carrybrain: "${cmd}" runs on the server, not in this client. Run it from a CarryBrain server install (see the self-host guide).`);
  } else {
    console.error(`carrybrain: unknown command "${cmd}".\n`);
    console.error(HELP);
  }
  process.exitCode = 1;
}

void main(process.argv.slice(2));
