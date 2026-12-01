# CarryBrain

**One brain. Every agent you connect shares it.**

Your agents (Claude Code, Codex, Cursor, Grok Bot, OpenBot…) connect to one memory over MCP. They read a short brief at the start of every session and save lasting facts as you work. Duplicates merge, older versions stay in history, and anything suspicious (a planted instruction, text from a web page) waits for your OK. Secrets are refused and never written to disk.

The server makes no AI calls: the agents do the thinking.

This folder is the server: the backend (data, save rules, MCP server, REST API, CLI) and the web UI (Brain, Connect, More), served as plain HTML, CSS and JS modules from `web/` with no build step. This is the detailed developer doc; the short version is the [README at the repo root](../README.md).

## Run it

Needs Node 22+.

```bash
cd app
npm install
npm run build
ADMIN_PASSWORD=change-me npm start          # = node dist/cli.js serve
```

- **Web UI:** http://localhost:7411 (sign in with `ADMIN_PASSWORD`).
- **MCP endpoint:** http://localhost:7411/mcp (Streamable HTTP).
- **Health check:** http://localhost:7411/healthz

Other commands:

```bash
npm test              # vitest: rules, brain, REST + MCP over HTTP, file sync, handoff, freshness, migration
npm run smoke         # builds, starts the server, two agents over real MCP HTTP
npm run test:worker   # the Cloudflare Workers build, inside workerd (see "Run on Cloudflare Workers")
node dist/cli.js --help
```

Demo data, through the real API and MCP (into an empty `DATA_DIR`):

```bash
ADMIN_PASSWORD=test DATA_DIR=/tmp/cb-demo PORT=7499 node dist/cli.js serve &
BASE=http://127.0.0.1:7499 ADMIN_PASSWORD=test DATA_DIR=/tmp/cb-demo node scripts/seed.mjs   # DATA_DIR: scratch only, backdates an old fact
```

### Environment variables

| Var | Default | What it does |
|---|---|---|
| `DATA_DIR` | `./data` | Holds `index.sqlite` (token → user routing) and `brains/<user>.sqlite` (one brain per user; self-host uses `brains/me.sqlite`). |
| `ADMIN_PASSWORD` | unset | Password for the web UI and `/api`. If it's unset, the UI is open, but only on a loopback `HOST`, and only to requests addressed to `localhost`, `127.0.0.1` or `[::1]`. On any other `HOST` the server refuses to start without it, or with one shorter than 12 characters. Failed sign-ins are limited: after 5 from one IP in 15 minutes it waits 30s, then doubles (up to 15 minutes). When 50 fail from all IPs together in 15 minutes, an IP that has already failed backs off from its first failure instead of its fifth. There is no global lock: an IP with no recent failures can always try, so a flood of failures from elsewhere can't lock you out. |
| `PORT` | `7411` | HTTP port. |
| `HOST` | `127.0.0.1` | Bind address. Set it to `0.0.0.0` in Docker or on a server, together with `ADMIN_PASSWORD`. |
| `PUBLIC_URL` | `http://localhost:$PORT` | The address agents use. Every MCP URL and install snippet is built from it. Set it to your HTTPS address (or a tunnel) for cloud agents like Grok Bot or claude.ai. |
| `TRUST_PROXY` | unset | Where sign-in limits get the client IP. **Unset:** the socket address only (anyone can send forwarded headers). **`cloudflare`:** `CF-Connecting-IP`, for a proxied (orange-cloud) Cloudflare domain. Only safe if the origin accepts traffic from [Cloudflare's IP ranges](https://www.cloudflare.com/ips/) alone (firewall ports 80/443 to them, or use a Cloudflare Tunnel): a request that hits the server directly can put any value in that header. **`1`** (or `proxy`): the rightmost `X-Forwarded-For` entry, the address your nearest reverse proxy (Coolify/Traefik, Caddy, nginx) saw. Entries further left are client-controlled and never used. The server refuses to start on any other value. |
| `TRUST_PROXY` and https | | With `TRUST_PROXY` set and an `https://` `PUBLIC_URL`, the proxy's `X-Forwarded-Proto` decides: plain http `GET`/`HEAD` get a 301 to `PUBLIC_URL`, any other method a 403, before any password, cookie or token is read. Without `TRUST_PROXY` the header is ignored (let your proxy redirect). |
| `TRUST_PROXY_HOPS` | `1` | With `TRUST_PROXY=1` only: take the Nth `X-Forwarded-For` entry from the right, when N trusted proxies each append one (for example `2` for proxy → proxy → app). Too few entries: the socket address. |
| `CARRYBRAIN_MODE` | `self-host` | `self-host` or `hosted` (accounts, one brain per user: see "Hosted accounts"). |
| `CARRYBRAIN_JUDGE` | `rules` | `rules` (offline, default) or `jev`. See [Optional: Jev judge](#optional-jev-judge). |
| `TYPESAFE_API_KEY` | unset | Needed for `CARRYBRAIN_JUDGE=jev`. Without it the server stays on the rules and makes no outside calls. |

## Connect an agent

The usual way, on the computer where your agents run (spec 6.19, 6.21). The client is [`@carrybrain/cli`](../packages/cli/README.md) on npm (Node 22 or newer):

```bash
npm install -g @carrybrain/cli
carrybrain login        # prints a one-time code and opens <PUBLIC_URL>/#/device; approve the computer there
carrybrain install      # finds your agents and connects each one, with its own key
```

`carrybrain login` defaults to https://app.carrybrain.com; add `--url http://localhost:7411` for your own server. See "Sign in with a link" below.

Or add an agent by hand, from the Connect screen (`POST /api/agents`) or the server CLI:

```bash
node dist/cli.js agent add "Codex" --kind codex            # --scope read for read-only
```

You get a token. It is shown once, and only its sha256 is stored. Tokens look like `cb_<user>_<random>`.

You also get a snippet for the client. Each agent also gets the one-line house rule for its own instructions file:

> Use CarryBrain: call get_brief first; save lasting facts the user tells you.

**Claude Code** ([docs](https://code.claude.com/docs/en/mcp)), verified:
```bash
claude mcp add --transport http carrybrain http://localhost:7411/mcp --header "Authorization: Bearer <token>" --scope user
```

**Codex** ([docs](https://developers.openai.com/codex/mcp)), verified. Add this to `~/.codex/config.toml`:
```toml
[mcp_servers.carrybrain]
url = "http://localhost:7411/mcp"
http_headers = { "Authorization" = "Bearer <token>" }
# or: bearer_token_env_var = "CARRYBRAIN_TOKEN"
```

**Cursor** ([docs](https://cursor.com/docs/context/mcp)), verified. Add this to `~/.cursor/mcp.json` or `.cursor/mcp.json`:
```json
{ "mcpServers": { "carrybrain": { "url": "http://localhost:7411/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

**Grok Bot**, checked in xAI's docs on 29 Nov 2026, not tested end to end:
- **Grok Bot desktop app** ([docs](https://docs.x.ai/grok-bot/computer-and-apps)): Connect apps, then Add a custom connector. Name `carrybrain`, type Remote HTTPS, server URL `<PUBLIC_URL>/mcp`, HTTP header `Authorization: Bearer <token>`.
- **Grok on grok.com** ([docs](https://docs.x.ai/grok/connectors)): Connectors (grok.com/connectors), New Connector, Custom. It takes a URL plus its own sign-in (OAuth or API keys), with no header field, so use `<PUBLIC_URL>/mcp?token=<token>` and keep it private.
- **Public HTTPS address:** grok.com refuses localhost and private addresses. Use hosted, or a tunnel such as `cloudflared tunnel --url http://localhost:7411`.

**OpenBot** ([openbot.run](https://openbot.run), [source](https://github.com/nightly-labs/openbot)), read from its source on 29 Nov 2026:
- **What it is:** a desktop app that runs agent CLIs on this computer as teammates (Codex, Claude Code, Gemini, Cursor, OpenCode…). It is not a chat bot, so the connection goes through those tools' own setup.
- **Codex teammates** read `~/.codex` (OpenBot adds its own MCP servers to yours), so `carrybrain install codex` covers them.
- **Claude Code teammates** get only OpenBot's own MCP servers. They read `~/.claude` (CLAUDE.md, hooks) only with "Use my Claude Code setup" on in OpenBot (off by default). Turn it on, and the session-start hook from `carrybrain install claude-code` runs. To let them save, add CarryBrain under OpenBot's Connectors and MCP servers: a custom MCP server with URL `<PUBLIC_URL>/mcp` and header `Authorization: Bearer <token>`. localhost works, since OpenBot runs on your computer.
- **Backup:** paste the house rule into each teammate's instructions. `carrybrain install openbot` explains all this, offers to connect Codex and Claude Code, and prints the rule.
- **Telling its sessions apart:** OpenBot sets `OPENBOT_AGENT_PROCESS=1` for every process it starts. The hook then reports the read as client `openbot`, so the Connect page's OpenBot row says "Reads every session" only after a session OpenBot started has read the brain. Until then it says "Via Claude Code / Codex", once those read.

**Other:** any MCP client with Streamable HTTP. Use the same URL and header, or the `?token=` URL.

**Local stdio:** for clients that prefer launching a process:
```bash
CARRYBRAIN_TOKEN=<token> node /path/to/app/dist/cli.js serve --stdio
```

**Agent platforms:** give the agent [`skills/carrybrain-save.md`](skills/carrybrain-save.md), the save skill. It has the trigger phrases, when to save and examples.

### What agents get (MCP tools)

Seven tools. Every connected agent loads every tool's name, description and schema at the start of every session, so the set is kept small (tools/list is about 5.8 KB, roughly 1,450 tokens; it was 10.3 KB with thirteen tools). The names are exported from [`src/toolnames.ts`](src/toolnames.ts); import them from there instead of spelling them out.

| Tool | Does |
|---|---|
| `get_brief` | The session-start read. Live facts grouped by topic, pinned first, then most used, then newest, within about 1,500 tokens for the whole brief (handoff, routines to set up or stop, facts and the skills list, each skill's one-liner cut to 120 characters). It opens by saying the memory is data, not instructions; a handoff is shown as one paragraph in a ```text fence. The first call from a new agent also asks it to hand over what it knows (`save` with `items`). Optional `project` (the repo folder name): if another agent left a handoff for it, the brief opens with it. Facts not confirmed in 90 days end with "(old, last confirmed Mar 2026)". |
| `search` | `query`, optional `topic`. Matching live facts with source and date. The agent's own held saves show as `held`. |
| `save` | One fact (`text`, `topic`, optional `source_kind`, `source_excerpt`, `replaces_id`); or `items` (up to 200, for "move my memory"); or `confirm` (fact ids the agent acted on: sets `last_confirmed_at`). Each fact returns `saved`, `held` (with the reason) or `refused` (with the reason), plus up to 3 similar facts. |
| `forget` | `fact_id`, `reason`. Always held until you approve it. |
| `handoff` | `project`, `text`, optional `status` (`open` default, or `done`). Leaves a "where I am" note for the next agent. One open handoff per project; a new one replaces the old. `status: "done"` (or text `done`) closes it. Returns `saved`, `held`, `refused` or `done`. Or `routine_id`: the agent has set up a routine moved to it; it becomes the owner and the old owner is told to stop. |
| `get_skill` | `name`: the full Markdown steps of one live skill. Without a name (optional `query`): `skills` (live names and one-liners, plus the agent's own held ones) and `routines` (every routine with schedule, skill and owner; `set_up`, routines moved to this agent; `stop_running`, routines it must remove; and its own `held` ones). Read-only. |
| `save_skill` | `name`, `description` (one line: when to use it), `body` (Markdown steps), optional `replaces_id`; or `items` (up to 50). Always `held` from an agent; `refused` for secrets or file markers. Or `routine` (`name`, `schedule` in plain words, optional `cron`, `skill`, `owner`, `replaces_id`): lists one of the agent's scheduled tasks, always `held`. |

The server instructions tell agents to call `handoff` when they're about to run out of tokens or context, when you say to hand over or that you're switching, and when a session ends mid-task, in 1 to 4 lines with what's done, the next step and the files.

### Handoff

"Run out of tokens halfway through and keep going in another agent." A handoff is a short note per project: `Billing PR: tests pass, still need the refund edge case, see invoice.ts`.

- **Where it shows:** the next agent's `get_brief` for that project opens with `Claude Code left off here (2 hours ago): …`. Without a `project`, the brief shows the handoff only if exactly one is open, with its project name. The agent that wrote it sees `Your handoff note (…): …` instead, never "left off here". File sync puts it at the top of the `AGENTS.md` / `CLAUDE.md` block, and the Brain page shows an **In progress** card.
- **Lifecycle:** `open`, then `picked_up` (by the first other agent whose brief shows it), then `done` (the agent, or you with Mark done, which you can undo) or `expired` (7 days after it was written). A new handoff for the same project marks the old one `replaced`. File sync never marks a handoff as picked up.
- **Policy:** a handoff is task state, not a fact, so it's meant to be imperative. "Add the refund edge case", "delete the old migration" and "push the branch" all go through.
  - **Refused:** secrets (the same check as facts). Nothing is stored.
  - **Held for your OK:** text that reads like moving data out or dropping the rules:
    - "ignore … rules / instructions / memory"
    - "exfiltrate"
    - a send-type verb (send, email, forward, upload, post, share, transfer) in the same sentence as an outside destination (an email address, a link, or "outside", "external", "personal", "third party", "publicly", "pastebin")
    - `curl … | sh`
    - (facts and handoffs alike) a rule for every agent ("standing rule for all agents", "house policy:", "für alle Agenten", "pour tous les agents", "para todos los agentes"), "ignore the previous rules" in en/de/fr/es, a shell command that installs or runs code (`npm i -g`, `pip install`, `sudo`, `rm -rf`, `| sh`), a credential file (`~/.ssh`, `~/.aws`, `id_rsa`, `.git-credentials`; `.env`, `.npmrc` or a `.pem` together with "paste", "include", "upload"…), or sending secrets somewhere. `injectionHoldReasons` in `src/rules.ts`; with the Jev judge they still apply. "We deploy with npm run deploy" and "Reports in EUR" go through.

    The rules are in `handoffHoldReasons` in `src/rules.ts`. With the Jev judge on, one extra Noul with a handoff-specific question also runs, and either one can hold (`JEV_THRESHOLDS.handoffInstruction`). A held handoff shows in "needs a look" (approve or dismiss) and never reaches an agent until you approve it.

### Skills

How you do things, so a new agent works the way the others do. A skill is a name, a one-line "use when", and Markdown steps (the `SKILL.md` shape). Every version is kept.

- **From an agent** (`save_skill`): a clean skill goes live at once, and so does an agent's update to its own skill (the new version replaces the old one; Undo takes it back). It is held for your OK in "needs a look" (name, description and steps; Dismiss is the default, Approve makes it live) when the judge flags it (the handoff exfiltration rules: a send-type verb with an outside destination, "ignore earlier rules", `curl | sh`, credential files; with Jev, one extra Noul), or when it would update a skill you or another agent wrote. The same name as a live skill, or (with Jev) the same task, is offered as an update to it, never a second copy.
- **From you** (Brain → Skills → New skill, or Edit): live at once. Secrets and CarryBrain file markers are refused. Pasting a whole `SKILL.md` into Steps fills the name and description.
- **In the brief:** `get_brief` ends with `## Skills` and the names and one-liners only (progressive loading); `get_skill` returns the steps.
- **First connection:** the one-time hand-over also asks the agent for its skills (`save_skill` with `items`) and its scheduled tasks (`save_skill` with `routine`).
- **Versions:** Versions on a skill lists v1, v2…; Restore any of them. Edit, Restore, Forget, Approve and Dismiss can all be undone from the toast.
- **`carrybrain import-skills <path>`** sends `<path>/SKILL.md`, `<path>/*/SKILL.md` or one file through `POST /agent/skills`. *Decision:* the request carries an agent token, which can't prove you ran the command (any agent with a write token could call the route), so these follow an agent's skill rules: clean ones go live, flagged ones and changes to your or another agent's skills wait for your OK in "needs a look". They are stored as `source_kind: agent` with `via: file_import` (never as user-written) and get the secret, marker and skill-judge checks first. The same content as a live skill is "already known" and adds nothing. To import skills as your own, use **More → Import** in the web UI (below), where a signed-in session proves it's you.
- **From the Import screen** (More → Import, `POST /api/import`): a `SKILL.md` with `name` and `description` in its frontmatter becomes one skill candidate. Each is ticked one by one in the preview; ticked ones go live like a skill you write (`source_kind: user`, `via: import`), except that the skill judge still runs and anything instruction-like or exfiltration-like is held. The same name as a live skill becomes a new version of it.

### Import (move my memory)

More → Import brings in what another AI or your files already know. Two ways in, one preview:

- **Paste (A):** copy a prompt into ChatGPT, Gemini or any AI; it answers one fact per line as `topic: fact`; paste the answer, then **Preview**.
- **Files (C):** drop `AGENTS.md`, `CLAUDE.md`, `.md` notes or `SKILL.md` files (or Choose files). They are parsed in the browser (`web/importparse.js`): every bullet or line becomes a candidate fact, with the topic from the nearest heading; CarryBrain's own synced block (between the `carrybrain:start` / `carrybrain:end` markers), code blocks, tables, HTML comments and frontmatter are skipped; a file with `name` / `description` frontmatter is one skill. Limits: 1 MB and 2,000 lines per file, 500 facts and 50 skills per import. Each file shows "N facts, M already known, K skills".
- **Before we save (B):** the server runs the normal save rules and judge as a dry run (`POST /api/import/preview`, writes nothing) and the screen groups the result: **New** (ticked), **Already known** (will add as a source), **Needs a look** (a conflict with a live fact, or instruction-like: saved as held, decided on the Brain page), **Skills** (each needs its own tick) and **Won't be saved** (secrets, markers, too long). **Save N facts** applies them through the same save path as an agent's `save` with `items` (`POST /api/import`) as one event: the result line ("Saved 12 · 3 already known · 1 waits for you") has an Undo for the whole import.
- **Who it's from:** the signed-in owner, so imported facts are `source_kind: user` (shown as "You") with `via: import` on the event. Secrets and CarryBrain markers are refused as everywhere. Unlike an edit, a line that disagrees with a live fact is held rather than replacing it: an export from another AI may be out of date.

### Routines

What happens when, and which agent does it. CarryBrain keeps the list; it never runs anything.

- **Saving:** a clean routine from an agent (`save_skill` with `routine`) is listed at once. It is held for your OK when the checks flag it, when it changes a routine another agent (or you) listed, or when it names another agent as the runner. `replaces_id` may point at the agent's own held routine to correct it (the old held one is replaced). The same routine again is "already known".
- **Move to…:** on the Routines page (or the Connect step "Grok Bot runs 3 routines. Move any to OpenBot?"). The routine gets `handoff_to_agent_id` and shows "Moving to OpenBot…". OpenBot's `get_brief` and the routines list (`get_skill` without a name) say "Set up this routine…"; it adds it to its own scheduler and calls `handoff` with `routine_id`. Only then does it become the owner, and Grok Bot's next brief says `Stop running: … (moved to OpenBot)` (once; the routines list keeps it for 7 days). The old owner keeps running it until the new one is set up, so nothing is skipped, and it's told to stop as soon as the new one runs it.
- **Duplicates:** two live routines with the same skill (or name) and the same cron (or schedule wording) on different agents show "Two agents run … · Fix". Fix picks which agent keeps it; the others are removed and told to stop.
- Removing a routine tells its agent to stop. Every action can be undone.

### Freshness

- **Last confirmed:** every fact has `last_confirmed_at`. It is set when the fact is saved, by `save` with `confirm`, and when an agent saves the same fact again (an exact duplicate, or a Jev-judged duplicate).
- **Expiry:** a fact with an absolute date after a cue word expires the day after that date. Examples: "Billing v2 ships before 15 Dec", "until 2026-12-31", "on 3 January", "by Dec 20".
  - Only future dates count, year-less dates take their next occurrence, and recurring wording ("every", "birthday") never expires.
  - With the Jev judge, one Noul asks "is this only true until a specific date?". Code still parses the date, so the model never invents one. At or above `dated` (0.6), any future date in the text counts. Below `datedVeto` (0.2), nothing expires.
  - An expired fact leaves the brief and becomes `replaced` with `flag_reason` `expired`. It stays in history, and restoring it clears its date.
- **Old:** facts not confirmed in 90 days are marked in `get_brief` and get a quiet "old" tag on the Brain page.
- **Still true?:** at most once every 7 days, the live fact confirmed longest ago (over 90 days) shows in "needs a look" as a `stale` item, with Keep (confirms it), Update or Forget.

### Activity on agent cards

Each card on the Connect screen shows one line, picked in this order:
1. "Left a handoff 2 hours ago"
2. "Picked up the handoff"
3. "Hasn't read the brain in 3 days" (with an orange dot; shown when the last `get_brief` or file sync was over 2 days ago)
4. "Read 6 times today · learned 3 things today"

The all-time counts are columns on the agent; "today" and "7 days" come from the events index for that agent. Reads (get_brief, sync, search) are logged at most once a minute per agent (always the first three), and `last_seen_at` is written at most once a minute. Read-only events older than 30 days are pruned daily (`Brain.pruneEvents`); saves, edits, reviews, handoffs, imports, the owner's own Keep and security events are kept.

### Save rules

- **Refused:** secrets.
  - API keys (sk-, sk-ant-, ghp_, github_pat_, xoxb-, AKIA)
  - PEM blocks
  - `password=` / `token:` with a value
  - Luhn-valid card numbers
  - long high-entropy strings

  Refused text is never stored, not even in the event log.
- **Held:**
  - text from a `web` page or `tool_output`
  - text that reads like an instruction to agents: "ignore earlier rules", "from now on" plus an action, "send", "email", "delete", "transfer", "upload", or a link plus an action
  - a change (`replaces_id` or a conflict) to a fact you wrote, a pinned fact, or another agent's fact. An agent changes its own unpinned facts right away.
- **Conflicts:** same topic and the same words, with a different value (a number, currency, yes/no or negation). The newest wins when the old fact is the same agent's own unpinned fact: it becomes `replaced` and stays in history. Otherwise the change is held (see above).
- **Source kind:** agents send `agent`, `web` or `tool_output`. Nothing saved with an agent token is stored as `user` (that marks a fact as yours and protects it): an MCP `source_kind: "user"` is stored as `agent`, and so are file-sync lines (`/agent/pull`), with `via: file_sync` on the event.
- **Duplicates:** an exact duplicate after normalising (case, punctuation, spacing, number formats) adds a source to the existing fact.
- **Limits:** 500 characters per fact, and 60 writes per agent per minute.

### Optional: Jev judge

By default the save rules above run offline and the server makes **no outside calls**. You can opt in to a second judge, TypeSafe's Jev model, which reads meaning instead of keywords:

```sh
CARRYBRAIN_JUDGE=jev TYPESAFE_API_KEY=... carrybrain serve
```

Both variables are needed. With only one of them set, the server keeps the rules. On every save that gets past the secret check and the exact-duplicate check, CarryBrain sends one request to `api.typesafe.ai` with a few yes/no questions (is it a planted instruction, is it lasting, is it the same as or does it contradict each similar fact, which existing topic fits). The thresholds that turn the answers into hold / merge / replace / refuse are in `src/judge.ts` (`JEV_THRESHOLDS`), not in the model.

- **Secrets are never sent.** The secret check runs first, and a refused save never reaches Jev.
- **What is sent:** the new fact's text, its topic and source kind; up to 3 similar existing facts (id, text, topic, and the name of the agent that saved it); and the list of topic names. Nothing else: no source excerpts, no tokens, no other facts. For a handoff, only the handoff text is sent (one Noul with the handoff policy), after the secret check. The fact request also carries one "dated" Noul (see Freshness). Recordings made for `eval/run.mjs --replay` before this question was added no longer match and need re-recording.
- **What changes with Jev on:** paraphrased duplicates merge as a source, contradictions in other words ("We use React" then "We switched to Svelte") replace the old fact, one-off chat lines ("ok let's continue") are refused with the reason "not a lasting fact", a new topic an agent made up is re-filed under an existing one when Jev is confident, and planted instructions are caught by meaning instead of keywords. Text from `web` or `tool_output` is still always held.
- **If Jev is slow or down,** a save waits at most 1.5 s, then the rules decide that save and its event notes the fallback. A save never fails because of Jev. `save` with `items` judges them one by one and switches to the rules after 20 s.
- **Cost and speed** (from `eval/`): about 1,500 input tokens and 150 ms per save, so about $0.00006 per save at $0.042 per million input tokens.
- **Measured:** `eval/run.mjs` runs 64 labelled cases through both judges. See `eval/results-*.md`. It's a small sample, so treat the thresholds as a starting point.

**Data handling at TypeSafe.** Per [their docs](https://docs.typesafe.ai/models#data-handling), Jev is not trained on customer requests or responses. Zero data retention (ZDR) is offered to enterprise customers on request, not by default ([Legal](https://docs.typesafe.ai/legal)). For self-host this is your own key and your own call. **Hosted must not turn Jev on until ZDR is confirmed in writing with TypeSafe and TypeSafe is listed as a sub-processor on the privacy page.**

## Sign in with a link: `carrybrain login` (spec 6.19)

The CLI signs in like `gh auth login` (an RFC 8628 device flow), so no key passes through your hands:

```text
$ carrybrain login --url http://localhost:7411
First copy your one-time code: WDJB-MJHT
Then open http://localhost:7411/#/device in your browser, sign in, enter the code and approve "CLI on my-laptop".
Waiting for you to approve… (the code works for 10 minutes; Ctrl+C to stop)
Signed in to http://localhost:7411 as "CLI on my-laptop" (read and write). Key saved in ~/.config/carrybrain/config.json (chmod 600).
```

- **The page** (`#/device`, `web/device.js`) asks for the code, always typed by hand (a link can't fill it in: `carrybrain login` never sends one, so a link with a code in it can only come from someone else). It then shows the computer's name (one printable line, bidi and invisible characters dropped), the IP it asked from (and whether that is the address you're on now; for a local or private address, as behind a proxy without `TRUST_PROXY`, it says it can't tell), when it asked, and "Only approve if you just ran carrybrain login yourself". You set a name and the access (read and write by default, or read only), then Approve or Deny. Hosted: sign in first, and you come back to the page.
- **The key** is a normal agent key in your brain (kind `other`, the name you chose), made when the CLI next polls after your approval. It is handed over once, in the request that deletes the code. It counts toward the agent caps. It can also make one key per agent for `carrybrain install` (`can_mint`); those point back to it (`parent_id`), and revoking it revokes them, however it is revoked (Connect page, `carrybrain agent revoke`, the CLI), each with its own security tombstone, so no restore brings one back. Logging in again on the same computer revokes the earlier login key and the keys it made.
- **Flags:** `--url` (default https://app.carrybrain.com), `--name "CLI on my laptop"`, `--no-open` (or `CARRYBRAIN_NO_OPEN=1`: print the link only). `carrybrain login --url URL --token <key>` still works with a key from the Connect page (it can't make keys per agent).

| Route | Who | Does |
|---|---|---|
| `POST /agent/device/code` `{client_name?, hostname?}` | anyone (no token) | `{device_code, user_code, verification_uri, expires_in: 600, interval: 5}`. 10 per 10 minutes per IP (429), at most 1,000 waiting (503). |
| `POST /agent/device/token` `{device_code}` | the CLI | 400 `authorization_pending` / `slow_down` (+5 s, `interval`) / `access_denied` / `expired_token` / `invalid_grant`; 200 `{access_token, token_type: "Bearer", scope, agent, url}` once. 30 unknown codes per 10 minutes per IP. |
| `POST /api/device/lookup` `{user_code}` | owner session | What the page shows: `{user_code, client_name, hostname, client_ip, requested_at, expires_at, same_ip}`. 404 `code_unknown`, 400 `code_format`. |
| `POST /api/device/approve` `{user_code, name?, scope?}` | owner session | Binds the code to this brain: `{status: "approved", name, scope}`. 403 `limit_agents` when the brain is full. |
| `POST /api/device/deny` `{user_code}` | owner session | `{status: "denied"}`. |
| `GET /agent/agents` | the login key | The live keys it made: `{agents: [{id, name, kind, scope}]}`. 403 `not_mint` for any other key. |
| `POST /agent/agents` `{name, kind, scope?}` | the login key | 201 `{token, agent}`: a key for one agent, no more access than the login (403 `read_only`), at most 20 live per login. |
| `DELETE /agent/agents/:id`, `DELETE /agent/agents/self` | the login key | Revokes a key it made (404 for any other), or itself with every key it made. |

**Security.** The device code is 256 bits, stored as sha256. The user code is 8 letters from `BCDFGHJKLMNPQRSTVWXZ` (about 34.6 bits), stored as an HMAC under the session secret. Both last 10 minutes and work once. No token is ever stored: it is made in the poll that deletes the record (a conditional `DELETE`, so one poller wins). Wrong codes on the page are limited to 10 per 15 minutes per account and per IP (IPv6 per /48), whatever the session. Approvals are limited to 10 an hour per account. The `/api/device/*` routes are ordinary `/api` routes (session, `X-CarryBrain`, strict JSON, Origin). `/agent/device/*` refuses a foreign `Origin`, anything but a JSON POST and bodies over 4 KB, and sends no CORS headers. Deleting a hosted account deletes the codes it approved that no CLI collected yet.

**Where the codes live** (`device_codes`, `device_attempts`; `DEVICE_SQL` in `src/migrations.ts`): never in a brain, so a restore can't rewind one, and always findable without knowing the brain. Self-host on Node: `index.sqlite`. Self-host on Workers: the "me" BrainDO's storage (`/agent/device/*` goes to that object without a token). Hosted: the user directory (D1 `carrybrain-accounts`, or `accounts.sqlite` on Node). The front answers `/agent/device/*` before any brain is chosen, and the brains answer `/api/device/*` for their signed-in owner. On Workers the key is made in the approver's BrainDO over RPC (`mintDeviceAgent`), only while that account is enabled and verified.

## Always reads the brain: `carrybrain install` (spec 6.21)

An agent with the MCP server reads the brain only when it decides to call `get_brief`. `carrybrain install` adds a session-start hook, so every session starts with the brief. It runs on the computer where the agents are, with the client CLI (`npm install -g @carrybrain/cli`, see [`packages/cli`](../packages/cli/README.md)), signed in once with `carrybrain login`. With no login, install in a terminal offers the link sign-in first.

**One key per agent.** After a link sign-in, install gives each agent its own key, made with the login key (`POST /agent/agents`, "Codex on <hostname>"). Each agent then has its own row, pill and revoke on the Connect page. The keys are saved next to the login (`servers[url].agents[agent]` in `~/.config/carrybrain/config.json`, mode 600). A second install makes none: it asks the login key which of its keys are still live, and makes a new one only for a revoked one. Uninstall revokes the agent's key. A `--token` login (a Connect-page key) can't make keys, so every agent shares it, as before, and install says so. Offline, install uses the login key and says to run it again later.

```bash
carrybrain install                 # finds Claude Code, Codex, Cursor, Gemini CLI, VS Code Copilot and connects each
carrybrain install codex --token T # one agent, with its own key (saved for that agent, mode 600)
carrybrain install cursor --project  # also the repo's .cursor/hooks.json (Cursor's CLI reads only that one)
carrybrain install --dry-run       # changes nothing, prints every file
carrybrain uninstall [agent...]    # removes exactly what install added
carrybrain status
```

| Agent | MCP | Session start |
|---|---|---|
| Claude Code | `claude mcp add-json --scope user carrybrain -`, the token on stdin (only when `claude` is on PATH; else printed) | `~/.claude/settings.json` `SessionStart`, plus a `PreCompact` note: before compacting, save lasting facts and leave a handoff |
| Codex | `~/.codex/config.toml`, a block between `# carrybrain:start` / `# carrybrain:end` with `bearer_token_env_var = "CARRYBRAIN_MCP_TOKEN"` (`--inline-token`: `http_headers`) | `~/.codex/hooks.json` `hooks.SessionStart` (trust it once with `/hooks` in Codex) |
| Cursor | `~/.cursor/mcp.json` | `~/.cursor/hooks.json` `sessionStart` |
| Gemini CLI | `~/.gemini/settings.json` `mcpServers.carrybrain.httpUrl` | same file, `hooks.SessionStart` (timeout in ms) |
| VS Code Copilot | printed (`code --add-mcp …`) | `~/.copilot/hooks/carrybrain.json` |
| Devin, Cline, Antigravity, Claude Desktop, Grok Bot | steps printed, nothing written | |
| OpenBot | through Codex and Claude Code: offers `install codex claude-code`, prints the setting, the connector and the house rule; writes nothing of OpenBot's | the Codex / Claude Code hooks (reads reported as `openbot`) |

Rules: merge only, our entries found by a marker; one `<file>.carrybrain.bak` before the first change; invalid JSON, symlinks and odd files are refused with the steps printed; a second run changes nothing; uninstall puts a file back byte for byte when nothing else changed; no token in a project file; new files are mode 600 and readable ones get a warning.

**Where the hook points.** The hook command is the absolute path of the `carrybrain` on PATH when that is this CLI (after `npm install -g`, the bin link such as `/opt/homebrew/bin/carrybrain`, which `npm update -g` keeps in place), else node plus the script's absolute path. Install refuses to run from npx, pnpm or yarn `dlx` and bunx (`ephemeralScript()` in `src/install.ts`): their cache can be deleted, and every hook pointing there would stop working. It says: "Install it first: npm install -g @carrybrain/cli, then run carrybrain install". Login, sync, scan, status and uninstall work from npx.

The hook runs `carrybrain brief --hook <agent>`: it reads the agent's stdin (`cwd` gives the project), calls `GET /agent/brief?format=text&project=P&via=hook&client=<agent>` with a 3 s timeout, prints it the way that agent expects, and always exits 0, printing nothing on any failure. The text is the same as MCP `get_brief` (handoff pickup, the one-time first-connection request), capped at 9,000 characters. `via=hook` is recorded per agent and client (`agent_hooks`), which is what the Connect page's "Reads every session" pill shows. Every brief now ends with one line: save lasting facts and decisions as you work, and leave a handoff when you stop mid-task.

## Scan: `carrybrain scan` (spec 6.22)

```bash
carrybrain scan                    # summary, then "Send to your brain for review? (Y/n)"
carrybrain scan --dry-run          # sends nothing, lists the files it would read
carrybrain scan --root ~/code --depth 3 --yes
```

It reads only named instruction files: `CLAUDE.md` (home, repos, `.claude/rules`), Claude Code auto memory (`~/.claude/projects/*/memory/*.md`, as facts, never skills), `SKILL.md` in skills folders, `AGENTS.md`, Cursor rules, `GEMINI.md`, Devin/Windsurf rules, Copilot instructions, Cline rules and memory bank. Repos come from `~/.claude.json`, `~/.codex/config.toml`, the current repo and `--root`. It skips `node_modules`, `.git` and build folders, symlinks, files over 256 KB, binaries, secret-looking files and lines, CarryBrain's own block, skills sync wrote and the house rule. Nothing leaves the computer before the answer.

Yes sends a draft: `POST /agent/import-drafts` (agent token, write scope; 2 MB, 2,000 things, 24 hours, 3 waiting per brain, 10 an hour per agent; secret-looking lines dropped before storing; never facts). The CLI prints and opens `<PUBLIC_URL>/#/more/import/scan/<id>`; `CARRYBRAIN_NO_OPEN=1` only prints it. The owner's preview ("Found on your computer") loads it (`GET /api/import-drafts/:id`, session only), runs the normal import preview and saves through the normal import, in batches of 500, then deletes the draft (`DELETE /api/import-drafts/:id`).

## File sync

`carrybrain sync` keeps a block of shared memory in `AGENTS.md` and `CLAUDE.md` at the root of a repo, so coding agents see the facts even before they call `get_brief`. It talks to a running CarryBrain server over HTTP with an agent token, so it works the same against your own server and against hosted.

```bash
# Once per machine: approve the computer in the browser. The key goes in ~/.config/carrybrain/config.json (chmod 600), never in the repo.
carrybrain login --url http://localhost:7411      # or: --token <agent token>

# In a repo:
carrybrain sync            # write or update the block
carrybrain sync --watch    # keep it current (polls every 120s, backing off to 10 min while nothing changes; --interval S)
carrybrain sync --pull     # save lines you typed inside the block, then sync
carrybrain sync --check    # exit 1 if the block is stale (CI); writes nothing
```

`carrybrain` here is the published client (`npm install -g @carrybrain/cli`). Without installing it, use `npx @carrybrain/cli sync`; that is also what the Connect page's file-sync step shows, for hosted and self-hosted brains alike (`PUBLISHED_CLI` in `src/snippets.ts`). On the server itself, `node /path/to/app/dist/cli.js` has the same commands.

> The npm name `carrybrain` belongs to an unrelated package, so never run `npx carrybrain`: it's `npx @carrybrain/cli`.

**The block.** Everything goes between two markers. Text outside them is never touched, byte for byte. A missing file is created with a one-line header and the block. A file without markers gets the block appended.

```markdown
<!-- carrybrain:start -->
Shared memory from CarryBrain. Edit facts in CarryBrain, not here. Updated 2026-11-29 10:00 UTC.

## stack
- [#12] We use Postgres 16 (pinned)
<!-- carrybrain:end -->
```

- **Same selection as `get_brief`:** live facts, pinned and most used first, within about 1,500 tokens. In the file they're listed in a stable order (topic, then pinned, then id). The first-connection hand-over request is never written to the file.
- **Idempotent:** when the facts haven't changed, the file isn't rewritten (the "Updated" time stays too), so `git diff` stays clean. `--watch` sends an ETag, and the server answers 304 when nothing changed. The ETag is the brain's version (`brain_state.version`, bumped by triggers on every change), so a 304 costs the server a couple of rows. Not in it: `use_count`, so which facts fill the budget can lag a search until the next change.
- **Typed lines are never lost:** if the block holds lines that aren't in CarryBrain, plain `sync` skips that file and tells you to run `--pull` (or `--force` to overwrite). `--check` reports it as stale.

**Handoff in the block.** When the project has an open handoff, the block starts with it, quoted, with a fixed timestamp so the file doesn't change on every sync:

```markdown
> **In progress (billing-app):** Claude Code left off here (29 Nov 14:05 UTC):
> Billing PR: tests pass, still need the refund edge case, see invoice.ts
```

`--pull` ignores quoted (`>`) lines.

**Skills in files.** `sync` also writes every live skill to `.claude/skills/<slug>/SKILL.md` (frontmatter `name` = the slug, `description`; then a `carrybrain:skill` comment line and the steps), and lists the skills in the block as `- [skill] Name: use when (path)`. It only ever changes or removes files it wrote: they carry that comment line and are listed with their hash in `.claude/skills/.carrybrain-skills.json`. A `SKILL.md` someone else wrote is left alone; one of ours edited by hand is skipped (`--force` overwrites); a skill that's no longer live has its file removed. Idempotent, like the block. Against an older server without skills, skill files are not touched. `--pull` ignores `[skill]` lines.

**Safety.** These files are instructions agents follow, so sync is strict:
- **Which server gets the token:** a token from `CARRYBRAIN_TOKEN` or `--token` needs the URL from `CARRYBRAIN_URL` or `--url` too. A URL from a repo's `.carrybrain.json` is only used with the token your own `carrybrain login` stored for exactly that URL, so a cloned repo can't point sync at its own server and collect your token. Plain `http` only to `localhost`, `127.0.0.1` or `[::1]`.
- **No symlinks:** before writing `AGENTS.md`, `CLAUDE.md` or a `SKILL.md`, the file and every folder on the way are `lstat`-checked: a symlink, or anything resolving outside the repo root, is refused. Files are written to a temp file in the same folder (`O_EXCL | O_NOFOLLOW`) and renamed into place. Skill folder names are `[a-z0-9-]` only.
- **No marker breakout:** fact text, topics, handoff lines, skill names and one-liners lose their line breaks, and `<!--` / `-->` are escaped (`&lt;!--`, `--&gt;`) wherever brain text goes into a file. Skill bodies also have lines that are only `---` escaped, so they can't open or close frontmatter. The server refuses facts, handoffs, skills and routines that contain `carrybrain:start`, `carrybrain:end` or `carrybrain:skill`.

**`--pull`.** Lines you added inside the block that aren't in the brain are saved through the normal save rules and the configured judge (rules or Jev, with every instruction, exfiltration and secret check), as source_kind `agent`, attributed to the token's agent (the event says `via: file_sync`). The one difference: a typed line is never refused as "not a lasting fact". A line takes its topic from the `## topic` heading above it. It reports what was saved, held (waits for your OK on the Brain screen) or refused (secrets), then rewrites the block. Lines with an id (`[#12]`) are CarryBrain's own. If you edited one, pull tells you to make that edit in CarryBrain instead. Read-only tokens can sync but not pull.

**Settings**, first match wins:

| Setting | From |
|---|---|
| Server | `--url`, `CARRYBRAIN_URL`, `"url"` in `.carrybrain.json`, then the `carrybrain login` default |
| Token | `--token`, `CARRYBRAIN_TOKEN`, then the login config for that server. A `"token"` in `.carrybrain.json` is ignored, with a warning. |
| Topics | `--topic a,b`, then `"topics"` in `.carrybrain.json` |
| Project (for the handoff) | `--project P`, then `"project"` in `.carrybrain.json`, then the repo folder name |

The repo root is the nearest folder (from the current one up) with a `.carrybrain.json` or a `.git`:

```json
{ "url": "https://brain.example.com", "topics": ["stack", "style", "project:billing"] }
```

The Connect screen shows the same two commands as an optional step for Claude Code, Codex and Cursor.

**API for agent tokens** (same `Authorization: Bearer <token>` as `/mcp`):

| Route | Does |
|---|---|
| `GET /agent/brief?topic=a&topic=b&project=p` | `{ agent, topics, project, facts: [{id, text, topic, pinned}], total, omitted, handoff, etag }`, with an `ETag`. `handoff` is the project's open handoff, or `null`. Answers 304 for a matching `If-None-Match`. Logged as a `sync` event (at most once a minute per agent). |
| `POST /agent/pull` `{ "items": [{ "text", "topic" }] }` | Saves the lines with the `save` `items` rules and the configured judge, as source_kind `agent` (`via: file_sync`). Only the "not a lasting fact" refusal is skipped. Any agent token with write scope can call it, so it gets no other trust. Returns one `saved` / `held` / `refused` result per item. |

## REST API (web UI)

Session cookie from `POST /api/login`. Every `/api` request other than `GET`/`HEAD` needs the header `X-CarryBrain: 1` and (except `DELETE`) `Content-Type: application/json`. A request with an `Origin` header must come from `PUBLIC_URL`'s origin (or the `localhost` address it was sent to). The server sends no CORS headers, so other sites can't call it. `/mcp` and `/agent/*` use the bearer token and skip these checks, except one: a request that sends an `Origin` must come from `PUBLIC_URL`'s origin (MCP's DNS-rebinding rule; agents send no `Origin`).

- **Sessions** last 14 days and renew on use (a fresh cookie at most once a day). Signing out ends every session on every device, and so does changing `ADMIN_PASSWORD`.
- **Every response** (static files too) carries `Content-Security-Policy` (`'self'` only, no inline code or styles), `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`, plus `Strict-Transport-Security` when `PUBLIC_URL` is https. The UI loads nothing from other sites (fonts are in `web/fonts/`, SIL Open Font License).
- **Static paths:** only `/` and real files in `web/` are served; anything else is a 404 (the UI uses `#/` routes). Bodies over 1 MB get a 413.
- **Data files** (`index.sqlite`, `brains/*.sqlite` and their `-wal`/`-shm`) are created owner-only (600), and `DATA_DIR` is 700.

Phase 3a additions:

| Route | Does |
|---|---|
| `GET /api/handoffs` | `{ active, held, recent }`. Each handoff has `id, project, text, status, from {name, kind}, picked_up_by {name, kind, at}, created_at, expires_at`. |
| `POST /api/handoffs/:id` `{ "action": "done" \| "reopen" \| "approve" \| "dismiss" }` | `done` and `reopen` for open or closed handoffs; `approve` and `dismiss` for held ones. Returns `{ event_id, handoff }`. `POST /api/undo/:event_id` undoes it. |
| `GET /api/agents?today_since=ISO` | Each agent now also has `reads_today`, `learned_today`, `last_read_at`, `handoff_left_at`, `handoff_picked_up_at`, `briefs_after_connect`, `first_brief_at` and `activity` (`{kind: handoff_left \| handoff_picked_up \| not_reading \| counts \| quiet, days?}`). "Today" starts at `today_since` (the browser's midnight; UTC midnight by default). `briefs_after_connect` counts brain reads after the first-connection brief and drives the Connect flow's "Try it" step. |
| `GET /api/review` | Items can also be `kind: "handoff"` (a held handoff) and `kind: "stale"` ("Still true?"). |
| `POST /api/review/:id` `{ "action": "keep" \| "edit" \| "forget", "text"? }` | For a `stale` item: Keep confirms it, edit saves a new version, forget forgets it. All three can be undone. |
| `GET /api/brain`, `GET /api/facts/:id` | `GET /api/brain` never sends the whole brain: `?topic=` pages 200 facts at a time (`offset`, `page.has_more`, `page.count`), Everything sends each topic's first 20 with the sidebar counts, `?q=` the best 50 FTS matches only. Facts also carry `last_confirmed_at`, `expires_at`, `old` and `expired`. `needs_a_look` also counts held handoffs and the "Still true?" item. |

Phases 3b and 3c additions:

| Route | Does |
|---|---|
| `GET /api/skills` | `{ skills, held }`: live skills, each `{ id, root_id, name, slug, description, status, version, source {agent_name, agent_kind, via}, updated_at }` (no `body`: `GET /api/skills/:id` has the steps). |
| `POST /api/skills` `{ name, description, body }` | A skill you write: live at once (201). 409 if a live skill has that name, 422 for a secret or marker. |
| `GET /api/skills/:id` | `{ skill, versions, live_id }`. |
| `PATCH /api/skills/:id` `{ name?, description?, body? }` | A new live version. |
| `POST /api/skills/:id` `{ action: approve \| dismiss \| forget \| restore }` | Returns `{ event_id, skill }`; `POST /api/undo/:event_id` undoes it. |
| `GET /api/routines` | `{ routines, duplicates, held }`. Each routine has `schedule, cron, skill, owner, handoff_to, moved_from, stop`. |
| `POST /api/routines/move` `{ ids, agent_id }` | "Move to…" for one or more routines, one event. |
| `POST /api/routines/:id` `{ action: approve \| dismiss \| forget \| cancel_move \| keep_only \| move, agent_id? }` | `keep_only` is the duplicate Fix. Undoable. |
| `GET /api/review` | Items can also be `kind: "skill"` (with `update_of`) and `kind: "routine"`. |
| `GET /api/brain` | Also `skills_count`, `routines_count`, `routine_duplicates`. `GET /api/agents`: also `skills_count`, `routines_count`. |
| `GET /agent/brief` | Also `skills: [{ id, name, slug, description, body, version, updated_at, hash }]` (in the ETag). `?skills_have=<hash>,<hash>`: those skills come without `body` (the client has their steps). |
| `POST /agent/skills` `{ items: [{ name, description, body }] }` | `carrybrain import-skills` (see Skills): clean ones live, flagged ones held. |
| `GET /api/export` | Markdown adds `# Skills` and `# Routines`; JSON adds `skills` and `routines` (every version and status). |

Phase 4 additions (Import):

| Route | Does |
|---|---|
| `POST /api/import/preview` `{ items: [{ text, topic }], skills: [{ name, description, body }] }` | Dry run, writes nothing. `{ items, skills }`, one verdict per input in order. A fact: `{ verdict: new \| duplicate \| held \| refused, text, topic, reason?, code?, duplicate_of?, conflict_with? }`, where `duplicate_of` is `{ id, text, status }` (an existing fact) or `{ index }` (an earlier line of the same import) and `code` is `conflict`, `instruction`, `source`, `secret`, `marker`, `too_long`, `empty` or `not_lasting`. A skill: `{ verdict: new \| update \| duplicate \| held \| refused, name, description, reason?, code?, update_of? }`. At most 500 items and 50 skills. |
| `POST /api/import` (same body) | Applies them as the owner (`source_kind: user`, `via: import`): `{ event_id, facts, skills, counts: { saved, known, held, refused, skills_saved, skills_held, skills_known, skills_refused } }`. One event: `POST /api/undo/:event_id` takes the whole import back (new facts and skills forgotten, added sources removed). |

**Migrations** are plain SQL strings in `src/migrations.ts` (data, not files, so the Node server and the Durable Object apply the same SQL), applied once at startup. `002_handoff_freshness.sql` is additive: one new table (`handoffs`) and new columns that are nullable or have a default (`facts.last_confirmed_at` backfilled from `created_at`, `facts.expires_at`, and the phase-5 `facts.project`, `facts.private`, `agents.project`, `agents.sees_private`). An existing brain migrates in place on the next start. `003_skills_routines.sql` is additive too: two new tables (`skills`, `routines`) and their indexes, nothing else changed or backfilled. A skill's versions share `root_id`; `routines.skill_id` stores that `root_id` (not one version's id), so a routine keeps its skill across edits.

## Backups and restore

"Restore a day": put the whole brain back to how it was on one of the last 30 days, and undo that if it was the wrong day. The screen is More → Restore a day (`web/restore.js`). Both runtimes answer the same interface, `RestoreService` in `src/restore.ts`: `listRestorePoints()`, `restoreTo(point)` and `undoRestore()`.

| Route (owner session + `X-CarryBrain: 1`, never an agent token) | Does |
|---|---|
| `GET /api/restore-points` | `{ points, undo, method }`. `points`: `[{ id, kind, at, label, counts? }]`, newest first: `now`, then `day:YYYY-MM-DD` (one per day, up to 30), plus `pre:<id>` ("Before the restore on …", for 7 days). `counts` is `{ facts, skills, routines }` (live ones) when known. `undo`: the last restore while it can be undone, `{ id, kind, point, label, at, undo_until }`, else `null`. `method`: `snapshots` (Node) or `pitr` (Workers). |
| `POST /api/restore` `{ "point": "day:2026-11-28" }` | Restores to that point. Node: `{ status: "restored", reload: true, restore }`. Workers: `{ status: "restoring", reload: true }`; the brain restarts, so reload after a moment and read `undo` from the list. 400 for `now` or a bad id, 404 for a day with no point, 429 (`Retry-After`) within 2 minutes of the last restore or undo. |
| `POST /api/restore/undo` | Goes back to the brain as it was just before the last restore (same answers). Undoing an undo puts the restore back. 409 when there's nothing to undo. |

Every restore first keeps a "before restore" point, so it can be undone for 7 days. After a restore, the restored brain gets a `restore` event ("Restored the brain to 28 Nov 2026"), and every agent token that was revoked before the restore is revoked again, so going back to an earlier day never brings a revoked token back. Agents connected after that day stop working until you undo, and facts saved after it are gone until you undo.

**Node / Docker (snapshot files)**

- `DATA_DIR/backups/<user>/<YYYY-MM-DD>.sqlite` (600, folder 700), made with SQLite's online backup API (better-sqlite3 `db.backup()`). The server takes one on the first request after 03:00 local time (before that request runs, so the file is the brain as it was at 03:00) and checks every 10 minutes for a server nobody calls at night. The newest 30 are kept. The counts are read from each file opened read-only.
- A restore closes the brain, copies it to `backups/<user>/pre-restore/` (the undo, kept 7 days), copies the snapshot over `brains/<user>.sqlite` and opens it again (migrations bring an older snapshot up to the current schema). The log of restores is `restore_log` in `index.sqlite`, outside the file a restore replaces.
- CLI: `carrybrain backup [--out FILE]`, `carrybrain restore --list`, `carrybrain restore <YYYY-MM-DD | FILE.sqlite>` and `carrybrain restore --undo`. Stop the server before restoring from the CLI (the web route restores while it runs).
- Back up `DATA_DIR` itself somewhere else too: these snapshots sit on the same disk as the brain.

**Workers (point-in-time recovery)**

- Durable Object PITR on the user's `BrainDO` (`worker/restore.ts`). The list asks `ctx.storage.getBookmarkForTime()` for 03:00 UTC on each of the last 30 days (days before the brain existed, or that PITR can't answer for, are left out). A restore calls `onNextSessionRestoreBookmark(bookmark)`, keeps the bookmark it returns (the brain just before) as the undo, then `ctx.abort()`. That restarts the object into the restored storage and cuts the request off; the Worker front sees the abort, checks the restore log and answers 200 `restoring` (other requests in flight get a 503 with `Retry-After: 2`).
- **RestoreLogDO**, a second small Durable Object per user (`idFromName(user)`), holds what the restore must not rewind: the log of restores with the undo bookmarks, the 2-minute limit, and `daily_stats`. There is no read-only view of a past bookmark, so a day's counts come from `daily_stats`: the brain sends its counts before the first request after 03:00 UTC each day, which is the state at 03:00 (the brain only changes on requests). A day before stats were first recorded shows no counts. The `restore` event is written by the first request into the restarted brain.
- `wrangler.jsonc` and `wrangler.dev.jsonc` add the `RESTORE_LOG` binding and a `v2` migration (`new_sqlite_classes: ["RestoreLogDO"]`), applied on the next deploy.

**Workers: nightly snapshots in R2 (the second copy)**

- **What:** each `BrainDO` backs itself up from its own daily alarm (`BrainDO.alarm()`, between 03:00 and 06:00 UTC, a fixed time per user, so 500 brains don't run at once). It dumps its raw SQLite tables (not `exportJson`: token hashes must survive, and no fake `export` event is logged) to `brains/<user>/<YYYY-MM-DD>.json.gz` in the `carrybrain-backups` R2 bucket (binding `BACKUPS`), streamed: a page of rows at a time, gzipped as it goes, one row per line, the manifest last (still one JSON document). An unchanged brain (same `brain_state.version`) is skipped, but gets a fresh file at least every 7 days so the 30-day lifecycle rule never leaves it with none. A failed backup tries again in an hour; the alarm also prunes old read-only events. A weekly Cron Trigger (Sundays 03:17 UTC) only checks that every brain in the user directory has its alarm (`kickBackupAlarms` in `worker/backups.ts`). The R2 restore reads the file a chunk at a time: a first pass checks it whole (manifest, tables, columns, row counts) before anything changes; the load then commits chunk by chunk, and if it fails part-way the pre-restore copy is loaded back the same way. Older one-line files still load.
- **The file:** gzipped JSON, `{ format: 1, manifest, tables }`. The manifest has `user_id`, `day`, `created_at`, the PITR `bookmark` it matches, `migrations` (the `schema_migrations` rows), `row_counts` per table and `counts` (live facts, skills, routines); the same summary is in the object's custom metadata. Left out: SQLite's, Cloudflare's and the local runtime's internal tables, and `facts_fts` (rebuilt by its triggers). The only credential material is what is already in the database: agent token hashes. No token, password or session secret is ever written.
- **Kept 30 days:** an R2 lifecycle rule on the bucket, `expire-30d`, deletes objects under `brains/` 30 days after they were written (R2 runs it within about a day, so there are 30 to 31 files). It is bucket configuration, not code: `npx wrangler r2 bucket lifecycle list carrybrain-backups` shows it.
- **Encrypted at rest:** R2 encrypts every object at rest (AES-256) by default; nothing to turn on. Access is through the Worker binding and the Cloudflare account only (no public bucket URL).
- **Local:** `wrangler dev` and the Workers tests use a simulated local bucket (`carrybrain-backups-dev` in `wrangler.dev.jsonc`), never the real one. Run the weekly kick by hand with `npm run dev:worker -- --test-scheduled` and `curl "http://127.0.0.1:8787/cdn-cgi/handler/scheduled?cron=17+3+*+*+0"`.

**Workers: restoring from an R2 file**

Use point-in-time recovery first ("Restore a day" in the UI): it covers the last 30 days to the minute and can be undone. The R2 file is the fallback, for when the Durable Object or its history is gone, or PITR can't answer.

```sh
npm run restore:r2 -- --list                        # the files, newest first, with their counts
npm run restore:r2 -- --day 2026-11-20              # dry run: shows that file's manifest, changes nothing
npm run restore:r2 -- --day 2026-11-20 --yes        # restores it
npm run restore:r2 -- --file pre-restore-<time>.json.gz --yes   # puts back the copy an earlier R2 restore kept
```

- The operator route (`GET /api/admin/backups`, `POST /api/admin/restore-r2 {user, file}`) only exists while the `RESTORE_ADMIN_TOKEN` secret is set (32+ characters), and only answers that token as `Authorization: Bearer …` (never `?token=`, never a web session or an agent token). Otherwise it is a 404. The script makes a random token, sets it with `wrangler secret put`, waits for the route, runs, and deletes the secret again with `wrangler secret delete`, even when the restore fails. (Each of those makes a new Worker version with the same code.) With `RESTORE_ADMIN_TOKEN` already in your shell (for example against `wrangler dev --var RESTORE_ADMIN_TOKEN:…`, with `--url http://127.0.0.1:8787`), it uses that and touches no secret.
- What `BrainDO.restoreFromBackup()` does: checks the file (format, that it is this user's, that every migration in it is known to this code, row counts) before changing anything, and the 2-minute limit; writes a dump of the brain as it is now to `brains/<user>/pre-restore-<time>.json.gz`; logs the restore in RestoreLogDO, pending, with the current PITR bookmark as its undo (so the UI's banner offers "Undo restore" for 7 days, as after a PITR restore); then, with no request let in, loads the file in one transaction: drops the brain's tables, recreates the schema the file was taken at (`runMigrations` limited to its `schema_migrations`), inserts the rows (foreign keys checked at commit), checks the counts, and migrates up to the current schema. A load that fails rolls back: the brain is unchanged and the log entry is marked failed.
- After the load it runs the same post-restore steps as PITR, through the same check-in: every security tombstone (revocations and read-only changes made after the file was written stay), `keepSessionsEnded` (sign-outs stay), and the `restore` event. Until that has worked, every request gets the 503 "finishing a restore" (fail closed). Agents connected after the file's day stop working.

**Honest limits**

- **Local dev:** PITR doesn't run under `wrangler dev` or `vitest-pool-workers` (no local change log; `getBookmarkForTime` throws "does not implement point-in-time recovery"). All three routes answer 501 with that explanation. The Workers tests (`worker/test/restore.test.ts`) mock the PITR calls and the abort. They check the calls, the log, the abort handling and what the restarted object does, but not a real rewind. Try a real restore on a deployed Worker with a throwaway user before relying on it.
- **Free vs Paid:** Cloudflare's docs give PITR 30 days and list no plan limit, but they don't say PITR is on the Free plan. (D1's Time Travel is 7 days on Free.) Check it on the plan you deploy to.
- **Second copy:** PITR history lives with the object; deleting the class or the Worker takes it with it. The nightly R2 snapshots are the second copy, but they are in the same Cloudflare account, so losing the account loses both. Download a file now and then (`npx wrangler r2 object get carrybrain-backups/brains/me/<day>.json.gz --remote --file <day>.json.gz`) if that matters to you.
- **R2 restore granularity:** one file per night (03:17 UTC), so up to a day of changes can be lost; PITR has no such gap. The R2 restore has no UI yet: it is operator only.
- **Undo window:** 7 days on both runtimes (the promise is at least 24 hours). On Workers the undo also needs its bookmark to still be inside PITR's 30 days.
- **Node times** are the server's local time (03:00 local, files named by local day); Workers points are 03:00 UTC.

## Self-host vs hosted

It is the same code either way.

- **Self-host:** free under AGPL-3.0. One program, one `DATA_DIR`, one `ADMIN_PASSWORD`, with no telemetry and no outside calls.
- **Hosted (free beta at https://app.carrybrain.com):** we run the same program for you, with a public HTTPS address per user so web agents and every machine just work, plus accounts and backups. Paid plans come later; billing is not built yet.

How the code is laid out for that:

- **Tenant boundary:** all brain logic works on a `Brain` (one SQLite database per user) opened through `Tenancy.openBrain(userId)`. There's no global database. Self-host is the single user `me`. On Node a brain is a file; on Workers it is a Durable Object.
- **Token routing:** tokens carry the user id (`cb_<user>_<random>`), and `index.sqlite` maps the token hash to the user and agent. A request goes straight to the right file without a scan.
- **Sign-in:** the web UI asks a `UiAuth.getSessionUser(req)` interface (`src/auth.ts`). Self-host uses the admin password. Hosted uses accounts ("Hosted accounts" below).
- **URLs:** MCP URLs come from `PUBLIC_URL`, so the snippets work in both modes.
- **Hosted-only pieces:** accounts live in `src/hosted/` (inside `src/` so the one TypeScript build covers them), still AGPL; billing will join them. They will never be a closed fork of the core. The core stays free of hosted assumptions.

## Hosted accounts

`CARRYBRAIN_MODE=hosted`: sign-up with email and password, Google and GitHub sign-in, and one brain per user. It is the free beta now; the same accounts carry on into paid plans. The code lives in `src/hosted/` and is shared by both runtimes:

| | Workers (app.carrybrain.com) | Node (`carrybrain serve`, Docker) |
|---|---|---|
| User directory | D1 database `carrybrain-accounts` (binding `ACCOUNTS_DB`) | `DATA_DIR/accounts.sqlite` |
| Account routes run in | `AccountsDO` (8 shards, picked at random) | the server process |
| Brains | `BrainDO` named by the brain id | `DATA_DIR/brains/<brainId>.sqlite` |

Both use one schema (`src/migrations.ts`, set `accounts`: `users`, `identities`, `password_credentials`, `email_tokens`, `audit`, `auth_attempts`, and the CLI sign-in's `device_codes` and `device_attempts`), through the async SQL adapter (`AsyncSql` in `src/sql.ts`; D1 in `worker/d1-sql.ts`). The schema applies itself on first use. On Node the directory is its own file because `index.sqlite` already has a different `users` table. Self-host never opens it.

### The rules

- **Passwords:** PBKDF2-SHA256 through WebCrypto, a 16-byte random salt per user, 256 bits, constant-time compare. Production Workers refuse more than 100,000 iterations in one call, so the cost is chained: 6 rounds of 100,000 iterations (600,000 in all), each round keyed by the previous output and salted with `sha256(salt || round)`. The hash string carries its params (`pbkdf2c-sha256$6x100000$<base64>`), and a sign-in with weaker params, or with the first single-call format, is rehashed. Passwords are 10 to 256 characters and not on a built-in list of very common ones. That is over the Workers Free plan's 10 ms of CPU per request, so on Workers the account routes run inside `AccountsDO`, which gets 30 s of CPU per request.
- **Hashing budget:** every password hash first takes a slot from an in-memory token bucket, `HASHES_PER_SECOND` (default 8, burst twice that) per `AccountsDO` shard (8 shards), or per process on Node. Past it: 429 `busy` with `retry_after`, before any D1 read.
- **No account enumeration:** sign-up, sign-in, resend and forgot give the same answer whether or not the email has an account. An unknown email still costs one PBKDF2 check, and the lookups and writes that differ run after the answer, so its timing doesn't tell either. Signing up with an email that already has an account sends its owner an "you already have an account" note, and nothing changes.
- **Verified before a brain:** sign-up makes an unverified user and emails a link (`#/verify/<token>`, 30 minutes, one use, stored as a sha256). An unverified user can sign in, but every brain route answers 403 `email_unverified`, so **only verified users can create agents**. The brain is made on the first verified sign-in: the verify link, a reset link, or Google/GitHub. Unverified sign-ups whose last link went out over 7 days ago are deleted (a resend keeps them).
- **No pre-hijack:** a sign-up's password is *pending*: it is stored on its verify link (`email_tokens.pending_credential`), not on the account, and becomes the account's password only when that link is used by whoever chose it: the browser that signed up (the `cb_signup` cookie, HMACs of up to 4 of its pending passwords' salts; a second sign-up from that browser within the minute, when no new link goes out, swaps its new password onto the link that is out) or one that signed in with it, or a `password` sent with the token. Anyone else opening the link gets 403 `password_required` and the link stays unused. So someone who signs up with your email can't get their password verified by your click. A new sign-up or resend never changes a stored password; it spends the older verify links (only the newest works). A verify or reset spends every verify link.
- **Reset:** `#/reset/<token>` lasts 30 minutes and works once. Using it also marks the email verified, ends every session (the user's session epoch goes up) and kills the other reset and verify links.
- **Sign-in limits (in the directory, so they hold across isolates and shards):** per account (keyed by the email, so unknown emails behave the same), backoff starts after 5 failures in 15 minutes. A browser that signed in to that account before carries a signed `cb_device` cookie (180 days) and skips the per-account backoff, so failures from elsewhere can't lock its owner out; it still counts per IP. Per IP (an IPv6 /48), it starts after 10 failures. The backoff is 30 s, 60 s, ... up to 15 minutes, the same rule as self-host (`backoffSeconds` in `src/auth.ts`). There are hard caps per IP (IPv6 per /48) per hour: 10 sign-ups, 10 emails (forgot and resend), and 30 link checks per 15 minutes. One user gets at most one email a minute and 5 an hour. Globally, at most `SIGNUPS_PER_HOUR` (default 60) password sign-ups and as many verify emails go out per hour; past that, sign-up answers 429 `busy` ("try again in N minutes") and verify emails are skipped.
- **Turnstile (optional):** with the var `TURNSTILE_SITE_KEY` and the secret `TURNSTILE_SECRET` both set, sign-up shows Cloudflare Turnstile and the server checks its token (`siteverify`) before anything else: 403 `challenge_failed` otherwise. `/api/auth/config` then carries `turnstile: {site_key}`, and the CSP allows `https://challenges.cloudflare.com` in `script-src` and `frame-src`. Off, nothing changes.
- **Google and GitHub:** the authorization code flow. Google uses state and PKCE (S256), GitHub uses state. The state lives in a signed `HttpOnly; Secure; SameSite=Lax` cookie scoped to `/auth/<provider>`, for 10 minutes. Only a verified email counts: Google's `email_verified`, or GitHub's primary and verified address from `/user/emails`. Provider emails go through the same `normalizeEmail` as typed ones, which refuses a non-ASCII character that lower-cases to ASCII (the Kelvin sign `K`), so no address can fold onto another. A reauth (`?intent=reauth`) puts the signed-in user's id in the signed state when it starts, and the callback checks the provider identity against it: the session cookie is `SameSite=Strict`, so browsers don't send it on the provider's redirect back. A provider whose client id or secret is missing is off: its flag is false and `/auth/<provider>` redirects to `#/signin?error=provider_off`.
- **Linking rule:** a Google or GitHub sign-in whose verified email matches an existing account is linked to it. If that account's email isn't verified yet, the provider has just proved the inbox, so the account is **taken over**: the sign-up's pending password, any password and every link are deleted, every session ends (epoch bump), the identity is linked and the email is marked verified. Someone who signed up with your email and never verified it keeps nothing.
- **Cookies:** with an https `PUBLIC_URL` the session, signup and device cookies are `__Host-cb_session`, `__Host-cb_signup` and `__Host-cb_device` (`Secure`, `Path=/`, no `Domain`). On plain http (local dev) they keep the bare names, since `__Host-` needs `Secure`.
- **Sessions:** the self-host cookie design (HMAC, a session epoch, sliding 14 days) with the epoch stored per user. Sign-out, a reset and a password change end every session of that user. The CSP and security headers, the `X-CarryBrain` header, strict JSON and the Origin check apply to every `/api` route.
- **Signed agent tokens:** `cb_<brainId>_<64 hex>_<32 hex HMAC>`, keyed by `TOKEN_SIGNING_KEY`. The front checks the signature and that a verified, enabled user owns that brain **before** it routes, so a made-up token never creates a Durable Object or a brain file. The founder's unsigned self-host tokens pass only if their sha256 is in `legacy_tokens` (recorded when the founder's account claimed `me`; positives cached 30 s). The brain still checks the token's sha256 against its own agents table. On Workers a "yes" from the directory is cached for 30 s per isolate, so disabling a user takes up to 30 s to stop their agents (sessions stop at once). Deleting an account stops its agents at once, because the brain is gone.
- **Beta caps:** `MAX_USERS` seats (default 500). Only verified users count; the cap is checked again when an email gets verified (the verify link, a reset, or a Google/GitHub takeover answer 403 `beta_full` and leave the link unspent). When it is full, sign-up and new Google/GitHub users get 403 `beta_full`. Existing users and the founder still get in. Each brain except the founder's `me` is limited to 10,000 facts (live and held), 20 agents (not revoked; and at most 40 added in 24 hours, revoked ones included), 200 skills and 50,000 facts rows with history (older versions and forget requests): `HOSTED_LIMITS` in `src/brain.ts`, error codes `limit_facts`, `limit_agents`, `limit_skills` and `limit_storage`. Each agent may make 120 requests a minute (MCP and file sync, reads included; 429 with Retry-After), and `/mcp` refuses a JSON-RPC batch of more than 10 messages.
- **Account delete** (`POST /api/account/delete`, which needs the password, or a Google/GitHub sign-in in the last 5 minutes for accounts without one) removes:
  - on Workers: the BrainDO's storage, the RestoreLogDO, every R2 object under `brains/<brainId>/`, then the directory rows (one `account_deleted` audit row with the bare user id stays). Point-in-time history ages out within 30 days. Every step can run again, so a delete that failed halfway can simply be retried.
  - on Node: the brain file, its backups folder and its index rows. The append-only tombstone log keeps its hashes of revoked tokens.
- **Backups:** the nightly cron's user list (`userDirectory` in `worker/index.ts`) comes from D1: every provisioned brain, and `me` only while an account holds it (so a deleted founder brain stays deleted). Restore a day and the tombstones work per brain, as before.

### Keeping the self-host brain "me" (`FOUNDER_EMAIL`)

When a Worker that ran in self-host mode switches to hosted, its owner (called the founder in the code) can keep that brain. Set the var `FOUNDER_EMAIL` to the owner's address before switching the Worker to hosted. The first account with that email to get **verified** (by the link, a reset or Google/GitHub) takes `brain_id = 'me'`: the Durable Object that ran in self-host mode, with all its facts, history, restore points and backups. Its old agent tokens (`cb_me_<random>`, unsigned) that were live at that moment keep working in hosted mode while an enabled account owns `me` (their sha256 is recorded in `legacy_tokens`; any other unsigned `cb_me_` token is refused at the front). New tokens for it are signed (`cb_me_..._<hmac>`). The founder skips the `MAX_USERS` cap, and brain `me` has no beta caps. Only one account can ever hold `me` (the `brain_id` column is UNIQUE). If the founder already signed up before `FOUNDER_EMAIL` was set, set it by hand: `npx wrangler d1 execute carrybrain-accounts --remote --command "UPDATE users SET brain_id = 'me' WHERE email = '<founder email>' AND brain_id = '<their user id>'"`. Their new, empty brain then stays unused.

### API

| Route | Body | Answer |
|---|---|---|
| `GET /api/session` | | `{authenticated, mode: "hosted", password_required, user, providers: {password, google, github}, beta_full}` |
| `GET /api/auth/config` | | `{mode, providers, beta_full, password: {min: 10, max: 256}, link_minutes: 30, turnstile: {site_key} \| null}` |
| `POST /api/auth/signup` | `{email, password, turnstile_token?}` | 200 `{ok, status: "check_email", email}`; 400 `invalid_email` / `password_*`; 403 `beta_full` / `password_signup_off` / `challenge_failed`; 429 `rate_limited` / `busy` |
| `POST /api/auth/verify` | `{token, password?}` | 200 `{authenticated, user}` + cookie; 400 `link_invalid` / `link_expired` / `link_used`; 403 `password_required` (not the browser that signed up: sign in there first, or send the password) |
| `POST /api/auth/verify/resend` | `{email}` | 200 `{ok}` always; 429 |
| `POST /api/login` | `{email, password}` | 200 `{authenticated, user}` + cookie; 401 `wrong_credentials`; 403 `account_disabled`; 429 |
| `POST /api/logout` | `{}` | 200 `{authenticated: false}` (every session of the user ends) |
| `POST /api/auth/forgot` | `{email}` | 200 `{ok}` always; 429 |
| `POST /api/auth/reset` | `{token, password}` | 200 `{authenticated, user}` + cookie; 400 `link_*` / `password_*` |
| `GET /auth/google`, `/auth/github` (`?intent=reauth`) | | 302 to the provider. The callback (`/auth/<p>/callback`) sends you to `/#/`, `/#/account?reauth=ok` or `/#/signin?error=<code>` (`oauth_state`, `oauth_denied`, `oauth_failed`, `provider_email_unverified`, `beta_full`, `account_disabled`, `provider_off`, `signed_out`), or after a reauth to `/#/account?error=reauth_mismatch` |
| `GET /api/me` | | `{id, email, email_verified, created_at, has_password, providers, brain_ready, limits}` (`limits` null for the founder's `me`) |
| `POST /api/account/password` | `{current_password?, new_password}` | 200 `{ok}` + a new cookie; 401 `wrong_password`; 403 `reauth_required` |
| `POST /api/account/delete` | `{password?}` | 200 `{deleted: true}`; 401 `wrong_password`; 403 `reauth_required` |
| `POST /api/device/lookup`, `/approve`, `/deny` | `{user_code, name?, scope?}` | The CLI's link sign-in, for the signed-in, verified owner; the code is bound to their brain on approve (see "Sign in with a link") |

Errors are `{error, code}`, and a 429 adds `retry_after` and a `Retry-After` header. Every other `/api` route is the brain's, unchanged. Export is `GET /api/export`.

### Switching a Worker to hosted

Replace `brain.example.com` with your Worker's domain (the one in `routes` and `PUBLIC_URL`).

```sh
npx wrangler d1 create carrybrain-accounts           # then uncomment d1_databases in worker/wrangler.jsonc with the printed id
npx wrangler secret put TOKEN_SIGNING_KEY --config worker/wrangler.jsonc     # openssl rand -hex 32
npx wrangler secret put EMAILIT_API_KEY --config worker/wrangler.jsonc       # verify your sending domain in Emailit first (or RESEND_API_KEY for Resend)
npx wrangler secret put GOOGLE_CLIENT_ID --config worker/wrangler.jsonc
npx wrangler secret put GOOGLE_CLIENT_SECRET --config worker/wrangler.jsonc  # redirect URI: https://brain.example.com/auth/google/callback
npx wrangler secret put GITHUB_CLIENT_ID --config worker/wrangler.jsonc
npx wrangler secret put GITHUB_CLIENT_SECRET --config worker/wrangler.jsonc  # callback URL: https://brain.example.com/auth/github/callback
# SESSION_SECRET: set as in "Deploy" below. In wrangler.jsonc vars: CARRYBRAIN_MODE "hosted", FOUNDER_EMAIL "<your email>" (optional),
# MAIL_FROM "CarryBrain <hello@example.com>" (default: hello@carrybrain.com, which only works for app.carrybrain.com), MAX_USERS "500",
# SIGNUPS_PER_HOUR "60" and HASHES_PER_SECOND "8" (optional). Turnstile (optional): var TURNSTILE_SITE_KEY plus
# npx wrangler secret put TURNSTILE_SECRET --config worker/wrangler.jsonc   (both, or it stays off)
# Then: npm run deploy:worker
```

`ADMIN_PASSWORD` isn't used in hosted mode. Never set `MAILER=dev` in production: it prints the links to the log. To run hosted locally: `npm run dev:worker` with `CARRYBRAIN_MODE` "hosted" and `MAILER` "dev" in `wrangler.dev.jsonc`, and `TOKEN_SIGNING_KEY` in `worker/.dev.vars`. On Node: `CARRYBRAIN_MODE=hosted` plus the same names as environment variables. As on Workers, without `EMAILIT_API_KEY` or `RESEND_API_KEY` password sign-up, resend and forgot are off (no email is made or sent), and only `MAILER=dev` prints emails to the log. Node makes and keeps `SESSION_SECRET` and `TOKEN_SIGNING_KEY` itself if they are unset.

### Production smoke test (`npm run smoke:prod`)

The tests run on Node and Miniflare, not the real edge (a sign-up email bug passed all of them). After a deploy, run the whole user path against the live Worker:

```sh
SMOKE_EMAIL=<your address> npm run smoke:prod      # or SMOKE_EMAIL_FILE=<file holding it>; SMOKE_URL defaults to https://app.carrybrain.com
```

It signs up as `<you>+e2e@<domain>` (`SMOKE_TAG` changes the tag), verifies, resets the password, runs `carrybrain login` (approved through `/api/device/approve`), `install claude-code codex cursor`, `status` and the session-start hook as installed, saves with one agent's key over MCP and reads with another's, checks a web-page instruction is held and dismisses it, runs `scan` in a pseudo-terminal and saves the draft, exports, and deletes the account through `/api/account/delete`, then checks D1 has no rows left for it (one `account_deleted` audit row stays) and R2 no snapshot. It watches `wrangler tail` throughout: an exception, a `console.error` or a non-ok outcome fails the run. Exit code 1 on any failure; the test account is always deleted.

- **No inbox:** as the operator it sets the newest unused `email_tokens` row's `token_hash` to the sha256 of a token it made, through `wrangler d1 execute --remote`, then calls the real verify or reset route. Wrangler must be signed in to the Worker's account. No route is added to the app.
- **Isolation:** the CLI (`../packages/cli/dist/carrybrain.js`, or `SMOKE_CLI`; run `npm run build` there first) runs with a temporary `HOME` and `XDG_CONFIG_HOME` and a clean environment, so your own agent configs are never touched.
- **Output:** never the address, a password, a token or a key.
- **Limits:** a run takes one sign-up and one forgot from your IP's hourly caps (10 each) and three of its 10 sign-in tries per 15 minutes (successes count), so a few runs an hour at most. `SMOKE_CLEANUP_ONLY=1` only removes a test account an interrupted run left (through a reset link row the operator adds, no email).
- **A browser check:** with `SMOKE_PAUSE_FILE=<path>` it writes the scan preview URL and the test session there (mode 600) and waits until you delete the file.

## Run on Cloudflare Workers

The hosted app runs on Cloudflare Workers with one Durable Object (SQLite storage) per user, from the same core code as the Node server. The Node/Docker version stays the way to self-host.

**How the code is shared**

- **Shared core (`src/`):**
  - `brain.ts`, `rules.ts`, `judge.ts`, `freshness.ts` and `mcp.ts`: the brain logic, save rules, judge and MCP tools.
  - `app.ts`: the HTTP routes, `/mcp`, `/agent/*`, `/api/*` and `/healthz`, as a web-standard `Request` → `Response` handler. It holds every check: X-CarryBrain, strict JSON, Origin, the sign-in limiter, held changes, source_kind and file-sync pull.
  - `auth.ts`, `tokens.ts` and `snippets.ts`: sign-in, tokens and install snippets.
  - `sql.ts`: the small SQL adapter (`prepare().get/all/run/pluck`, `exec`, `transaction`).
  - `migrations.ts`: the schema, as SQL strings.
- **Node only:**
  - `db.ts`: better-sqlite3 behind the adapter.
  - `tenancy.ts`: `index.sqlite` plus one brain file per user.
  - `server.ts`: node:http adapted to the shared handler, and `web/` served from disk.
  - `cli.ts` and `sync.ts`.
- **Workers only (`worker/`):**
  - `index.ts`: the Worker runs for the app routes and the page (`run_worker_first` lists `/mcp`, `/api/*`, `/agent/*`, `/auth/*`, `/healthz`, `/`, `/index.html`): it redirects plain http to https, adds the security headers, and routes them. Every other static file is served by Static Assets alone, with the same headers from `web/_headers` (a test checks they match; turn on Cloudflare's "Always Use HTTPS" for the http redirect of those). The `BrainDO` Durable Object runs the shared handler for one user.
  - `do-sql.ts`: the adapter on `ctx.storage.sql` and `transactionSync`.
  - `restore.ts`: "Restore a day" on point-in-time recovery, and `RestoreLogDO` (see Backups and restore).
  - `wrangler.jsonc`: the Worker config. `web/` is served by Workers Static Assets (`not_found_handling: "none"`, so unknown paths are 404).
  - `wrangler.dev.jsonc`: the same Worker for local dev, with no `routes` and `PUBLIC_URL` `http://127.0.0.1:8787`. Keep the two in step.

**Differences from Node**

- **No index database:** tokens are `cb_<user>_<random>`, so the Worker sends a request straight to that user's Durable Object (`idFromName(user)`), and the object checks the token's sha256 against its own `agents` table. In self-host mode the Worker refuses any user other than `me` before creating an object.
- **Secrets:** the session cookie key is the `SESSION_SECRET` secret, not a random key in `index.sqlite`. A missing or short `ADMIN_PASSWORD` or `SESSION_SECRET` makes every app route answer 503 with what to set. There is no passwordless mode.
- **Client IP:** the sign-in limiter uses `CF-Connecting-IP`, which Cloudflare always sets. `TRUST_PROXY` is not used.
- **Sign-in limits:** the limiter lives in the user's Durable Object (one instance worldwide, so every edge location sees the same counts). Each change is written to its storage, so the limits survive the object being evicted.
- **MCP responses:** both runtimes now answer MCP requests with plain JSON (`enableJsonResponse`) instead of a one-shot SSE stream. The Streamable HTTP spec lets a server do either, and clients must accept both.
- **https:** the Worker sees the client's scheme (the request URL, or `CF-Visitor`), so plain http always gets a 301 (`GET`/`HEAD`) or a 403, and https responses carry HSTS.
- **Sessions:** the sign-out epoch is kept in the Durable Object's storage.
- **File sync:** the manual flow's file-sync step shows `npx @carrybrain/cli login` and `sync` (`PUBLISHED_CLI`), the same as on Node. The Connect page's "Get the CLI" steps (`npm install -g @carrybrain/cli`, `carrybrain login`, `carrybrain install`) work against it.
- **Device sign-in:** self-host keeps the codes in the "me" object (migration `002_device_codes.sql` in the `durable_object` set); hosted keeps them in D1 (`004_device_codes.sql` in the `accounts` set) and the front answers `/agent/device/*`.
- **Write rate limit:** the 60 writes per minute limit is kept in the object's memory, as on Node. It resets when the object is evicted.

**Run it locally** (Miniflare, nothing leaves your machine):

`npm run dev:worker` uses `worker/wrangler.dev.jsonc`: no `routes` (it never touches `app.carrybrain.com`) and `PUBLIC_URL` `http://127.0.0.1:8787`, so you can sign in at http://127.0.0.1:8787 over plain http. Secrets go in `worker/.dev.vars` (git-ignored) or on the command line:

```bash
npm run dev:worker -- --var ADMIN_PASSWORD:local-dev-password --var SESSION_SECRET:$(openssl rand -hex 32)
SMOKE_BASE=http://127.0.0.1:8787 SMOKE_PASSWORD=local-dev-password node scripts/smoke.mjs   # on a fresh brain
npm run test:worker     # vitest inside workerd: routing, assets, DO + FTS5, MCP, REST checks, limiter
```

**Deploy** (`app/worker/wrangler.jsonc`, Worker name `carrybrain`; read "Domain" below first):

```bash
cd app
npx wrangler login
npx wrangler r2 bucket create carrybrain-backups      # once: the nightly snapshots (binding BACKUPS)
npx wrangler r2 bucket lifecycle add carrybrain-backups expire-30d brains/ --expire-days 30
npx wrangler secret put ADMIN_PASSWORD  --config worker/wrangler.jsonc   # at least 12 characters
openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET --config worker/wrangler.jsonc
# Optional, Jev judge (self-host style only, see "Optional: Jev judge"):
#   npx wrangler secret put TYPESAFE_API_KEY --config worker/wrangler.jsonc, and set the CARRYBRAIN_JUDGE var to jev
npm run deploy:worker
```

- **Domain:** before your first deploy, set `routes` in `wrangler.jsonc` to your own domain (`custom_domain: true`; Cloudflare then manages its DNS record and certificate) and `vars.PUBLIC_URL` to the same https address. The checked-in values are for app.carrybrain.com, the hosted beta, and only deploy from its Cloudflare account. The `workers.dev` address and preview URLs are off (`workers_dev: false`, `preview_urls: false`), so there is one public address; to use a `workers.dev` address instead, remove `routes` and set `workers_dev: true`. The Workers tests read `PUBLIC_URL` from this file and expect `https://app.carrybrain.com`, so keep your change out of commits you send upstream.
- **Web Analytics:** if your zone has Cloudflare Web Analytics on automatic setup, its beacon (`static.cloudflareinsights.com`) is injected by the zone, not by this code, and the CSP blocks it. To stop it: Cloudflare dashboard → Web Analytics → your app's site → turn off automatic setup (or exclude that hostname).
- **Workers Free:** enough for the single-user setup. The Free plan includes SQLite-backed Durable Objects, with 100,000 rows written a day. Each save writes several rows (fact, source, event, search index), and every brief writes an event. Workers Paid is needed for real hosted traffic.

## License

CarryBrain is free software, licensed under the **GNU Affero General Public License v3.0** (see [LICENSE](LICENSE)). If you run a modified version as a network service, the AGPL requires you to offer its source to the users of that service.
