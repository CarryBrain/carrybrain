#!/usr/bin/env node
// carrybrain serve [--stdio] | agent add|list|revoke | export | backup | restore | login | sync [--watch|--pull|--check] | import-skills <path>

import { copyFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NodeBackups } from './backup.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AGENT_KINDS, type AgentKind, type Scope } from './brain.js';
import { loadConfig, mcpUrl } from './config.js';
import { judgeFromEnv } from './judge.js';
import { NODE_CLI_COMMAND } from './db.js';
import { buildMcpServer } from './mcp.js';
import { createApp } from './server.js';
import { buildSnippets, snippetClientFor } from './snippets.js';
import { SELF_HOST_USER, Tenancy } from './tenancy.js';
import { DEFAULT_INTERVAL_S, baseUrl, fetchBrief, resolveSettings, runImportSkills, runSync, watchSync, writeLogin } from './sync.js';

const HELP = `carrybrain: one brain, shared by every agent you connect.

  carrybrain serve                    Start the server (MCP at /mcp, web UI at /)
  carrybrain serve --stdio [--token T] Speak MCP over stdio for one agent (or set CARRYBRAIN_TOKEN)
  carrybrain agent add <name> [--kind claude_code|codex|cursor|grok_bot|openbot|other] [--scope read|write]
  carrybrain agent list
  carrybrain agent revoke <id>
  carrybrain export [--format md|json] [--out FILE]

  Backups (DATA_DIR/backups/<user>/<YYYY-MM-DD>.sqlite, one a day, newest 30 kept; the server takes them itself):
  carrybrain backup [--out FILE]      Take today's snapshot now (or also copy it to FILE)
  carrybrain restore --list           List restore points and whether the last restore can be undone
  carrybrain restore <YYYY-MM-DD>     Put the brain back to that day's snapshot (a pre-restore copy is kept)
  carrybrain restore <FILE.sqlite>    Put the brain back to a snapshot file
  carrybrain restore --undo           Undo the last restore (for 7 days)
    Stop the server first, or use the web UI (POST /api/restore), which restores while it runs.

  File sync (talks to a running server with an agent token; works for local and hosted):
  carrybrain login --url URL --token T  Save the token in ~/.config/carrybrain/config.json (chmod 600)
  carrybrain sync                     Write the brief into AGENTS.md and CLAUDE.md, between the
                                      <!-- carrybrain:start --> / <!-- carrybrain:end --> markers
  carrybrain sync --watch [--interval S]  Keep the block current (polls every 120s, less often while idle)
  carrybrain sync --pull              Save lines you typed inside the block (normal save checks), then sync
  carrybrain sync --check             Exit 1 if the block is stale (for CI); writes nothing
    sync options: --url, --token, --topic a,b, --project P, --force (overwrite lines that aren't in CarryBrain)
    Env: CARRYBRAIN_URL, CARRYBRAIN_TOKEN. Per repo: .carrybrain.json {"url": "...", "topics": ["stack"], "project": "billing-app"}
    The open handoff for the project (default: the repo folder name) goes at the top of the block.
    Live skills are written to .claude/skills/<name>/SKILL.md and listed in the block. Sync only changes or
    removes the skill files it wrote (listed in .claude/skills/.carrybrain-skills.json).

  carrybrain import-skills <path>      Send SKILL.md files to CarryBrain: <path>/SKILL.md, <path>/*/SKILL.md or one file.
                                      Each one waits for your OK on the Brain page (an agent token can't prove
                                      you ran this). To import without the wait, use More → Import in the web UI.
                                      Same --url / --token as sync.

  Options: --user <id> (default "me"; hosted operators only)
  Env: DATA_DIR, ADMIN_PASSWORD, PORT, HOST, PUBLIC_URL, CARRYBRAIN_MODE`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(argv: string[]) {
  const [cmd, sub, ...rest] = argv;
  const args = argv.slice(1);
  const cfg = loadConfig();
  const userId = flag(args, 'user') ?? SELF_HOST_USER;

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return console.log(HELP);

  if (cmd === 'login') {
    const url = flag(args, 'url') ?? process.env.CARRYBRAIN_URL;
    const token = flag(args, 'token') ?? process.env.CARRYBRAIN_TOKEN;
    if (!url || !token) { console.error('Usage: carrybrain login --url <server address> --token <agent token>'); process.exitCode = 1; return; }
    try {
      const brief = await fetchBrief({ url: baseUrl(url), token, topics: [] });
      const path = writeLogin(url, token);
      console.log(`Signed in to ${baseUrl(url)} as agent "${brief?.agent?.name ?? '?'}" (${brief?.agent?.scope ?? '?'}). Token saved in ${path} (chmod 600).`);
    } catch (e) {
      console.error(`carrybrain: ${(e as Error).message}`);
      process.exitCode = 1;
    }
    return;
  }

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
        await watchSync({ settings, force: args.includes('--force'), intervalS: Number(flag(args, 'interval') ?? DEFAULT_INTERVAL_S), signal: ac.signal });
        return;
      }
      const { code } = await runSync({ settings, check: args.includes('--check'), pull: args.includes('--pull'), force: args.includes('--force') });
      process.exitCode = code;
    } catch (e) {
      console.error(`carrybrain: ${(e as Error).message}`);
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'import-skills') {
    const path = argv.slice(1).find((a, i, all) => !a.startsWith('--') && !all[i - 1]?.startsWith('--'));
    if (!path) { console.error('Usage: carrybrain import-skills <folder or SKILL.md> [--url URL --token T]'); process.exitCode = 1; return; }
    try {
      const settings = resolveSettings({ cwd: process.cwd(), url: flag(args, 'url'), token: flag(args, 'token') });
      process.exitCode = await runImportSkills({ settings, path });
    } catch (e) {
      console.error(`carrybrain: ${(e as Error).message}`);
      process.exitCode = 1;
    }
    return;
  }

  const { judge, note } = judgeFromEnv();
  if (note && cmd === 'serve') console.error(`carrybrain: ${note}`);
  const tenancy = new Tenancy(cfg.dataDir, judge);

  if (cmd === 'serve') {
    if (args.includes('--stdio')) {
      // A restore that didn't finish is finished before any token is checked (src/backup.ts finishPending).
      try { new NodeBackups(tenancy).finishPending(); } catch (e) {
        console.error(`carrybrain: a restore could not be finished, so no agent can connect yet: ${(e as Error).message}`); process.exit(1);
      }
      const who = tenancy.authenticate(flag(args, 'token') ?? process.env.CARRYBRAIN_TOKEN);
      if (!who) { console.error('carrybrain: --stdio needs a valid --token or CARRYBRAIN_TOKEN.'); process.exit(1); }
      const server = buildMcpServer(who.brain, who.agent);
      await server.connect(new StdioServerTransport());
      console.error(`carrybrain: stdio MCP for agent "${who.agent.name}"`);
      return;
    }
    const backups = new NodeBackups(tenancy);
    const app = createApp(cfg, tenancy, { backups, autoSnapshot: true });
    backups.start();
    void backups.maybeSnapshot();
    app.listen(cfg.port, cfg.host, () => {
      console.log(`CarryBrain (${cfg.mode}) on http://${cfg.host}:${cfg.port}`);
      console.log(`MCP endpoint: ${mcpUrl(cfg)}   Data: ${cfg.dataDir}`);
      if (cfg.mode === 'self-host' && !cfg.adminPassword) console.log('No ADMIN_PASSWORD set: the web UI is open to this machine only.');
    });
    const stop = () => { backups.stop(); app.close(); tenancy.close(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  try {
    if (cmd === 'agent' && sub === 'add') {
      const name = rest.find((a, i) => !a.startsWith('--') && !rest[i - 1]?.startsWith('--'));
      const kind = (flag(args, 'kind') ?? 'other') as AgentKind;
      if (!name) throw new Error('Usage: carrybrain agent add <name> [--kind K] [--scope read|write]');
      if (!AGENT_KINDS.includes(kind)) throw new Error(`--kind must be one of ${AGENT_KINDS.join(', ')}`);
      const { agent, token } = tenancy.createAgent(userId, { name, kind, scope: (flag(args, 'scope') ?? 'write') as Scope });
      const snippet = buildSnippets(mcpUrl(cfg), token, NODE_CLI_COMMAND).find((s) => s.client === snippetClientFor(kind))!;
      console.log(`Added agent #${agent.id} "${agent.name}" (${agent.kind}, ${agent.scope}).\n`);
      console.log(`Token (shown once, store it now):\n  ${token}\n`);
      console.log(`MCP URL: ${mcpUrl(cfg)}\n`);
      console.log(`${snippet.title}${snippet.verified ? '' : ' (UNVERIFIED snippet)'}:\n${snippet.steps.map((s) => `  - ${s}`).join('\n')}\n\n${snippet.code}\n`);
      if (snippet.note) console.log(`Note: ${snippet.note}`);
      if (snippet.file_sync) {
        const fs = snippet.file_sync;
        console.log(`\n${fs.title}:\n${fs.steps.map((s) => `  - ${s}`).join('\n')}\n\n${fs.code}\n`);
      }
    } else if (cmd === 'agent' && sub === 'list') {
      const agents = tenancy.openBrain(userId).listAgents();
      if (!agents.length) console.log('No agents yet. Add one with: carrybrain agent add <name> --kind <kind>');
      for (const a of agents) {
        console.log(`#${a.id}  ${a.name}  (${a.kind}, ${a.scope})  learned ${a.learned_count}  last seen ${a.last_seen_at ?? 'never'}${a.revoked_at ? '  REVOKED' : ''}`);
      }
    } else if (cmd === 'agent' && sub === 'revoke') {
      const id = Number(rest[0]);
      if (!id) throw new Error('Usage: carrybrain agent revoke <id>');
      const a = tenancy.revokeAgent(userId, id);
      console.log(`Revoked agent #${a.id} "${a.name}". Its token stops working now.`);
    } else if (cmd === 'backup') {
      const backups = new NodeBackups(tenancy);
      const snap = await backups.snapshot(userId);
      console.log(`Wrote ${snap.file} (${Math.round(snap.bytes / 1024)} KB).`);
      const out = flag(args, 'out');
      if (out) { copyFileSync(snap.file, out); console.log(`Copied to ${out}`); }
    } else if (cmd === 'restore') {
      const backups = new NodeBackups(tenancy);
      if (args.includes('--list')) {
        const list = await backups.listRestorePoints(userId);
        for (const p of list.points) {
          const c = p.counts ? `  ${p.counts.facts} facts, ${p.counts.skills} skills, ${p.counts.routines} routines` : '';
          console.log(`${p.id.padEnd(16)}  ${p.label}${c}`);
        }
        console.log(list.undo ? `\nThe last restore (${list.undo.label}) can be undone until ${list.undo.undo_until}: carrybrain restore --undo` : '\nNo restore to undo.');
      } else if (args.includes('--undo')) {
        const r = await backups.undoRestore(userId);
        console.log(`Undid the last restore. The brain is back to ${r.restore.label}.`);
      } else {
        const target = argv.slice(1).find((a, i, all) => !a.startsWith('--') && !all[i - 1]?.startsWith('--'));
        if (!target) throw new Error('Usage: carrybrain restore <YYYY-MM-DD | FILE.sqlite> | --list | --undo');
        const r = /^\d{4}-\d{2}-\d{2}$/.test(target)
          ? await backups.restoreTo(userId, `day:${target}`)
          : backups.restoreFile(userId, resolve(target), { kind: 'restore', point: `file:${target.split(/[\\/]/).pop()}`, label: target });
        console.log(`Restored the brain to ${r.restore.label}. Undo with: carrybrain restore --undo (until ${r.restore.undo_until})`);
      }
    } else if (cmd === 'export') {
      const format = flag(args, 'format') ?? 'md';
      const brain = tenancy.openBrain(userId);
      const out = format === 'json' ? JSON.stringify(brain.exportJson(), null, 2) : brain.exportMarkdown();
      const file = flag(args, 'out');
      if (file) { writeFileSync(file, out); console.log(`Wrote ${file}`); } else process.stdout.write(out);
    } else {
      console.log(HELP);
      process.exitCode = 1;
    }
  } catch (e) {
    console.error(`carrybrain: ${(e as Error).message}`);
    process.exitCode = 1;
  } finally {
    tenancy.close();
  }
}

void main(process.argv.slice(2));
