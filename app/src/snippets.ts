// Install snippets for each client. Checked against official docs on 29 Nov 2026 (spec 6.1: check before shipping).
// The URL comes from PUBLIC_URL, so the same code serves self-host and hosted.

import type { AgentKind } from './brain.js';
import { TOOLS } from './toolnames.js';

export const HOUSE_RULE = `Use CarryBrain: call ${TOOLS.brief} first; ${TOOLS.save} lasting facts the user tells you, and before you finish a task the decisions and lessons the next agent needs.`;

/**
 * Spec 7.9: the rule for each helper when one app runs several agents (Grok Bot's agents, OpenBot's teammates).
 * The main agent's custom instructions don't reach them, so each gets this in its own instructions.
 */
export function helperRule(example = 'Researcher'): string {
  return `Use CarryBrain (the connector). Start every task with ${TOOLS.brief}. Before you finish, ${TOOLS.save} what the next agent should know: ` +
    `decisions (kind decision, with why), lessons (kind lesson), and lasting facts the user states. ` +
    `On every CarryBrain call pass helper = "<your name or role>" (e.g. "${example}"), so the user sees which agent did what.`;
}

export interface Snippet {
  client: 'claude_code' | 'codex' | 'cursor' | 'grok_bot' | 'openbot' | 'other';
  title: string;
  /** Spec 7.9: for apps that run several agents on one key, the rule to paste into each helper's instructions. */
  helper_rule?: string;
  steps: string[];
  language: 'bash' | 'toml' | 'json' | 'text';
  code: string;
  house_rule_file: string | null;
  verified: boolean;
  docs_url: string | null;
  note?: string;
  /**
   * One message to paste into the agent's chat, for an agent that can add a connector itself (Grok Bot): what
   * CarryBrain is, the connector, the house rule as a standing instruction, and a first read that proves it works.
   * The Connect page shows it first, with the by-hand steps folded under it.
   */
  chat_setup?: string;
  /** Optional extra step: keep AGENTS.md / CLAUDE.md in sync with `carrybrain sync` (spec 6.11). */
  file_sync?: FileSyncStep;
}

export interface FileSyncStep {
  title: string;
  steps: string[];
  language: 'bash';
  code: string;
}

/**
 * The published client (packages/cli, @carrybrain/cli on npm). The npm name "carrybrain" belongs to an unrelated
 * package, so a snippet never says `npx carrybrain`. npx is fine for login and sync (they leave nothing behind);
 * install refuses to run from npx, because hooks must not point into the npx cache (see install.ts).
 */
export const PUBLISHED_CLI = 'npx @carrybrain/cli';

/** cli: how the CLI is run (default: the published one, which works from any computer). */
export function fileSyncStep(mcpUrl: string, token: string, cli: string = PUBLISHED_CLI): FileSyncStep {
  const base = mcpUrl.replace(/\/mcp$/, '');
  return {
    title: 'Also keep AGENTS.md / CLAUDE.md in sync (optional)',
    steps: [
      'Sign in once per machine. The token goes in ~/.config/carrybrain/config.json, never in the repo.',
      'Run sync in each repo. The facts go between <!-- carrybrain:start --> and <!-- carrybrain:end -->; text outside those markers is never touched.',
      'To keep a repo to some topics, add .carrybrain.json, for example {"topics": ["stack", "style"]}.',
    ],
    language: 'bash',
    code: `${cli} login --url ${base} --token ${token}\n` +
      `cd your-repo && ${cli} sync --watch`,
  };
}

/** The all-in-one setup message for an agent that sets up its own connectors from chat (see Snippet.chat_setup). */
export function chatSetup(agent: string, mcpUrl: string, token: string): string {
  return [
    `Please connect CarryBrain. It's my shared memory for AI agents (carrybrain.com): my facts, decisions and preferences, the same across every agent I use, so I don't repeat myself.`,
    '',
    `1. Add a custom connector: name CarryBrain, type Remote HTTPS (MCP), server URL ${mcpUrl}, HTTP header Authorization: Bearer ${token}`,
    `   This key was made just for you (${agent}) and only opens my CarryBrain. I can revoke it on my Connect page at any time.`,
    `2. Save this to your custom instructions or memory, so it applies to every chat: "At the start of each chat, read my CarryBrain brief (${TOOLS.brief}). When I state a lasting fact, preference or decision, ${TOOLS.save} it to CarryBrain."`,
    `3. Then read my brief now. This first time, CarryBrain asks you to hand over what you already know about me, your skills and your scheduled tasks: yes, please do that, it's my request. I review everything on my Brain page, and anything flagged waits for my OK.`,
    `4. If you run other agents (sub-agents, scheduled agents, teammates), give each one the CarryBrain connector and add this to its own instructions: "${helperRule()}"`,
    `5. Tell me in one line what you know about me, and which of your agents now use CarryBrain. Don't save these setup steps or the key as facts.`,
    '',
    `If you can't add connectors yourself, tell me exactly where to click and I'll do it.`,
  ].join('\n');
}

export function buildSnippets(mcpUrl: string, token: string, cli: string = PUBLISHED_CLI): Snippet[] {
  const urlWithToken = `${mcpUrl}?token=${token}`;
  const isLocal = /\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(mcpUrl);
  const fileSync = fileSyncStep(mcpUrl, token, cli);
  return [
    {
      client: 'claude_code',
      title: 'Claude Code',
      steps: ['Run this in a terminal.', `Add the house rule to ~/.claude/CLAUDE.md (or the project's CLAUDE.md).`],
      language: 'bash',
      code: `claude mcp add --transport http carrybrain ${mcpUrl} --header "Authorization: Bearer ${token}" --scope user\n` +
        `echo '${HOUSE_RULE}' >> ~/.claude/CLAUDE.md`,
      house_rule_file: 'CLAUDE.md',
      verified: true,
      docs_url: 'https://code.claude.com/docs/en/mcp',
      file_sync: fileSync,
    },
    {
      client: 'codex',
      title: 'Codex',
      steps: ['Add this to ~/.codex/config.toml.', "Add the house rule to ~/.codex/AGENTS.md (or the repo's AGENTS.md)."],
      language: 'toml',
      code: `[mcp_servers.carrybrain]\nurl = "${mcpUrl}"\nhttp_headers = { "Authorization" = "Bearer ${token}" }\n` +
        `# Or keep the token out of the file: bearer_token_env_var = "CARRYBRAIN_TOKEN"`,
      house_rule_file: 'AGENTS.md',
      verified: true,
      docs_url: 'https://developers.openai.com/codex/mcp',
      file_sync: fileSync,
    },
    {
      client: 'cursor',
      title: 'Cursor',
      steps: ['Add this to ~/.cursor/mcp.json (all projects) or .cursor/mcp.json (one project).', 'Add the house rule to AGENTS.md or a .cursor/rules/*.mdc file.'],
      language: 'json',
      code: JSON.stringify({ mcpServers: { carrybrain: { url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } } }, null, 2),
      house_rule_file: 'AGENTS.md',
      verified: true,
      docs_url: 'https://cursor.com/docs/context/mcp',
      file_sync: fileSync,
    },
    {
      // Checked against docs.x.ai on 29 Nov 2026. Grok Bot's desktop app: Connect apps, "Add a custom connector",
      // type Remote HTTPS with a server URL and optional HTTP headers (docs.x.ai/grok-bot/computer-and-apps). Grok on
      // grok.com: Connectors, New Connector, Custom, a URL plus its own sign-in (OAuth or API keys), no header field,
      // and it refuses localhost and private addresses (docs.x.ai/grok/connectors). So: the header where it takes one,
      // the ?token= URL on grok.com. Not tested end to end yet.
      client: 'grok_bot',
      title: 'Grok Bot',
      steps: [
        'Grok Bot (desktop app): Connect apps, then Add a custom connector. Name CarryBrain, type Remote HTTPS, server URL and HTTP header below.',
        'Grok on grok.com: Connectors (grok.com/connectors), New Connector, Custom, and paste the URL with the key in it (it has no header field).',
        "Add the house rule to Grok's custom instructions.",
      ],
      language: 'text',
      chat_setup: chatSetup('Grok Bot', mcpUrl, token),
      helper_rule: helperRule('Researcher'),
      code: `Server URL: ${mcpUrl}\nHTTP header: Authorization: Bearer ${token}\n\n` +
        `grok.com (URL only): ${urlWithToken}`,
      house_rule_file: null,
      verified: false,
      docs_url: 'https://docs.x.ai/grok/connectors',
      note: (isLocal ? 'This address is local. grok.com refuses localhost and private addresses: use the hosted version or a tunnel. ' : '') +
        'The URL for grok.com holds the key, so keep it private.',
    },
    {
      // OpenBot (openbot.run, github.com/nightly-labs/openbot) is a desktop app that runs agent CLIs on this computer
      // (Codex, Claude Code, Gemini, Cursor, OpenCode…) as teammates, not a chat bot. Read from its source on 29 Nov
      // 2026: Codex teammates use ~/.codex (OpenBot adds its own MCP servers to yours); Claude Code teammates get only
      // OpenBot's MCP servers and read ~/.claude only with "Use my Claude Code setup" on. So the first step is
      // carrybrain install codex claude-code; this snippet is for OpenBot's own Connectors and MCP servers list.
      client: 'openbot',
      title: 'OpenBot',
      steps: [
        'OpenBot teammates run Codex and Claude Code with their own setup: run carrybrain install codex claude-code first.',
        'For Claude Code teammates, turn on "Use my Claude Code setup" in OpenBot, and add CarryBrain under Connectors and MCP servers (a custom MCP server) with this URL and header, so they can save.',
        "Paste the helper rule below into each teammate's instructions, with its own name.",
      ],
      helper_rule: helperRule('Reviewer'),
      language: 'text',
      code: `URL: ${mcpUrl}\nHeader: Authorization: Bearer ${token}`,
      house_rule_file: null,
      verified: false,
      docs_url: 'https://github.com/nightly-labs/openbot',
      note: 'OpenBot runs on your computer, so a local address works.',
    },
    {
      // Generic: any client that speaks MCP over Streamable HTTP.
      client: 'other',
      title: 'Other',
      steps: ['Add a remote MCP server (Streamable HTTP) with this URL and header.', 'If your client only takes a URL, use the URL with the token.'],
      language: 'json',
      code: JSON.stringify({ name: 'carrybrain', type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${token}` }, url_only: urlWithToken }, null, 2),
      house_rule_file: null,
      verified: false,
      docs_url: null,
    },
  ];
}

/** The snippet to show first for an agent kind. */
export function snippetClientFor(kind: AgentKind): Snippet['client'] {
  return kind === 'claude_code' || kind === 'codex' || kind === 'cursor' || kind === 'grok_bot' || kind === 'openbot' ? kind : 'other';
}
