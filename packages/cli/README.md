# @carrybrain/cli

Keeps `AGENTS.md` and `CLAUDE.md` in your repos in sync with your [CarryBrain](https://carrybrain.com), so agents that read those files (Codex, Cursor, Claude Code, and others) see the same facts as the agents connected over MCP.

It works the same against the hosted brain (`https://app.carrybrain.com`) and a self-hosted server. It's a small client: one file, no runtime dependencies, Node 22 or newer.

## Quick start

1. In CarryBrain, add an agent and copy its token.
2. Sign in once per machine:

   ```sh
   npx @carrybrain/cli login --url https://app.carrybrain.com --token <agent token>
   ```

   The token is checked against the server, then saved in `~/.config/carrybrain/config.json` (readable only by you). It never goes into the repo.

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
| `carrybrain login --url URL --token T` | Checks the token and saves it for that server. |
| `carrybrain sync` | Writes the block into `AGENTS.md` and `CLAUDE.md` at the repo root. |
| `carrybrain sync --watch [--interval S]` | Keeps the block current. Polls every 30 seconds (minimum 5) and only rewrites on change. |
| `carrybrain sync --pull` | Saves lines you typed inside the block to CarryBrain (with the normal save checks), then rewrites the block. |
| `carrybrain sync --check` | Writes nothing. Exits 1 if the block is out of date, for CI. |
| `carrybrain import-skills <path>` | Sends `SKILL.md` files (`<path>/SKILL.md`, `<path>/*/SKILL.md` or one file) to CarryBrain. Each one waits for your OK on the Brain page, because an agent token can't prove you ran the command. To import without the wait, use More → Import in the web UI. |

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
