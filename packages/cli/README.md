# @carrybrain/cli

**One brain. Every agent you connect shares it.**

[CarryBrain](https://carrybrain.com) is a shared memory for AI agents. Claude Code, Codex, Cursor and other MCP clients read the same brain and save what they learn, so the next agent you open already knows your stack, your clients and your rules.

This is the CarryBrain CLI. It connects your agents, moves in what they already know, and keeps `AGENTS.md` and `CLAUDE.md` in your repos in sync. It works the same with the hosted brain (https://app.carrybrain.com, free beta) and a self-hosted server. One file, no runtime dependencies.

## Install

Node 22 or newer:

```sh
npx @carrybrain/cli
```

That's it. It asks to install the `carrybrain` command for good, then shows a code to approve in your browser, connects every agent it finds and offers to bring in what they already know (nothing is sent until you say yes). Start a new session in any agent and it reads your brain first.

Already installed? `carrybrain setup` does the same. Step by step: `npm install -g @carrybrain/cli`, `carrybrain login`, `carrybrain install`, `carrybrain scan`.

For a self-hosted brain, add its address: `npx @carrybrain/cli setup --url http://localhost:7411`.

> The npm name `carrybrain` belongs to an unrelated package. This one is `@carrybrain/cli`.

## Commands

| Command | What it does |
| --- | --- |
| `carrybrain login` | Signs this computer in with a link. Prints a one-time code, opens `/#/device`, waits for you to approve. `--url URL` for your own server, `--name`, `--no-open`. |
| `carrybrain login --url URL --token T` | Signs in with a key made on the Connect page, for a computer without a browser. |
| `carrybrain install [agent...]` | Connects your agents: the MCP server plus a session-start hook that loads your brain. With no agent named, finds Claude Code, Codex, Cursor, Gemini CLI and VS Code Copilot. `--dry-run` shows every file it would change. `--project` also writes the repo's files (Cursor's CLI). |
| `carrybrain scan` | Finds what your agents already wrote down and, after you say yes, sends it to CarryBrain for review. `--dry-run`, `--root DIR`, `--depth N`, `--yes`. |
| `carrybrain sync` | Writes your brain into `AGENTS.md` and `CLAUDE.md` at the repo root, between two markers. `--watch`, `--pull`, `--check`. |
| `carrybrain status` | Per agent: found, connected, reads every session. |
| `carrybrain uninstall [agent...]` | Removes exactly what install added. |
| `carrybrain import-skills <path>` | Sends `SKILL.md` files to CarryBrain. Clean ones go live; anything flagged waits for your OK on the Brain page. |
| `carrybrain --version`, `--help` | The version, and every command with its options. |

Agents `install` can also name: `devin`, `cline`, `antigravity`, `claude-desktop`, `grok`, `openbot`. For those it prints the steps and changes nothing.

## Privacy

**Your key.** It stays in `~/.config/carrybrain/config.json`, readable only by you. It never goes into a repo or a project file. After a link sign-in, each agent gets its own key, which you can revoke on its own on the Connect page.

**Install** edits only what it must:

- It merges into existing files and finds its own entries by a marker. Everything else stays as it was.
- It makes one `<file>.carrybrain.bak` before the first change, and refuses files that aren't valid JSON (it prints the steps instead).
- A second run changes nothing. `uninstall` removes exactly what it added.
- The hook (`carrybrain brief --hook <agent>`) waits at most 3 seconds and prints nothing if CarryBrain can't be reached, so a session always starts.

**Scan** reads only the instruction files agents keep (CLAUDE.md, Claude Code memory, AGENTS.md, Cursor rules, GEMINI.md, skills). It never opens `.env` files, keys or `node_modules`, and drops lines that look like secrets before anything leaves your computer. **Nothing is sent until you say yes**, and nothing is saved until you press Save in your browser. `--dry-run` lists the files it would read and sends nothing.

**Sync** writes only between these markers. Everything else in the file is kept byte for byte:

```
<!-- carrybrain:start -->
Shared memory from CarryBrain. Edit facts in CarryBrain, not here. Updated 2026-11-29 14:05 UTC.

## stack
- [#12] We deploy with Cloudflare Workers.
<!-- carrybrain:end -->
```

If the markers are broken, the file is skipped and nothing is overwritten.

## Install once, not with npx

Hooks call the CLI on every session, and npx keeps it in a cache that npm can delete. So `npx @carrybrain/cli` (setup) first installs it globally, after asking, and `npx @carrybrain/cli install` stops with: "Install it first: npm install -g @carrybrain/cli, then run carrybrain install". After a global install, the hooks run the absolute path of `carrybrain`, which `npm update -g @carrybrain/cli` keeps in place.

Everything else works with npx too, for example `npx @carrybrain/cli sync`.

## Sync options

- `carrybrain sync --watch [--interval S]`: keeps the block current. Polls every 30 seconds (minimum 5) and rewrites only on change.
- `carrybrain sync --pull`: saves lines you typed inside the block to CarryBrain (with the normal save checks), then rewrites it.
- `carrybrain sync --check`: writes nothing, exits 1 if the block is out of date. For CI.
- `--topic a,b` only these topics. `--project P` the project for the handoff (default: the repo folder name). `--force` overwrites lines in the block that aren't in CarryBrain.
- `--url`, `--token` override the saved login.

Each setting comes from the first place that has it:

- **Server:** `--url`, then `CARRYBRAIN_URL`, then `"url"` in `.carrybrain.json`, then the last `login`.
- **Token:** `--token`, then `CARRYBRAIN_TOKEN`, then the token saved by `login` for that server.

Per-repo settings go in `.carrybrain.json` at the repo root. Commit it, but never put a token in it (one found there is ignored):

```json
{ "url": "https://app.carrybrain.com", "topics": ["stack", "style"], "project": "billing-app" }
```

`CARRYBRAIN_CONFIG` sets a different path for the user config file. `XDG_CONFIG_HOME` is respected.

In CI, with a read-only agent token:

```sh
CARRYBRAIN_URL=https://app.carrybrain.com CARRYBRAIN_TOKEN=${{ secrets.CARRYBRAIN_TOKEN }} npx @carrybrain/cli sync --check
```

## Links

- Website: https://carrybrain.com
- Hosted brain (free beta): https://app.carrybrain.com
- Source, self-hosting and issues: https://github.com/carrybrain/carrybrain (this package is `packages/cli`)

## License

AGPL-3.0-only. See [LICENSE](./LICENSE).
