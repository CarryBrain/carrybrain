// The line that closes every brief (spec 6.21, "save what's lasting"): what the agent should do as it works. The same
// text reaches MCP get_brief and the session-start hook (GET /agent/brief?format=text). Pure, so the CLI can bundle it.

import { TOOLS } from './toolnames.js';

export const BRIEF_CLOSING =
  `As you work: ${TOOLS.save} lasting facts and decisions the user states (not chat details); after choosing between options, ` +
  `a decision with its why; once a bug or mistake is understood, a lesson. ` +
  `If you stop before the task is done, leave a ${TOOLS.handoff} for the next agent: what is done, the next step, the files.`;

/** Claude Code's PreCompact hook prints this; it becomes an instruction for the compaction summary. */
export const PRECOMPACT_NOTE =
  `Before compacting: ${TOOLS.save} any lasting facts, decisions (with why) and lessons from this session to CarryBrain, and if the task is ` +
  `unfinished, leave a CarryBrain ${TOOLS.handoff} (what is done, the next step, the files). Keep CarryBrain fact ids in the summary.`;

/** For agents that read only when asked (Grok Bot, OpenBot, chat apps): the Connect page's "Copy prompt". */
export const READ_PROMPT =
  `Before you answer, read my CarryBrain brief (${TOOLS.brief}). As we work, ${TOOLS.save} lasting facts and decisions I state, ` +
  `and if we stop before the task is done, leave a ${TOOLS.handoff}.`;
