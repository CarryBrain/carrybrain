# @carrybrain/cli

Connects your coding agents to your [CarryBrain](https://carrybrain.com) so they read it at the start of every session (`carrybrain install`), moves in what they already know (`carrybrain scan`), and keeps `AGENTS.md` and `CLAUDE.md` in your repos in sync, so agents that read those files (Codex, Cursor, Claude Code, and others) see the same facts as the agents connected over MCP.

It works the same against the hosted brain (`https://app.carrybrain.com`) and a self-hosted server. It's a small client: one file, no runtime dependencies, Node 22 or newer.

## Quick start

1. Sign in once per machine:

   ```sh
   carrybrain login                     # or: carrybrain login --url http://localhost:7411
   ```

   It prints a one-time code and opens CarryBrain at `/#/device`. Sign in there, enter the code and approve the computer. Its key is saved in `~/.config/carrybrain/config.json` (readable only by you). It never goes into the repo. Without a browser on that computer, make a key on the Connect page and run `carrybrain login --url URL --token <key>`.
2. Connect your agents: `carrybrain install` finds them and gives each one its own key.
3. In each repo:

   ```sh
   npx @carrybrain/cli sync --watch
   ```

To get a `carrybrain` command instead of `npx`, install it globally: `npm install -g @carrybrain/cli`.

## What it writes

Only the text between these markers is ever written. Everything else in the file is kept byte for byte:

```
<!-- carrybrain:start -->
Shared memory from CarryBrain. Edit facts in CarryBrain, not here. Updated 2026-11-29 14:05 UTC.

## stack
- [#12] We deploy with Cloudflare Workers.
<!-- carrybrain:end -->
```

If a file doesn't exist yet, it's created with just the block. If the markers are broken (only one of them, or out of order), the file is skipped and nothing is overwritten. The open handoff for the project, if there is one, goes at the top of the block.

## Commands

| Command | What it does |
| --- | --- |
| `carrybrain login [--url URL]` | Link sign-in: prints a code, opens `URL/#/device`, waits for you to approve, saves the key. `--name`, `--no-open`. |
| `carrybrain login --url URL --token T` | Or: checks a key from the Connect page and saves it for that server. |
| `carrybrain sync` | Writes the block into `AGENTS.md` and `CLAUDE.md` at the repo root. |
| `carrybrain sync --watch [--interval S]` | Keeps the block current. Polls every 30 seconds (minimum 5) and only rewrites on change. |
| `carrybrain sync --pull` | Saves lines you typed inside the block to CarryBrain (with the normal save checks), then rewrites the block. |
| `carrybrain sync --check` | Writes nothing. Exits 1 if the block is out of date, for CI. |
| `carrybrain import-skills <path>` | Sends `SKILL.md` files (`<path>/SKILL.md`, `<path>/*/SKILL.md` or one file) to CarryBrain. Each one waits for your OK on the Brain page, because an agent token can't prove you ran the command. To import without the wait, use More → Import in the web UI. |
| `carrybrain install [agent...]` | Connects your coding agents: the MCP server plus a session-start hook that loads your brain at the start of every session. With no agent named, finds Claude Code, Codex, Cursor, Gemini CLI and VS Code Copilot on this computer. `--dry-run` shows every file it would change; `--project` also writes the repo's files (Cursor's CLI). |
| `carrybrain uninstall [agent...]` | Removes exactly what install added. |
| `carrybrain status` | Per agent: found, MCP, reads every session. |
| `carrybrain scan` | Finds what your agents already wrote down (CLAUDE.md, Claude Code memory, AGENTS.md, Cursor rules, skills) and, after you say yes, sends it to CarryBrain for review in the browser. Nothing is saved until you press Save there. `--dry-run`, `--root DIR --depth N`, `--yes`. |

Install edits only what it must: it merges into existing files, finds its own entries by a marker, makes one `<file>.carrybrain.bak` before the first change, refuses files that aren't valid JSON (and prints the steps instead), and changes nothing on a second run. The hook (`carrybrain brief --hook <agent>`) waits at most 3 seconds and prints nothing if CarryBrain can't be reached, so a session always starts.

Sync options:

- `--url`, `--token`: override the saved login.
- `--topic a,b`: only facts in these topics.
- `--project P`: the project for the handoff (default: the repo folder name).
- `--force`: overwrite lines in the block that aren't in CarryBrain. Without it, a block with lines you typed is skipped, with a hint to run `--pull`.

## Settings

Each setting is taken from the first place that has it:

- **Server address:** `--url`, then `CARRYBRAIN_URL`, then `"url"` in `.carrybrain.json`, then the last `login`.
- **Token:** `--token`, then `CARRYBRAIN_TOKEN`, then the token saved by `login` for that address.

The repo root is the nearest folder, from the current one upward, that has a `.carrybrain.json` or a `.git`. Per-repo settings go in `.carrybrain.json` (commit it, but never put a token in it; one found there is ignored with a warning):

```json
{ "url": "https://app.carrybrain.com", "topics": ["stack", "style"], "project": "billing-app" }
```

`CARRYBRAIN_CONFIG` sets a different path for the user config file. `XDG_CONFIG_HOME` is respected.

## In CI

```sh
CARRYBRAIN_URL=https://app.carrybrain.com CARRYBRAIN_TOKEN=${{ secrets.CARRYBRAIN_TOKEN }} npx @carrybrain/cli sync --check
```

Use a read-only agent token for CI.

## Running a server

This package is only the client. The server (MCP endpoint, web UI, `serve`, `agent add`, `export`) is the CarryBrain app, which you can self-host or use at `https://app.carrybrain.com`.

## License

AGPL-3.0-only. See [LICENSE](./LICENSE).
