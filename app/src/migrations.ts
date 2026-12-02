// Database migrations as data, so the Node server and the Durable Object apply the same SQL (see runMigrations in sql.ts).
// Append new migrations to the end of a list; never edit one that has shipped. Each runs once, in its own transaction.

export type MigrationSet = 'brain' | 'index' | 'durable_object' | 'restore_log' | 'accounts';
export interface Migration { name: string; sql: string }

/**
 * Device sign-in for the CLI (spec 6.19, src/device.ts): codes waiting for the owner's approval and the attempt log of
 * its rate limits. Kept outside every brain (a restore never rewinds it) and found without knowing the brain: in
 * index.sqlite (Node self-host), the "me" object's storage (Workers self-host) and the user directory (hosted).
 * Both codes are stored hashed. IF NOT EXISTS, and no triggers, so the async (D1) runner can split it.
 */
export const DEVICE_SQL = `
CREATE TABLE IF NOT EXISTS device_codes (
  device_hash  TEXT PRIMARY KEY,               -- sha256 of the device code (the CLI's secret, 256 bits)
  user_hash    TEXT NOT NULL UNIQUE,           -- HMAC of the user code (the 8 letters the person types)
  client_name  TEXT NOT NULL,                  -- "CLI on <hostname>", sent by the CLI
  hostname     TEXT NOT NULL,
  client_ip    TEXT NOT NULL,                  -- where the CLI asked from, shown on the approve page
  created_at   INTEGER NOT NULL,               -- ms
  expires_at   INTEGER NOT NULL,               -- ms, 10 minutes after created_at
  interval_s   INTEGER NOT NULL,               -- polling interval; slow_down adds 5
  last_poll_at INTEGER,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied')),
  brain_id     TEXT,                           -- set only when approved: the approver's brain
  agent_name   TEXT,
  scope        TEXT CHECK (scope IS NULL OR scope IN ('read','write')),
  decided_at   INTEGER
);
CREATE INDEX IF NOT EXISTS device_codes_expires ON device_codes(expires_at);
CREATE TABLE IF NOT EXISTS device_attempts (
  key TEXT NOT NULL,                           -- start-ip:, poll-ip:, look-brain:, look-ip:, approve-brain:
  at  INTEGER NOT NULL                         -- ms
);
CREATE INDEX IF NOT EXISTS device_attempts_key ON device_attempts(key, at);
`;
const deviceMigration: Migration = { name: 'device_codes.sql', sql: DEVICE_SQL };

const brain: Migration[] = [
  {
    name: '001_init.sql',
    sql: `
-- CarryBrain schema v1. Plain SQL, applied once at startup (see runMigrations in src/sql.ts).

CREATE TABLE agents (
  id             INTEGER PRIMARY KEY,
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('claude_code','codex','cursor','claude_ai','grok_bot','openbot','gemini','perplexity','chatgpt','other')),
  token_hash     TEXT NOT NULL UNIQUE,           -- sha256 hex of the token; the token itself is never stored
  scope          TEXT NOT NULL DEFAULT 'write' CHECK (scope IN ('read','write')),
  created_at     TEXT NOT NULL,
  last_seen_at   TEXT,
  revoked_at     TEXT,
  first_brief_at TEXT,                           -- first-connection flag (spec 6.10)
  learned_count  INTEGER NOT NULL DEFAULT 0      -- "Codex learned 42 things"
);

CREATE TABLE facts (
  id              INTEGER PRIMARY KEY,
  text            TEXT NOT NULL,
  norm            TEXT NOT NULL,                 -- normalised text, for exact-duplicate merge
  topic           TEXT NOT NULL,
  pinned          INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL CHECK (status IN ('live','held','replaced','forgotten')),
  action          TEXT NOT NULL DEFAULT 'save' CHECK (action IN ('save','forget')),  -- 'forget' rows are held forget requests from agents
  source_agent_id INTEGER REFERENCES agents(id), -- NULL means the user
  source_kind     TEXT NOT NULL CHECK (source_kind IN ('user','agent','tool_output','web')),
  source_excerpt  TEXT,
  replaces_id     INTEGER REFERENCES facts(id),  -- history link; for forget requests, the fact to forget
  flag_reason     TEXT,
  use_count       INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  decided_at      TEXT,
  decided_by      TEXT                           -- 'user', or 'agent:<id>' for automatic newest-wins replacements
);
CREATE INDEX facts_status_topic ON facts(status, topic);
CREATE INDEX facts_norm ON facts(norm);
CREATE INDEX facts_replaces ON facts(replaces_id);

CREATE TABLE fact_sources (
  id          INTEGER PRIMARY KEY,
  fact_id     INTEGER NOT NULL REFERENCES facts(id),
  agent_id    INTEGER REFERENCES agents(id),    -- NULL means the user
  source_kind TEXT NOT NULL,
  excerpt     TEXT,
  at          TEXT NOT NULL
);
CREATE INDEX fact_sources_fact ON fact_sources(fact_id);

CREATE TABLE events (
  id        INTEGER PRIMARY KEY,
  agent_id  INTEGER REFERENCES agents(id),      -- NULL means the user
  action    TEXT NOT NULL,                      -- read_brief|search|save|refused|forget|approve|dismiss|edit|pin|restore|undo|export|import|agent_add|agent_update|agent_revoke
  fact_id   INTEGER REFERENCES facts(id),
  detail    TEXT,                               -- JSON: status changes for undo. Never holds refused text.
  at        TEXT NOT NULL,
  undone_at TEXT
);
CREATE INDEX events_agent_at ON events(agent_id, at);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO settings (key, value) VALUES ('timezone', 'UTC');

-- Full-text search over facts (external content table kept in sync by triggers).
CREATE VIRTUAL TABLE facts_fts USING fts5(text, topic, content='facts', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER facts_ai AFTER INSERT ON facts BEGIN
  INSERT INTO facts_fts(rowid, text, topic) VALUES (new.id, new.text, new.topic);
END;
CREATE TRIGGER facts_ad AFTER DELETE ON facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, text, topic) VALUES ('delete', old.id, old.text, old.topic);
END;
CREATE TRIGGER facts_au AFTER UPDATE OF text, topic ON facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, text, topic) VALUES ('delete', old.id, old.text, old.topic);
  INSERT INTO facts_fts(rowid, text, topic) VALUES (new.id, new.text, new.topic);
END;
`,
  },
  {
    name: '002_handoff_freshness.sql',
    sql: `
-- Phase 3a: handoff and freshness (spec 5, 6.16, 6.17).
-- Additive only, so an existing brain file migrates in place on the next start:
-- one new table, and new columns that are nullable or have a default. No table is rebuilt,
-- no CHECK constraint changes, nothing is deleted. Runs in one transaction (runMigrations in src/sql.ts).

-- Freshness. last_confirmed_at is backfilled from created_at; expires_at stays NULL for old facts.
-- An expired fact becomes status 'replaced' with flag_reason 'expired' (the status CHECK is not widened).
ALTER TABLE facts ADD COLUMN last_confirmed_at TEXT;
ALTER TABLE facts ADD COLUMN expires_at TEXT;
UPDATE facts SET last_confirmed_at = created_at WHERE last_confirmed_at IS NULL;
CREATE INDEX facts_expires ON facts(expires_at) WHERE expires_at IS NOT NULL;

-- Scope columns from spec 5 / 6.18, reserved for phase 5 (project scope and private topics). Unused until then.
ALTER TABLE facts ADD COLUMN project TEXT;
ALTER TABLE facts ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN project TEXT;
ALTER TABLE agents ADD COLUMN sees_private INTEGER NOT NULL DEFAULT 0;

-- Handoff: one "where I am" note per project. "Active" = open or picked_up; at most one active per project
-- (a new one replaces the old: status 'replaced'). 'held' waits for the user; 'dismissed' is a held one turned down.
CREATE TABLE handoffs (
  id                    INTEGER PRIMARY KEY,
  project               TEXT NOT NULL,
  text                  TEXT NOT NULL,
  from_agent_id         INTEGER REFERENCES agents(id),
  status                TEXT NOT NULL DEFAULT 'open'
                        CHECK (status IN ('open','picked_up','done','expired','replaced','held','dismissed')),
  picked_up_by_agent_id INTEGER REFERENCES agents(id),
  picked_up_at          TEXT,
  flag_reason           TEXT,
  created_at            TEXT NOT NULL,
  expires_at            TEXT NOT NULL,                 -- created_at + 7 days
  closed_at             TEXT,
  closed_by             TEXT                           -- 'user' or 'agent:<id>' (done), 'expiry', 'agent:<id>' (replaced)
);
CREATE INDEX handoffs_project_status ON handoffs(project, status);
CREATE INDEX handoffs_status ON handoffs(status);
`,
  },
  {
    name: '003_skills_routines.sql',
    sql: `
-- Phases 3b and 3c: skills and routines (spec 5, 6.14, 6.15).
-- Additive only: two new tables and their indexes. No existing table, column or CHECK changes, nothing is
-- deleted or backfilled, so an existing brain (Node file or Durable Object) migrates in place on the next start.

-- A skill: how the user does something. Every version is a row; the versions of one skill share root_id (the
-- first version's id), and at most one version per root is live. Agents' new and changed skills wait as 'held'.
CREATE TABLE skills (
  id              INTEGER PRIMARY KEY,
  root_id         INTEGER,                       -- first version's id; set right after the first insert
  name            TEXT NOT NULL,
  slug            TEXT NOT NULL,                 -- from the name: duplicate check and the SKILL.md folder name
  description     TEXT NOT NULL,                 -- one line: when to use it
  body            TEXT NOT NULL,                 -- Markdown steps
  status          TEXT NOT NULL CHECK (status IN ('live','held','replaced','forgotten')),
  source_agent_id INTEGER REFERENCES agents(id), -- NULL means the user
  source_kind     TEXT NOT NULL CHECK (source_kind IN ('user','agent','tool_output','web')),
  via             TEXT,                          -- 'file_import' (carrybrain import-skills); a marker only, grants nothing
  replaces_id     INTEGER REFERENCES skills(id), -- the version this one updates
  flag_reason     TEXT,
  created_at      TEXT NOT NULL,
  went_live_at    TEXT,                          -- first time this version went live: numbers the versions (v1, v2…)
  decided_at      TEXT,
  decided_by      TEXT
);
CREATE INDEX skills_status_slug ON skills(status, slug);
CREATE INDEX skills_root ON skills(root_id);

-- A routine: what happens when, and which agent runs it. CarryBrain only keeps the list; it never runs anything.
CREATE TABLE routines (
  id                  INTEGER PRIMARY KEY,
  name                TEXT NOT NULL,
  norm                TEXT NOT NULL,             -- normalised name, for duplicates
  schedule            TEXT NOT NULL,             -- plain words: "Every Friday 9:00"
  cron                TEXT,                      -- when the agent gave one
  skill_id            INTEGER,                   -- the skill's root_id (stable across its versions), or NULL
  owner_agent_id      INTEGER REFERENCES agents(id), -- the agent that runs it; NULL means the user
  status              TEXT NOT NULL CHECK (status IN ('live','held','replaced','forgotten')),
  source_agent_id     INTEGER REFERENCES agents(id), -- who saved it; NULL means the user
  replaces_id         INTEGER REFERENCES routines(id),
  flag_reason         TEXT,
  handoff_to_agent_id INTEGER REFERENCES agents(id), -- "Move to…": waiting for this agent's routine_handoff_done
  handoff_at          TEXT,
  moved_from_agent_id INTEGER REFERENCES agents(id), -- the last move, for "Moved from Grok Bot"
  moved_at            TEXT,
  stop_agent_id       INTEGER REFERENCES agents(id), -- an agent that must stop running it ("Stop running: …")
  stop_note           TEXT,                      -- why: "moved to OpenBot", "removed by the user"
  stop_told_at        TEXT,                      -- when that agent's brief or list_routines told it
  created_at          TEXT NOT NULL,
  decided_at          TEXT,
  decided_by          TEXT
);
CREATE INDEX routines_status ON routines(status);
CREATE INDEX routines_handoff ON routines(handoff_to_agent_id) WHERE handoff_to_agent_id IS NOT NULL;
CREATE INDEX routines_stop ON routines(stop_agent_id) WHERE stop_agent_id IS NOT NULL;
`,
  },
  {
    name: '004_rows_and_limits.sql',
    sql: `
-- The hosted beta bills every row read and written (Durable Objects SQLite), so the hot paths must not scan the brain.
-- Additive, plus three indexes swapped for wider ones. No table is rebuilt, no CHECK changes, no row is deleted, so a
-- live brain migrates in place in this one transaction. Every index costs one written row per insert, so only the
-- ones a hot path needs are here.

-- One row of bookkeeping, kept by the triggers below (so a rolled-back write, a restore or a raw SQL insert can never
-- leave it wrong):
--   version     bumped, to at least the time in ms, by every change to what agents read or a backup holds. The sync
--               ETag (GET /agent/brief) and the skip-unchanged nightly backup compare it.
--   facts_rows  every facts row, older versions and forget requests included (the storage cap, limit_storage)
--   facts_open  live and held saves (the facts cap, limit_facts)
--   facts_held  held rows, saves and forget requests ("needs a look")
--   stale_*     the weekly "Still true?" pick (Brain.staleFact), so it never scans events or facts per page load
--   pruned_to   events up to this id have had their old read-only rows pruned (Brain.pruneEvents)
CREATE TABLE brain_state (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  version          INTEGER NOT NULL,
  facts_rows       INTEGER NOT NULL,
  facts_open       INTEGER NOT NULL,
  facts_held       INTEGER NOT NULL,
  stale_fact_id    INTEGER,
  stale_picked_at  TEXT,
  stale_checked_at TEXT,
  pruned_to        INTEGER NOT NULL DEFAULT 0
);
INSERT INTO brain_state (id, version, facts_rows, facts_open, facts_held, stale_fact_id, stale_picked_at)
SELECT 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
  (SELECT COUNT(*) FROM facts),
  (SELECT COUNT(*) FROM facts WHERE action = 'save' AND status IN ('live','held')),
  (SELECT COUNT(*) FROM facts WHERE status = 'held'),
  (SELECT fact_id FROM events WHERE action = 'stale_pick' ORDER BY id DESC LIMIT 1),
  (SELECT at FROM events WHERE action = 'stale_pick' ORDER BY id DESC LIMIT 1);

-- Live facts per topic (the sidebar, the judge's topic list), kept by the same triggers. Rows at 0 stay; readers skip them.
CREATE TABLE topic_counts (
  topic TEXT PRIMARY KEY,
  live  INTEGER NOT NULL
) WITHOUT ROWID;
INSERT INTO topic_counts (topic, live) SELECT topic, COUNT(*) FROM facts WHERE status = 'live' AND action = 'save' GROUP BY topic;

CREATE TRIGGER facts_state_ai AFTER INSERT ON facts BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
    facts_rows = facts_rows + 1,
    facts_open = facts_open + (new.action = 'save' AND new.status IN ('live','held')),
    facts_held = facts_held + (new.status = 'held')
  WHERE id = 1;
  INSERT INTO topic_counts (topic, live) SELECT new.topic, 1 WHERE new.status = 'live' AND new.action = 'save'
    ON CONFLICT(topic) DO UPDATE SET live = live + 1;
END;
CREATE TRIGGER facts_state_ad AFTER DELETE ON facts BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
    facts_rows = facts_rows - 1,
    facts_open = facts_open - (old.action = 'save' AND old.status IN ('live','held')),
    facts_held = facts_held - (old.status = 'held')
  WHERE id = 1;
  UPDATE topic_counts SET live = live - 1 WHERE topic = old.topic AND old.status = 'live' AND old.action = 'save';
END;
CREATE TRIGGER facts_state_au AFTER UPDATE OF status, topic, action ON facts BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
    facts_open = facts_open - (old.action = 'save' AND old.status IN ('live','held')) + (new.action = 'save' AND new.status IN ('live','held')),
    facts_held = facts_held - (old.status = 'held') + (new.status = 'held')
  WHERE id = 1;
  UPDATE topic_counts SET live = live - 1 WHERE topic = old.topic AND old.status = 'live' AND old.action = 'save';
  INSERT INTO topic_counts (topic, live) SELECT new.topic, 1 WHERE new.status = 'live' AND new.action = 'save'
    ON CONFLICT(topic) DO UPDATE SET live = live + 1;
END;
-- The rest only bumps the version. Not: use_count, agents.last_seen_at and the agents' read counters (no one syncs those).
CREATE TRIGGER facts_version_au AFTER UPDATE OF text, pinned, last_confirmed_at, expires_at, flag_reason ON facts BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER fact_sources_version_ai AFTER INSERT ON fact_sources BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER fact_sources_version_ad AFTER DELETE ON fact_sources BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER handoffs_version_ai AFTER INSERT ON handoffs BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER handoffs_version_au AFTER UPDATE ON handoffs BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER skills_version_ai AFTER INSERT ON skills BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER skills_version_au AFTER UPDATE ON skills BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER routines_version_ai AFTER INSERT ON routines BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER routines_version_au AFTER UPDATE ON routines BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER agents_version_ai AFTER INSERT ON agents BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER agents_version_au AFTER UPDATE OF name, kind, scope, token_hash, revoked_at, first_brief_at ON agents BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER settings_version_ai AFTER INSERT ON settings BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER settings_version_au AFTER UPDATE ON settings BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;

-- get_brief and file sync: live facts, pinned, then most used, then newest. Read with a LIMIT, never sorted in full.
CREATE INDEX facts_brief ON facts(status, action, pinned DESC, use_count DESC, created_at DESC, id DESC);
-- The Brain page, a topic at a time (pinned, then newest), and the held count. Replaces facts_status_topic.
CREATE INDEX facts_topic_page ON facts(status, action, topic, pinned DESC, created_at DESC, id DESC);
DROP INDEX facts_status_topic;
-- Expiry runs before every read: only live facts with a date, not every expired one in history.
CREATE INDEX facts_live_expires ON facts(expires_at) WHERE status = 'live' AND expires_at IS NOT NULL;
DROP INDEX facts_expires;
-- The Connect screen's per-agent windows (saves in 7 days, reads and learned today). Replaces events_agent_at; the
-- owner's own events (agent_id NULL) are left out, so they cost no index row.
CREATE INDEX events_agent_action_at ON events(agent_id, action, at) WHERE agent_id IS NOT NULL;
DROP INDEX events_agent_at;
-- A fact's history panel (factDetail). Read-only events carry no fact, so they cost no index row.
CREATE INDEX events_fact ON events(fact_id) WHERE fact_id IS NOT NULL;
-- get_brief's skills list, in name order, read with a LIMIT.
CREATE INDEX skills_live_name ON skills(status, name COLLATE NOCASE, id);

-- All-time counts per agent, so listAgents never counts events (old read-only events are pruned after 30 days).
ALTER TABLE agents ADD COLUMN brief_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN sync_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN refused_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN last_read_at TEXT;
UPDATE agents SET
  brief_count = (SELECT COUNT(*) FROM events e WHERE e.agent_id = agents.id AND e.action = 'read_brief'),
  sync_count = (SELECT COUNT(*) FROM events e WHERE e.agent_id = agents.id AND e.action = 'sync'),
  refused_count = (SELECT COUNT(*) FROM events e WHERE e.agent_id = agents.id AND e.action = 'refused'),
  last_read_at = (SELECT MAX(e.at) FROM events e WHERE e.agent_id = agents.id AND e.action IN ('read_brief','sync'));
`,
  },
  {
    // Spec 6.21 and 6.22. Additive only: two new tables, nothing rebuilt.
    //   agent_hooks    which client (claude-code, codex, cursor…) read the brief through its session-start hook
    //                  (GET /agent/brief?format=text&via=hook), so the Connect page says "Reads every session" honestly.
    //   import_drafts  what carrybrain scan found, waiting for the owner's preview (POST /agent/import-drafts). Never
    //                  facts and never events: the owner saves it through the normal import, then it is deleted.
    //                  Expired rows are pruned (src/importdrafts.ts). No version trigger: agents never read them.
    name: '005_hooks_and_drafts.sql',
    sql: `
CREATE TABLE agent_hooks (
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  client   TEXT NOT NULL,                      -- claude-code, codex, cursor, gemini, vscode
  first_at TEXT NOT NULL,
  last_at  TEXT NOT NULL,
  PRIMARY KEY (agent_id, client)
);
CREATE TABLE import_drafts (
  id         TEXT PRIMARY KEY,                 -- random, 24 hex characters
  agent_id   INTEGER NOT NULL REFERENCES agents(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  items      INTEGER NOT NULL,                 -- facts + skills, for the limits
  bytes      INTEGER NOT NULL,
  body       TEXT NOT NULL                     -- JSON {source, files:[{label, agent, project, kind, items, skills}]}
);
CREATE INDEX import_drafts_expires ON import_drafts(expires_at);
`,
  },
  {
    // Per-agent keys from the CLI (spec 6.21): the key carrybrain login gets through the device sign-in may make one
    // key per agent that carrybrain install connects (can_mint), and those keys point back at it (parent_id), so
    // revoking the login key revokes them too. Keys made on the Connect page never can. Additive only.
    name: '006_agent_mint.sql',
    sql: `
ALTER TABLE agents ADD COLUMN can_mint INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN parent_id INTEGER REFERENCES agents(id);
CREATE INDEX agents_parent ON agents(parent_id);
`,
  },
  {
    // Decisions, lessons and the current focus (spec 6.23). Additive only: two columns with a default or NULL, one
    // partial index, one small table and its version triggers. No table is rebuilt and no row changes, so a live brain
    // (and an older backup, on restore) migrates in place.
    //   facts.kind     'fact' (every existing row), 'decision' (what was chosen; why says why) or 'lesson' (a gotcha).
    //                  Decisions and lessons are facts: same sources, history, review, search, export and undo.
    //   facts.why      the reason for a decision ("one less service, free at our size"), or what a lesson cost.
    //   facts.project  (since 002, unused until now) the repo a decision or lesson belongs to; NULL = general.
    //   focus          what the user is working toward now, one or two lines. At most one 'live' row. Every change is
    //                  a row, so history and undo work like facts: 'held' waits for the owner (an agent changing a
    //                  focus it didn't set), 'replaced' by a newer one, 'cleared', 'dismissed' (a held one turned down).
    //                  action 'clear' is a held request to clear the live focus (replaces_id).
    name: '007_decisions_lessons_focus.sql',
    sql: `
ALTER TABLE facts ADD COLUMN kind TEXT NOT NULL DEFAULT 'fact' CHECK (kind IN ('fact','decision','lesson'));
ALTER TABLE facts ADD COLUMN why TEXT;
-- The brief's Decisions and Lessons sections: only those rows cost an index entry.
CREATE INDEX facts_kinds ON facts(kind, created_at DESC) WHERE kind != 'fact';
CREATE TRIGGER facts_kind_version_au AFTER UPDATE OF kind, why, project ON facts BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;

CREATE TABLE focus (
  id              INTEGER PRIMARY KEY,
  text            TEXT NOT NULL,
  action          TEXT NOT NULL DEFAULT 'set' CHECK (action IN ('set','clear')),
  status          TEXT NOT NULL CHECK (status IN ('live','held','replaced','cleared','dismissed')),
  set_by_agent_id INTEGER REFERENCES agents(id),   -- NULL means the user
  replaces_id     INTEGER REFERENCES focus(id),    -- the focus this one replaces (or, for action 'clear', clears)
  flag_reason     TEXT,
  created_at      TEXT NOT NULL,
  decided_at      TEXT,
  decided_by      TEXT                             -- 'user', 'agent:<id>'
);
CREATE INDEX focus_status ON focus(status);
CREATE TRIGGER focus_version_ai AFTER INSERT ON focus BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER focus_version_au AFTER UPDATE ON focus BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
`,
  },
  {
    // The portrait (spec 7.8, round 16): a short paragraph about the user, at the top of every brief. Modelled on the
    // focus: one row per change, at most one 'live'; 'held' waits for the owner (an agent changing a portrait the user
    // or another agent wrote, or one that reads like a planted instruction). Additive: one small table, its index and
    // version triggers, and one partial index so a topic page pages by importance (pinned, most used, newest) on a big
    // brain without sorting the whole topic.
    name: '008_portrait.sql',
    sql: `
CREATE TABLE portrait (
  id              INTEGER PRIMARY KEY,
  text            TEXT NOT NULL,
  action          TEXT NOT NULL DEFAULT 'set' CHECK (action IN ('set','clear')),
  status          TEXT NOT NULL CHECK (status IN ('live','held','replaced','cleared','dismissed')),
  set_by_agent_id INTEGER REFERENCES agents(id),   -- NULL means the user
  replaces_id     INTEGER REFERENCES portrait(id), -- the portrait this one replaces (or, for action 'clear', clears)
  flag_reason     TEXT,
  created_at      TEXT NOT NULL,
  decided_at      TEXT,
  decided_by      TEXT                             -- 'user', 'agent:<id>'
);
CREATE INDEX portrait_status ON portrait(status);
CREATE TRIGGER portrait_version_ai AFTER INSERT ON portrait BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE TRIGGER portrait_version_au AFTER UPDATE ON portrait BEGIN
  UPDATE brain_state SET version = MAX(version + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = 1;
END;
CREATE INDEX facts_topic_rank ON facts(topic, pinned DESC, use_count DESC, created_at DESC, id DESC) WHERE status = 'live' AND action = 'save';
`,
  },
  {
    // Helpers (spec 7.9): one app (Grok Bot, OpenBot) runs several agents on one key. An agent may name itself on a
    // save, a handoff or a read, so the Brain page, History and Connect say "Grok Bot · Researcher". Additive: two
    // nullable columns and a partial index (Connect lists the last 7 days' helpers without scanning every event).
    name: '009_helpers.sql',
    sql: `
ALTER TABLE events ADD COLUMN helper TEXT;
ALTER TABLE fact_sources ADD COLUMN helper TEXT;
CREATE INDEX events_helper_at ON events(at) WHERE helper IS NOT NULL;
`,
  },
  {
    // History (spec 7.10): the day's reads are counted by action and time, without scanning every event.
    name: '010_history.sql',
    sql: `
CREATE INDEX events_action_at ON events(action, at);
`,
  },
];

/**
 * Rebuilds brain_state's counts and topic_counts from the facts (migration 004 keeps them with triggers). Run after a
 * bulk load that may have double-counted (worker/backups.ts loadDump inserts rows into tables the triggers also update).
 */
export const RECOUNT_FACTS_SQL = `
UPDATE brain_state SET
  facts_rows = (SELECT COUNT(*) FROM facts),
  facts_open = (SELECT COUNT(*) FROM facts WHERE action = 'save' AND status IN ('live','held')),
  facts_held = (SELECT COUNT(*) FROM facts WHERE status = 'held')
WHERE id = 1;
UPDATE topic_counts SET live = 0;
INSERT INTO topic_counts (topic, live) SELECT topic, COUNT(*) FROM facts WHERE status = 'live' AND action = 'save' GROUP BY topic
  ON CONFLICT(topic) DO UPDATE SET live = excluded.live;
`;

const index: Migration[] = [
  {
    name: '001_init.sql',
    sql: `
-- Global index (DATA_DIR/index.sqlite): routes a token to the right brain file.
-- Agents themselves live inside each user's brain file.

CREATE TABLE users (
  id         TEXT PRIMARY KEY,                 -- self-host uses the single user 'me'
  created_at TEXT NOT NULL
);

CREATE TABLE tokens (
  token_hash TEXT PRIMARY KEY,                 -- sha256 hex of the full token 'cb_<userId>_<random>'
  user_id    TEXT NOT NULL REFERENCES users(id),
  agent_id   INTEGER NOT NULL,                 -- agents.id inside the user's brain file
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX tokens_user ON tokens(user_id);

CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`,
  },
  {
    name: '002_restore_log.sql',
    sql: `
-- "Restore a day" on Node (src/backup.ts). Lives here, not in the brain file, because a restore replaces that file.
-- One row per restore or undo: the copy of the brain taken just before it (pre_file) is what undo goes back to.
CREATE TABLE restore_log (
  id        INTEGER PRIMARY KEY,
  user_id   TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('restore','undo')),
  point     TEXT NOT NULL,                 -- the restore point id it went to (day:YYYY-MM-DD, pre:<id>, file:<name>)
  label     TEXT NOT NULL,
  at        TEXT NOT NULL,
  pre_file  TEXT NOT NULL,                 -- DATA_DIR/backups/<userId>/pre-restore/<name>.sqlite
  undone_at TEXT
);
CREATE INDEX restore_log_user ON restore_log(user_id, id);
`,
  },
  {
    name: '003_restore_log_agents.sql',
    sql: `
-- Agent security is current, not historical: every agent's {token_hash, scope, revoked_at} just before a restore,
-- put back after it (afterRestore in src/restore.ts). JSON; NULL on rows from before this column.
ALTER TABLE restore_log ADD COLUMN agents TEXT;
-- A restore is logged 'pending' before the brain file is replaced and 'applied' once afterRestore has run on it.
-- While one is pending, the server answers 503 and retries it (src/server.ts), so a crash or an error between the two
-- never serves a restored brain with its old tokens. 'failed': the brain was put back as it was. Older rows: applied.
ALTER TABLE restore_log ADD COLUMN state TEXT NOT NULL DEFAULT 'applied' CHECK (state IN ('pending','applied','failed'));
`,
  },
  {
    name: '004_security_tombstones.sql',
    sql: `
-- The security tombstone log (src/restore.ts): every revocation and scope change, written at the moment of the change.
-- Here, not in the brain file, so no restore can rewind it. Append-only (the triggers refuse updates and deletes).
-- After every restore or undo all of it is applied to the brain (afterRestore), and authenticate() checks it too.
-- Existing state is backfilled once on first run (Tenancy, meta key 'security_tombstones_backfilled').
CREATE TABLE security_tombstones (
  id         INTEGER PRIMARY KEY,          -- append order: the latest entry per token decides
  user_id    TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('revoked','read_only','write_granted')),
  at         TEXT NOT NULL
);
CREATE INDEX security_tombstones_token ON security_tombstones(token_hash, id);
CREATE INDEX security_tombstones_user ON security_tombstones(user_id, id);
CREATE TRIGGER security_tombstones_no_update BEFORE UPDATE ON security_tombstones BEGIN
  SELECT RAISE(ABORT, 'security_tombstones is append-only');
END;
CREATE TRIGGER security_tombstones_no_delete BEFORE DELETE ON security_tombstones BEGIN
  SELECT RAISE(ABORT, 'security_tombstones is append-only');
END;
`,
  },
  { ...deviceMigration, name: '005_device_codes.sql' },
];

// Workers only: what a user's Durable Object keeps next to the brain tables (worker/index.ts).
const durable_object: Migration[] = [
  {
    name: '001_do_init.sql',
    sql: `
-- Which user this object belongs to (set on first use, checked on every request).
CREATE TABLE do_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- The sign-in limiter (LoginLimiter in src/auth.ts), written through so it survives the object being evicted.
CREATE TABLE login_limiter_ip (
  key   TEXT PRIMARY KEY,   -- IPv4 address or IPv6 /64
  fails TEXT NOT NULL       -- JSON array of failure times (ms)
);
CREATE TABLE login_limiter_known (
  ip TEXT PRIMARY KEY,      -- exact address that signed in successfully
  at INTEGER NOT NULL
);
`,
  },
  { ...deviceMigration, name: '002_device_codes.sql' },
];

// Workers only: RestoreLogDO (worker/restore.ts), one per user. It is a separate object because point-in-time
// recovery rewinds the whole brain object, and the undo bookmark and the daily counts must survive that.
const restore_log: Migration[] = [
  {
    name: '001_restore_log.sql',
    sql: `
CREATE TABLE restore_log (
  id             INTEGER PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('restore','undo')),
  point          TEXT NOT NULL,            -- the restore point id it went to
  label          TEXT NOT NULL,
  at             TEXT NOT NULL,
  undo_bookmark  TEXT NOT NULL,            -- the brain just before this restore (onNextSessionRestoreBookmark's answer)
  revoked        TEXT NOT NULL,            -- JSON: token hashes revoked before the restore, revoked again after it
  counts_before  TEXT,                     -- JSON {facts, skills, routines}: the brain just before, for the "before restore" point
  undoes         INTEGER,                  -- kind 'undo': the restore it takes back (marked undone once this one is applied)
  state          TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','applied','failed')),
  undone_at      TEXT
);
-- What the brain held at each daily point, recorded before the first request after 03:00 UTC (so it is the state at
-- 03:00). There is no read-only view of a past bookmark, so this is how the UI gets "120 facts on 28 Nov".
CREATE TABLE daily_stats (
  day         TEXT PRIMARY KEY,            -- YYYY-MM-DD (UTC)
  facts       INTEGER NOT NULL,
  skills      INTEGER NOT NULL,
  routines    INTEGER NOT NULL,
  recorded_at TEXT NOT NULL
);
`,
  },
  {
    // The brain's session epoch just before a restore. The epoch lives in the brain object's storage, so a restore
    // rewinds it; applyPending sets it back to at least this value, so sessions ended by a sign-out stay ended.
    name: '002_restore_log_session_epoch.sql',
    sql: `ALTER TABLE restore_log ADD COLUMN session_epoch INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    // Every agent's {token_hash, scope, revoked_at} just before a restore (JSON). applyPending puts it back after the
    // restart (afterRestore in src/restore.ts), so a restore never widens an agent's access. NULL on older entries.
    name: '003_restore_log_agents.sql',
    sql: `ALTER TABLE restore_log ADD COLUMN agents TEXT;`,
  },
  {
    // The security tombstone log (src/restore.ts) for this user's brain: every revocation and scope change, written
    // by BrainDO in the same request before it answers. Here because point-in-time recovery never rewinds this object.
    // Append-only. backfilled_at (meta): the one-time backfill of existing state has run.
    name: '004_security_tombstones.sql',
    sql: `
CREATE TABLE security_tombstones (
  id         INTEGER PRIMARY KEY,          -- append order: the latest entry per token decides
  token_hash TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('revoked','read_only','write_granted')),
  at         TEXT NOT NULL
);
CREATE INDEX security_tombstones_token ON security_tombstones(token_hash, id);
CREATE TRIGGER security_tombstones_no_update BEFORE UPDATE ON security_tombstones BEGIN
  SELECT RAISE(ABORT, 'security_tombstones is append-only');
END;
CREATE TRIGGER security_tombstones_no_delete BEFORE DELETE ON security_tombstones BEGIN
  SELECT RAISE(ABORT, 'security_tombstones is append-only');
END;
CREATE TABLE restore_log_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`,
  },
];


// Hosted only: the user directory (src/hosted/). Workers: the D1 database carrybrain-accounts. Node (hosted):
// DATA_DIR/accounts.sqlite (not index.sqlite: that file already has a different "users" table). Self-host never opens it.
// Applied by runMigrationsAsync on D1, so: no triggers, IF NOT EXISTS everywhere, one statement per ";" line end.
const accounts: Migration[] = [
  {
    name: '001_accounts.sql',
    sql: `
CREATE TABLE IF NOT EXISTS users (
  id                TEXT PRIMARY KEY,          -- u-<24 hex>
  email             TEXT NOT NULL UNIQUE,      -- lower-cased, trimmed
  email_verified_at TEXT,
  created_at        TEXT NOT NULL,
  disabled_at       TEXT,                      -- set by an operator: sessions and agent tokens stop working
  brain_id          TEXT UNIQUE,               -- the brain (Durable Object name / brain file); NULL until verified. The founder's is 'me'
  session_epoch     INTEGER NOT NULL DEFAULT 0 -- part of every session cookie's signature; bumped by sign-out, reset, password change
);
CREATE TABLE IF NOT EXISTS identities (
  provider         TEXT NOT NULL CHECK (provider IN ('password','google','github')),
  provider_user_id TEXT NOT NULL,
  user_id          TEXT NOT NULL REFERENCES users(id),
  email            TEXT,                       -- the verified email the provider gave when linked
  created_at       TEXT NOT NULL,
  UNIQUE (provider, provider_user_id)
);
CREATE INDEX IF NOT EXISTS identities_user ON identities(user_id);
CREATE TABLE IF NOT EXISTS password_credentials (
  user_id    TEXT PRIMARY KEY REFERENCES users(id),
  hash       TEXT NOT NULL,                    -- base64 PBKDF2 output
  salt       TEXT NOT NULL,                    -- base64, 16 random bytes per user
  params     TEXT NOT NULL,                    -- JSON {"alg":"pbkdf2-sha256","iterations":600000,"bits":256}
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS email_tokens (
  token_hash TEXT PRIMARY KEY,                 -- sha256 hex; the token itself is only in the email
  purpose    TEXT NOT NULL CHECK (purpose IN ('verify','reset')),
  user_id    TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT
);
CREATE INDEX IF NOT EXISTS email_tokens_user ON email_tokens(user_id, purpose, created_at);
CREATE TABLE IF NOT EXISTS audit (
  id      INTEGER PRIMARY KEY,
  user_id TEXT,
  action  TEXT NOT NULL,
  at      TEXT NOT NULL,
  detail  TEXT
);
CREATE INDEX IF NOT EXISTS audit_user ON audit(user_id, id);
CREATE TABLE IF NOT EXISTS auth_attempts (
  key TEXT NOT NULL,                           -- login-ip:<ip or /64>, login-acct:<sha256(email)>, signup-ip:..., mail-ip:...
  at  INTEGER NOT NULL                         -- ms
);
CREATE INDEX IF NOT EXISTS auth_attempts_key ON auth_attempts(key, at);
`,
  },
  {
    // A sign-up's password waits on its verify link (pending_credential, JSON like password_credentials) and only
    // becomes the account's password when that link is used by whoever chose it (src/hosted/accounts.ts verify).
    // auth_attempts_at: pruneAttempts deletes by time on every sign-in.
    name: '002_pending_credentials.sql',
    sql: `
ALTER TABLE email_tokens ADD COLUMN pending_credential TEXT;
CREATE INDEX IF NOT EXISTS auth_attempts_at ON auth_attempts(at);
`,
  },
  {
    // The founder's self-host-era agent tokens (cb_me_<random>, unsigned): the sha256 of each one that was live when
    // the founder's account claimed brain "me". The front accepts an unsigned cb_me_ token only if it is listed here
    // (src/hosted/accounts.ts Sessions.agentBrain), so made-up ones never reach the brain.
    name: '003_legacy_tokens.sql',
    sql: `
CREATE TABLE IF NOT EXISTS legacy_tokens (
  token_hash TEXT PRIMARY KEY,
  brain_id   TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`,
  },
  { ...deviceMigration, name: '004_device_codes.sql' },
];

/**
 * brain: one per user (facts, agents, events, handoffs). index: the Node server's token -> user map.
 * durable_object: Workers only, the per-user object's own bookkeeping. restore_log: Workers only, RestoreLogDO.
 * accounts: hosted only, the user directory.
 */
export const MIGRATIONS: Record<MigrationSet, Migration[]> = { brain, index, durable_object, restore_log, accounts };
