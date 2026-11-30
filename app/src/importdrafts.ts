// Scan drafts (spec 6.22) and hook reads (spec 6.21): two small stores next to the brain, in the same database
// (migration 005), so both runtimes (Node and the Durable Object) share them.
//
// Drafts: `carrybrain scan` finds what agents already wrote on a computer. The CLI holds only an agent token, and the
// import (POST /api/import) is owner-only, so the scan is handed over as a draft: stored apart from facts, never as
// facts or events, and saved only when the owner presses Save in the browser. A misused agent token can therefore only
// make a draft the owner still has to open and approve. Limits: DRAFT_MAX_BYTES, DRAFT_MAX_ITEMS, a 24-hour life,
// DRAFT_MAX_PENDING waiting per brain and DRAFT_PER_HOUR per agent. Lines that look like secrets are dropped before
// anything is stored, so a secret never reaches the disk even for a day.
//
// Hook reads: GET /agent/brief?format=text&via=hook records which client read the brief through its session-start
// hook, so the Connect page's "Reads every session" is only shown once that really happened.

import type { AgentRow, Brain } from './brain.js';
import { HttpError } from './errors.js';
import { detectSecret } from './rules.js';
import { TOOLS } from './toolnames.js';

export const DRAFT_MAX_BYTES = 2_000_000;
export const DRAFT_MAX_ITEMS = 2000;
export const DRAFT_TTL_MS = 24 * 3600_000;
export const DRAFT_MAX_PENDING = 3;
export const DRAFT_PER_HOUR = 10;
const MAX_FILES = 2000;

/** Field caps for one draft entry. The import itself applies the real save limits (500 characters per fact…). */
const CAP = { label: 300, agent: 40, project: 200, kind: 20, text: 2000, topic: 80, name: 200, description: 1000, body: 25_000 };

export interface DraftItem { text: string; topic: string }
export interface DraftSkill { name: string; description: string; body: string }
export interface DraftFile { label: string; agent: string; project: string | null; kind: string; items: DraftItem[]; skills: DraftSkill[] }
export interface DraftView {
  id: string; created_at: string; expires_at: string; items: number;
  agent: { id: number; name: string; kind: string } | null;
  files: DraftFile[];
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v)).slice(0, max);

/** Checks and cleans a draft body. Throws 400 when it isn't a draft or is over the limits. */
export function cleanDraft(body: unknown): { files: DraftFile[]; items: number; dropped: number } {
  const files = (body as { files?: unknown })?.files;
  if (!Array.isArray(files)) throw new HttpError(400, 'files must be an array of { label, agent, items, skills }.');
  if (files.length > MAX_FILES) throw new HttpError(400, `At most ${MAX_FILES} files per draft.`);
  let items = 0;
  let dropped = 0;
  const out: DraftFile[] = [];
  for (const f of files as Array<Record<string, unknown>>) {
    if (!f || typeof f !== 'object') throw new HttpError(400, 'Each file must be an object.');
    if (f.items !== undefined && !Array.isArray(f.items)) throw new HttpError(400, 'items must be an array.');
    if (f.skills !== undefined && !Array.isArray(f.skills)) throw new HttpError(400, 'skills must be an array.');
    const rawItems = (f.items ?? []) as Array<Record<string, unknown>>;
    const rawSkills = (f.skills ?? []) as Array<Record<string, unknown>>;
    items += rawItems.length + rawSkills.length;
    if (items > DRAFT_MAX_ITEMS) throw new HttpError(413, `At most ${DRAFT_MAX_ITEMS} things per draft. Scan fewer folders (--root, --depth).`);
    const clean: DraftFile = {
      label: str(f.label, CAP.label) || 'file', agent: str(f.agent, CAP.agent) || 'other',
      project: f.project ? str(f.project, CAP.project) : null, kind: str(f.kind, CAP.kind) || 'facts',
      items: [], skills: [],
    };
    for (const i of rawItems) {
      const text = str(i?.text, CAP.text).trim();
      if (!text) continue;
      if (detectSecret(text)) { dropped++; continue; }
      clean.items.push({ text, topic: str(i?.topic, CAP.topic).trim() || 'general' });
    }
    for (const k of rawSkills) {
      const skill = { name: str(k?.name, CAP.name).trim(), description: str(k?.description, CAP.description).trim(), body: str(k?.body, CAP.body) };
      if (!skill.name && !skill.body) continue;
      if (detectSecret(`${skill.name}\n${skill.description}\n${skill.body}`)) { dropped++; continue; }
      clean.skills.push(skill);
    }
    if (clean.items.length || clean.skills.length) out.push(clean);
  }
  return { files: out, items: out.reduce((n, f) => n + f.items.length + f.skills.length, 0), dropped };
}

function newId(): string {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export const DRAFT_ID = /^[0-9a-f]{24}$/;

/** agent id -> creation times (ms) in the last hour. Per brain object, like Brain's own write limits. */
const created = new WeakMap<Brain, Map<number, number[]>>();

/** Deletes expired drafts. Runs before every draft read or write, and from the daily upkeep. */
export function pruneDrafts(brain: Brain): number {
  return brain.db.prepare('DELETE FROM import_drafts WHERE expires_at <= ?').run(brain.now()).changes;
}

/** POST /agent/import-drafts: stores a draft for the owner's preview. Write agents only. */
export function createDraft(brain: Brain, agent: AgentRow, body: unknown, bytes: number): { id: string; expires_at: string; items: number; dropped: number } {
  brain.requireWrite(agent);
  if (bytes > DRAFT_MAX_BYTES) throw new HttpError(413, 'Draft too large (2 MB at most). Scan fewer folders (--root, --depth).');
  const { files, items, dropped } = cleanDraft(body);
  if (!items) throw new HttpError(400, 'Nothing to send: the draft has no facts or skills.');
  pruneDrafts(brain);
  const pending = Number(brain.db.prepare('SELECT COUNT(*) FROM import_drafts').pluck().get());
  if (pending >= DRAFT_MAX_PENDING) {
    throw new HttpError(429, `${DRAFT_MAX_PENDING} scans already wait for you. Open them in CarryBrain (More, Import) or wait a day, then scan again.`, { 'Retry-After': '3600' });
  }
  const t = brain.ms();
  const perAgent = created.get(brain) ?? new Map<number, number[]>();
  created.set(brain, perAgent);
  const recent = (perAgent.get(agent.id) ?? []).filter((x) => t - x < 3600_000 && x <= t);
  if (recent.length >= DRAFT_PER_HOUR) throw new HttpError(429, 'Too many scans from this agent. Try again in an hour.', { 'Retry-After': '3600' });
  recent.push(t);
  perAgent.set(agent.id, recent);
  const id = newId();
  const json = JSON.stringify({ source: 'scan', files });
  const expires = new Date(t + DRAFT_TTL_MS).toISOString();
  brain.db.prepare('INSERT INTO import_drafts (id, agent_id, created_at, expires_at, items, bytes, body) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, agent.id, brain.now(), expires, items, json.length, json);
  return { id, expires_at: expires, items, dropped };
}

/** GET /api/import-drafts/:id (owner session). 404 when it doesn't exist or has expired. */
export function getDraft(brain: Brain, id: string): DraftView {
  if (!DRAFT_ID.test(id)) throw new HttpError(404, 'This scan is not here any more. It may have been saved, cancelled or expired (after 24 hours).');
  pruneDrafts(brain);
  const row = brain.db.prepare('SELECT * FROM import_drafts WHERE id = ?').get(id) as
    { id: string; agent_id: number; created_at: string; expires_at: string; items: number; body: string } | undefined;
  if (!row) throw new HttpError(404, 'This scan is not here any more. It may have been saved, cancelled or expired (after 24 hours).');
  const a = brain.getAgent(row.agent_id);
  const body = JSON.parse(row.body) as { files: DraftFile[] };
  return {
    id: row.id, created_at: row.created_at, expires_at: row.expires_at, items: row.items,
    agent: a ? { id: a.id, name: a.name, kind: a.kind } : null, files: body.files,
  };
}

/**
 * GET /api/import-drafts (owner session): the newest scan still waiting, without its contents, for the Brain page's
 * first run ("We found 23 things your agents already know"). null when none waits.
 */
export function latestDraft(brain: Brain): { draft: { id: string; created_at: string; expires_at: string; items: number; agent: { id: number; name: string; kind: string } | null } | null; waiting: number } {
  pruneDrafts(brain);
  const rows = brain.db.prepare('SELECT id, agent_id, created_at, expires_at, items FROM import_drafts ORDER BY created_at DESC, rowid DESC').all() as
    Array<{ id: string; agent_id: number; created_at: string; expires_at: string; items: number }>;
  const row = rows[0];
  if (!row) return { draft: null, waiting: 0 };
  const a = brain.getAgent(row.agent_id);
  return {
    draft: { id: row.id, created_at: row.created_at, expires_at: row.expires_at, items: row.items, agent: a ? { id: a.id, name: a.name, kind: a.kind } : null },
    waiting: rows.length,
  };
}

/** DELETE /api/import-drafts/:id (owner session): after Save or Cancel. */
export function deleteDraft(brain: Brain, id: string): { deleted: boolean } {
  if (!DRAFT_ID.test(id)) return { deleted: false };
  return { deleted: brain.db.prepare('DELETE FROM import_drafts WHERE id = ?').run(id).changes > 0 };
}

// ---------------------------------------------------------------- hook reads (spec 6.21)

/**
 * The clients `carrybrain install` writes a session-start hook for, plus openbot: a Claude Code or Codex session that
 * OpenBot started (its processes carry OPENBOT_AGENT_PROCESS=1, src/install.ts runHookBrief). Anything else is "other".
 */
export const HOOK_CLIENTS = ['claude-code', 'codex', 'cursor', 'gemini', 'vscode', 'openbot'] as const;
export const cleanHookClient = (c: string | null | undefined): string => {
  const v = String(c ?? '').trim().toLowerCase();
  return (HOOK_CLIENTS as readonly string[]).includes(v) ? v : 'other';
};

/** agent:client -> last write (ms): last_at is written at most once a minute, like last_seen_at. */
const hookWritten = new WeakMap<Brain, Map<string, number>>();

/** A brief read through a session-start hook. */
export function recordHookRead(brain: Brain, agent: AgentRow, client: string): void {
  const t = brain.ms();
  const seen = hookWritten.get(brain) ?? new Map<string, number>();
  hookWritten.set(brain, seen);
  const key = `${agent.id}:${client}`;
  const last = seen.get(key);
  if (last !== undefined && t - last < 60_000 && t >= last) return;
  seen.set(key, t);
  brain.db.prepare(`INSERT INTO agent_hooks (agent_id, client, first_at, last_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(agent_id, client) DO UPDATE SET last_at = excluded.last_at`).run(agent.id, client, brain.now(), brain.now());
}

/** For GET /api/agents: every hook read seen, by agent and client. */
export function hookReads(brain: Brain): Array<{ agent_id: number; client: string; first_at: string; last_at: string }> {
  return brain.db.prepare('SELECT agent_id, client, first_at, last_at FROM agent_hooks ORDER BY agent_id, client').all() as
    Array<{ agent_id: number; client: string; first_at: string; last_at: string }>;
}

/** Claude Code caps hook output at 10,000 characters (longer goes to a file). The text brief stays under this. */
export const TEXT_BRIEF_MAX = 9000;

/** The brief as plain text, cut at a line under TEXT_BRIEF_MAX when it is ever longer. */
export function capBrief(text: string, max = TEXT_BRIEF_MAX): string {
  if (text.length <= max) return text;
  const note = `\n\n(The brief was cut to fit. Call ${TOOLS.brief} for the rest.)`;
  const cut = text.slice(0, max - note.length);
  const nl = cut.lastIndexOf('\n');
  return (nl > max / 2 ? cut.slice(0, nl) : cut) + note;
}
