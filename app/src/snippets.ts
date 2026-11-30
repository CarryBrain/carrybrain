// Install snippets for each client. Checked against official docs on 29 Nov 2026 (spec 6.1: check before shipping).
// The URL comes from PUBLIC_URL, so the same code serves self-host and hosted.

import type { AgentKind } from './brain.js';

export const HOUSE_RULE = 'Use CarryBrain: read the brief first; save lasting facts the user tells you.';

export interface Snippet {
  client: 'claude_code' | 'codex' | 'cursor' | 'grok_bot' | 'openbot' | 'other';
  title: string;
  steps: string[];
  language: 'bash' | 'toml' | 'json' | 'text';
  code: string;
  house_rule_file: string | null;
  verified: boolean;
  docs_url: string | null;
  note?: string;
  /** Optional extra step: keep AGENTS.md / CLAUDE.md in sync with `carrybrain sync` (spec 6.11). */
  file_sync?: FileSyncStep;
}

export interface FileSyncStep {
  title: string;
  steps: string[];
  language: 'bash';
  code: string;
}

// TODO(npm): the npm name "carrybrain" belongs to an unrelated package (checked 29 Nov 2026), so the
// snippet must not say `npx carrybrain`. Until our CLI is published under its own name, the Node server passes
// its own dist/cli.js (NODE_CLI_COMMAND in db.ts). The Worker (hosted) has no local install, so it passes null and
// the step says the CLI is coming instead of showing a command that can't run. Pass `npx <published-name>` once it ships.
export const CLI_COMING_SOON = 'File sync needs the CarryBrain CLI (coming soon).';

/** cli: how the CLI is run, or null when there is none to run yet (code is then empty). */
export function fileSyncStep(mcpUrl: string, token: string, cli: string | null): FileSyncStep {
  const base = mcpUrl.replace(/\/mcp$/, '');
  const title = 'Also keep AGENTS.md / CLAUDE.md in sync (optional)';
  if (!cli) return { title, steps: [CLI_COMING_SOON], language: 'bash', code: '' };
  return {
    title,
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

export function buildSnippets(mcpUrl: string, token: string, cli: string | null): Snippet[] {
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
      // PARTLY VERIFIED: docs.x.ai says you ask the Bot in chat to connect an MCP server. How it takes
      // auth headers is not documented, so this uses the ?token= URL. Grok Bot runs in the cloud: it needs
      // a public HTTPS PUBLIC_URL (hosted, or a tunnel such as cloudflared), never localhost.
      client: 'grok_bot',
      title: 'Grok Bot',
      steps: ['Send this message to your Grok Bot.', 'Then also install the CarryBrain save skill (skills/carrybrain-save.md).'],
      language: 'text',
      code: `Add this MCP server and keep it connected: ${urlWithToken}\n` +
        `Name it CarryBrain. House rule: ${HOUSE_RULE}`,
      house_rule_file: null,
      verified: false,
      docs_url: 'https://docs.x.ai/grok-bot/how-grok-bot-works',
      note: (isLocal ? 'This address is local. Grok Bot runs in the cloud and needs a public HTTPS address (hosted, or a tunnel). ' : '') +
        'Header entry is not documented by xAI, so the token goes in the URL. Keep that URL private.',
    },
    {
      // Confirmed by the founder (29 Nov 2026): OpenBot can connect an MCP server when you ask it in chat, like Grok Bot.
      // No public docs, so the manual URL + header form is kept as a fallback below the prompt.
      // OpenBot runs in the cloud: it needs a public HTTPS PUBLIC_URL, never localhost.
      client: 'openbot',
      title: 'OpenBot',
      steps: ['Send this message to your OpenBot.', 'Then also install the CarryBrain save skill (skills/carrybrain-save.md).'],
      language: 'text',
      code: `Add this MCP server and keep it connected: ${urlWithToken}\n` +
        `Name it CarryBrain. House rule: ${HOUSE_RULE}\n\n` +
        `(If your OpenBot asks for a URL and a header instead: URL ${mcpUrl}  Header Authorization: Bearer ${token})`,
      house_rule_file: null,
      verified: false,
      docs_url: null,
      note: (isLocal ? 'This address is local. OpenBot runs in the cloud and needs a public HTTPS address (hosted, or a tunnel). ' : '') +
        'The token is in the message, so keep it private.',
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
