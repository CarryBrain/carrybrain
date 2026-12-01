// The MCP tool names, in one place. Everything that names a tool (the server, the brief, the connect prompts, the
// CLI and its hooks) imports them from here, so a rename is one edit.

export const TOOLS = {
  /** Session-start read: handoff, routines to set up or stop, facts, skills index. */
  brief: 'get_brief',
  /** Find facts. */
  search: 'search',
  /** Save one fact or many, or confirm facts are still true. */
  save: 'save',
  /** Ask to forget a fact (held for the user). */
  forget: 'forget',
  /** Leave or close a project handoff; or take over a routine moved to you. */
  handoff: 'handoff',
  /** Read one skill's steps, or list skills and routines. */
  getSkill: 'get_skill',
  /** Save skills, or list a routine (clean ones live, flagged ones held for the user). */
  saveSkill: 'save_skill',
} as const;

export type ToolName = (typeof TOOLS)[keyof typeof TOOLS];

/** Every tool the MCP server registers, in registration order. */
export const TOOL_NAMES: readonly ToolName[] = Object.values(TOOLS);
