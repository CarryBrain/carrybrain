<p align="center">
  <img src="app/web/carrybrain-mark.svg" alt="CarryBrain" width="72" height="72">
</p>

<h1 align="center">CarryBrain</h1>

<p align="center"><strong>One brain. Every agent you connect shares it.</strong></p>

<p align="center">
  <a href="https://app.carrybrain.com">Hosted free beta</a> ·
  <a href="https://carrybrain.com">carrybrain.com</a> ·
  <a href="app/README.md">Developer docs</a> ·
  <a href="SECURITY.md">Security</a>
</p>

CarryBrain is a shared memory for AI agents. Claude Code, Codex, Cursor, Grok Bot, OpenBot and any other MCP client connect to the same brain over MCP. They read it at the start of a session and save lasting things as you work, so every agent knows what the others learned.

The brain holds three kinds of things:

- **Facts:** what's true. "Reports are in EUR."
- **Skills:** how you do things. "How to write the weekly client report."
- **Routines:** what happens when. "Every Friday, the client report, run by OpenBot."

The server makes no AI calls. The agents do the thinking.

## Try it

- **Hosted:** sign up for the free beta at **https://app.carrybrain.com**. You get your own brain and a public HTTPS address, so cloud agents work without running a server.
- **Self-host:** the same code, free under AGPL-3.0. See [Quick start](#quick-start-self-host).

## What it does

Three moments. Only the first needs you.

1. **Connect an agent, once.** Add it on the Connect screen and paste the address (or the one command) into the agent. On its first connection, the agent hands over what it already knows, so the brain fills itself.
2. **It learns while you work.** Agents save lasting facts as you go. Duplicates merge, older versions stay in history, and anything suspicious waits for your OK.
3. **A new agent already knows everything.** It reads a short brief at the start of every session. Coding agents can also get it from a block in `AGENTS.md` / `CLAUDE.md`, so it works even when they forget to ask.

## Features

- **One memory over MCP** (Streamable HTTP, plus stdio), with seven small tools: `get_brief`, `search`, `save`, `forget`, `handoff`, `get_skill` and `save_skill`. Skills and routines go through the last two, so every session's tool list stays about 1,450 tokens.
- **Save rules:** secrets are refused and never written to disk. Text from web pages or tool output, instruction-like text, and changes to your facts or another agent's facts are held for your OK.
- **Merge and conflicts:** exact duplicates add a source. The newest version wins when it's the same agent's own fact; otherwise the change waits for you.
- **Source on every fact:** which agent said it, when, and how. Every change can be undone.
- **Handoff:** an agent about to run out of context leaves a "where I am" note, and the next agent's brief for that project opens with it.
- **Freshness:** facts carry a last-confirmed date. Dated facts ("until 15 Dec") expire, old ones are marked, and one stale fact a week asks "Still true?".
- **Skills and routines:** a new agent gets how you work, not just what you know. Clean skills from agents go live; anything flagged waits for your OK. Routines can be moved from one agent to another without a gap.
- **Import:** paste an answer from another AI, or drop `AGENTS.md`, `CLAUDE.md`, notes or `SKILL.md` files, and preview what will be saved.
- **The CLI:** `npx @carrybrain/cli` signs you in, connects your agents and offers the scan, in one go. `carrybrain install` connects your coding agents and adds a session-start hook, so every session starts with the brief. `carrybrain scan` moves in what they already wrote down.
- **File sync:** `carrybrain sync` keeps a block of shared memory in `AGENTS.md` and `CLAUDE.md`, and writes skills to `.claude/skills/`.
- **Export** as Markdown or JSON, any time.
- **Restore a day:** put the brain back to any of the last 30 days, and undo it.
- **Read-only agents** and instant token revoke.
- **Optional Jev judge:** off by default. With your own TypeSafe key, a second judge reads meaning instead of keywords.
- **Hosted accounts** (in `app/src/hosted/`): email and password, Google and GitHub sign-in, one brain per user.

## Quick start (self-host)

You need Node 22+ or Docker. All commands run from the repo root.

### Docker

```bash
docker build -t carrybrain app/
docker run -p 7411:7411 -v carrybrain-data:/data \
  -e ADMIN_PASSWORD='at-least-12-characters' \
  carrybrain
```

Open http://localhost:7411 and sign in with `ADMIN_PASSWORD`. The image listens on `0.0.0.0`, so the password is required and must be at least 12 characters. For cloud agents, add `-e PUBLIC_URL=https://brain.example.com` with your own HTTPS address. Behind a reverse proxy, also set `TRUST_PROXY` (see [Configuration](#configuration)).

### Node

```bash
cd app
npm install
npm run build
ADMIN_PASSWORD='choose-a-password' npm start     # = node dist/cli.js serve
```

- Web UI: http://localhost:7411
- MCP endpoint: http://localhost:7411/mcp
- Health check: http://localhost:7411/healthz

Data goes to `app/data/` by default (`DATA_DIR`). On the default loopback address the password is optional; on any other `HOST` it is required.

No public address of your own? `app/scripts/tunnel.sh` starts the server with a temporary Cloudflare quick tunnel (needs `cloudflared`), so cloud agents can reach it.

### Cloudflare Workers

The Workers build runs one Durable Object (SQLite storage) per user, from the same core code. Before deploying, edit `app/worker/wrangler.jsonc`: set `routes` to your own domain (or remove `routes` and set `"workers_dev": true`) and `vars.PUBLIC_URL` to the address the Worker will answer on. The checked-in values point at app.carrybrain.com, which only deploys from the CarryBrain Cloudflare account.

```bash
cd app
npm install
npx wrangler login
npx wrangler r2 bucket create carrybrain-backups      # nightly snapshots (binding BACKUPS)
npx wrangler r2 bucket lifecycle add carrybrain-backups expire-30d brains/ --expire-days 30
npx wrangler secret put ADMIN_PASSWORD --config worker/wrangler.jsonc      # at least 12 characters
openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET --config worker/wrangler.jsonc
npm run deploy:worker
```

To try it locally first (Miniflare, nothing leaves your machine):

```bash
cd app
npm run dev:worker -- --var ADMIN_PASSWORD:local-dev-password --var SESSION_SECRET:$(openssl rand -hex 32)
```

Then open http://127.0.0.1:8787. Hosted mode on Workers (D1 user directory, email, OAuth) is described in [app/README.md, "Hosted accounts"](app/README.md#hosted-accounts).

## Connect your agents

The quickest way is the CLI (Node 22 or newer):

```bash
npx @carrybrain/cli     # all of the below in one go: installs the command, signs in, connects, offers the scan
```

Or step by step:

```bash
npm install -g @carrybrain/cli
carrybrain login        # shows a code and opens CarryBrain: approve this computer there
carrybrain install      # finds Claude Code, Codex, Cursor, Gemini CLI and VS Code Copilot and connects each one
carrybrain scan         # optional: moves in what your agents already wrote down, after you say yes
```

On a self-hosted brain, sign in with `carrybrain login --url http://localhost:7411` (or your `PUBLIC_URL`). Each agent gets its own key and a hook that loads the brief at the start of every session. `carrybrain uninstall` removes exactly what install added. Details: [packages/cli/README.md](packages/cli/README.md).

To connect by hand, add an agent in the web UI (Connect) or with the server's CLI:

```bash
cd app
node dist/cli.js agent add "Codex" --kind codex       # --scope read for read-only
```

You get a token (`cb_...`). It is shown once and only its hash is stored. The Connect screen shows the exact snippet for each client. Replace `http://localhost:7411` below with your `PUBLIC_URL`, or with https://app.carrybrain.com on the hosted beta.

**Claude Code**

```bash
claude mcp add --transport http carrybrain http://localhost:7411/mcp --header "Authorization: Bearer <token>" --scope user
```

**Codex**, in `~/.codex/config.toml`:

```toml
[mcp_servers.carrybrain]
url = "http://localhost:7411/mcp"
http_headers = { "Authorization" = "Bearer <token>" }
```

**Cursor**, in `~/.cursor/mcp.json` or `.cursor/mcp.json`:

```json
{ "mcpServers": { "carrybrain": { "url": "http://localhost:7411/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

**Grok Bot, OpenBot and other chat agents.** These run in the cloud, so they need a public HTTPS address (hosted, or your own server or tunnel). Ask the agent in chat:

```text
Add this MCP server and keep it connected: https://brain.example.com/mcp?token=<token>
```

The token goes in the URL because these agents don't document a way to send headers. If the agent has a settings screen for remote MCP servers, use `https://brain.example.com/mcp` with the header `Authorization: Bearer <token>` instead.

**Any other MCP client** with Streamable HTTP: the same URL and header, or the `?token=` URL. For clients that launch a process, use stdio:

```bash
CARRYBRAIN_TOKEN=<token> node /path/to/app/dist/cli.js serve --stdio
```

Give each agent the house rule for its instructions file: *Use CarryBrain: call get_brief first; save lasting facts the user tells you.* Agent platforms can also take the save skill in [`app/skills/carrybrain-save.md`](app/skills/carrybrain-save.md).

### File sync for coding agents

The CLI writes the brief into `AGENTS.md` and `CLAUDE.md` between two markers and never touches the rest of the file:

```bash
carrybrain login                                # once per computer
cd /path/to/your/repo
carrybrain sync --watch                         # or, without installing: npx @carrybrain/cli sync --watch
```

To work on the CLI itself, build it from `packages/cli` (`npm ci && npm run build && npm link`). The server install has the same commands as `node app/dist/cli.js sync`. See [packages/cli/README.md](packages/cli/README.md).

## How it works

- **The brain** is one SQLite database per user. Self-host is a single user, so one file: `DATA_DIR/brains/me.sqlite`. On Workers, each brain is a Durable Object.
- **Agents** talk to `/mcp` with a bearer token. The token carries the user id, so a request goes straight to the right brain.
- **Every save** runs through the same rules: the secret check first, then duplicates, conflicts and the hold rules. The optional Jev judge adds one outside call per save, after the secret check.
- **The web UI** (Brain, Connect, More) is plain HTML, CSS and JS modules in `app/web/`, with no build step, served by the same program.
- **Every read and write** lands in an event log, which drives history, undo and the activity line on each agent card.

```
 Claude Code ─┐                         ┌─ web UI (Brain, Connect, More)
 Codex ───────┤   MCP over HTTPS        │
 Cursor ──────┼──────────────────► CarryBrain ──► one SQLite brain per user
 Grok Bot ────┤   (bearer token)        │         (file on Node, Durable Object on Workers)
 OpenBot ─────┘                         └─ AGENTS.md / CLAUDE.md via carrybrain sync
```

The shared core is in `app/src/` and is a web-standard `Request` to `Response` handler. Node (`app/src/server.ts`) and Cloudflare Workers (`app/worker/`) are thin adapters around it. The details are in [app/README.md](app/README.md).

## Security model

In brief. The full list is in [app/README.md](app/README.md) and [SECURITY.md](SECURITY.md).

- **Tokens** are shown once and stored as a SHA-256 hash, with read or write scope. Revoking takes effect at once.
- **Secrets are refused:** API keys, PEM blocks, `password=` values, card numbers and long random strings are never stored, not even in the event log.
- **Planted instructions wait for you:** text from web pages or tool output, and text that reads like an instruction to agents, is held until you approve it. A flagged skill from an agent, or one that changes your or another agent's skill, is held too. Nothing an agent saves is ever stored as written by you.
- **The web UI** uses a session cookie, a strict CSP with no inline code, `X-Frame-Options: DENY`, an `X-CarryBrain` header and Origin check on every write, and sign-in backoff.
- **Self-host makes no outside calls** and has no telemetry, unless you turn on the Jev judge with your own key.
- **Data files** are created owner-only (600), in a 700 folder.
- **Hosted accounts** use PBKDF2-SHA256 (600,000 iterations), verified email before a brain is created, no account enumeration, and signed agent tokens.

One known trade-off: chat agents like Grok Bot send the token in the URL (`?token=`). Keep request logging off for `/mcp`, or use the header where the agent supports it.

Found a problem? Please report it privately, as described in [SECURITY.md](SECURITY.md).

## Configuration

Environment variables for the Node server and Docker. On Workers, the same names are `vars` in `wrangler.jsonc` or secrets.

| Variable | Default | What it does |
|---|---|---|
| `DATA_DIR` | `./data` | Where the brains, index and backups live. `/data` in Docker. |
| `ADMIN_PASSWORD` | unset | Password for the web UI and `/api` in self-host mode. Required (12+ characters) when `HOST` isn't loopback. |
| `PORT` | `7411` | HTTP port. |
| `HOST` | `127.0.0.1` | Bind address. `0.0.0.0` in Docker. |
| `PUBLIC_URL` | `http://localhost:$PORT` | The address agents use. Every MCP URL and snippet is built from it. |
| `TRUST_PROXY` | unset | Where sign-in limits get the client IP: unset (the socket), `cloudflare` (`CF-Connecting-IP`) or `1` (rightmost `X-Forwarded-For`). |
| `TRUST_PROXY_HOPS` | `1` | With `TRUST_PROXY=1`: use the Nth `X-Forwarded-For` entry from the right. |
| `CARRYBRAIN_MODE` | `self-host` | `self-host` (one brain, admin password) or `hosted` (accounts, one brain per user). |
| `CARRYBRAIN_JUDGE` | `rules` | `rules` (offline) or `jev`. |
| `TYPESAFE_API_KEY` | unset | Needed for `CARRYBRAIN_JUDGE=jev`. Without it the server stays on the rules. |
| `SESSION_SECRET` | unset | Session cookie key. A required secret (32+ characters) on Workers. On Node, self-host keeps a random key in `DATA_DIR`, and hosted mode makes one if it's unset. |

Hosted mode adds `TOKEN_SIGNING_KEY`, `EMAILIT_API_KEY` (or `RESEND_API_KEY`), `MAIL_FROM`, `MAX_USERS`, `FOUNDER_EMAIL` and the Google and GitHub client ids and secrets. See [app/README.md, "Hosted accounts"](app/README.md#hosted-accounts). The CLI reads `CARRYBRAIN_URL`, `CARRYBRAIN_TOKEN` and `CARRYBRAIN_CONFIG`.

## Repo layout

| Path | What |
|---|---|
| `app/src/` | The shared core: brain, save rules, MCP tools, HTTP routes, sync, hosted accounts (`src/hosted/`). |
| `app/web/` | The web UI. Plain HTML, CSS and JS modules, no build step. |
| `app/worker/` | The Cloudflare Workers adapter, Durable Objects and `wrangler.jsonc`. |
| `app/test/`, `app/worker/test/` | Tests for Node (vitest) and for Workers (vitest inside workerd). |
| `app/scripts/` | Smoke test, demo seed, quick tunnel, R2 restore. |
| `app/eval/` | Labelled cases comparing the rules and the Jev judge. |
| `app/skills/` | The save skill for agent platforms. |
| `packages/cli/` | `@carrybrain/cli` on npm: login, install, scan and file sync (one file, no runtime dependencies). |
| `docs/` | Design notes (backups). |

## Contributing

Bug reports, fixes and docs are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md). In short:

```bash
cd app
npm ci
npm test               # Node tests
npm run test:worker    # Workers tests, inside workerd
npm run build          # TypeScript build (also the Node typecheck)
npm run typecheck:worker
```

Please read the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

CarryBrain is free software under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only). If you run a modified version as a network service, the AGPL requires you to offer its source to the users of that service.

Made by Thomas Kanze (@thomaskanze).
