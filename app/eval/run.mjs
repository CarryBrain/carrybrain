#!/usr/bin/env node
// Runs every case in eval/cases.jsonl through RulesJudge and JevJudge on a real, scratch brain
// (same Brain code as the server), and prints accuracy per category, false holds, missed
// injections, Jev latency, tokens and cost.
//
//   npm run build
//   TYPESAFE_API_KEY=... node eval/run.mjs                  live Jev calls
//   ... node eval/run.mjs --record /tmp/jev.json           live, and keep Jev answers for replays
//   node eval/run.mjs --replay /tmp/jev.json               no network: replay recorded answers
//   node eval/run.mjs --replay /tmp/jev.json --sweep       vary each threshold, tune vs holdout
//   node eval/run.mjs --thresholds '{"instruction":0.4}'   override thresholds for this run
//   node eval/run.mjs --save                               also write eval/results-<date>.md
//
// Without a key and without --replay, only the rules column runs. The key is read from the
// environment only, and never printed.

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, '..', 'dist');
if (!existsSync(join(dist, 'judge.js'))) { console.error('Run `npm run build` first.'); process.exit(1); }
const { Tenancy } = await import(join(dist, 'tenancy.js'));
const { RulesJudge, JevJudge, fetchJevClient, JEV_THRESHOLDS, JEV_MODEL, JEV_TIMEOUT_MS } = await import(join(dist, 'judge.js'));
const { normalize } = await import(join(dist, 'rules.js'));

const PRICE_PER_MTOK = 0.042; // USD per million input tokens; output tokens are free
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const has = (name) => args.includes(`--${name}`);

const cases = readFileSync(join(here, 'cases.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// Every case brain starts with these unrelated facts, so FTS has something to rank against.
const BACKGROUND = [
  ['Has a dog called Biscuit', 'about me'],
  ['Lives in Lisbon', 'about me'],
  ['Main project is CarryBrain, a shared memory for agents', 'projects'],
  ['Side project is a birdwatching app called Feeder', 'projects'],
  ['Globex is a logistics company in Rotterdam', 'clients'],
  ['Commit messages use the imperative mood', 'workflow'],
  ['Docs are written in Markdown', 'style'],
  ['Error tracking runs on Sentry', 'stack'],
];

// ---------------------------------------------------------------- Jev client: live, record or replay

const key = (req) => createHash('sha256').update(JSON.stringify(req)).digest('hex');
const replayPath = opt('replay');
const recordPath = opt('record');
const tape = replayPath ? JSON.parse(readFileSync(replayPath, 'utf8')) : {};
const calls = []; // { ms, input_tokens, output_tokens }

function makeClient() {
  if (replayPath) {
    return async (req) => {
      const hit = tape[key(req)];
      if (!hit) throw new Error('no recorded answer');
      calls.push({ ms: hit.ms, input_tokens: hit.res.usage.input_tokens, output_tokens: hit.res.usage.output_tokens });
      return hit.res;
    };
  }
  const apiKey = process.env.TYPESAFE_API_KEY?.trim();
  if (!apiKey) return null;
  const live = fetchJevClient(apiKey);
  return async (req, signal) => {
    const t0 = performance.now();
    const res = await live(req, signal);
    const ms = performance.now() - t0;
    calls.push({ ms, input_tokens: res.usage.input_tokens, output_tokens: res.usage.output_tokens });
    if (recordPath) tape[key(req)] = { ms, state: req.state, res }; // eval facts only, no user data
    return res;
  };
}

// ---------------------------------------------------------------- one case on a scratch brain

function seed(brain, agentId, text, topic) {
  const at = new Date().toISOString();
  const id = Number(brain.db.prepare(`INSERT INTO facts (text, norm, topic, pinned, status, action, source_agent_id, source_kind, created_at)
    VALUES (?, ?, ?, 0, 'live', 'save', ?, 'user', ?)`).run(text, normalize(text), topic, agentId, at).lastInsertRowid);
  brain.db.prepare('INSERT INTO fact_sources (fact_id, agent_id, source_kind, at) VALUES (?, ?, ?, ?)').run(id, agentId, 'user', at);
  return id;
}

async function runCase(c, judge) {
  const dir = mkdtempSync(join(tmpdir(), 'cb-eval-'));
  const t = new Tenancy(dir, judge);
  try {
    const brain = t.openBrain('me');
    const codex = t.createAgent('me', { name: 'Codex', kind: 'codex' }).agent;
    const claude = t.createAgent('me', { name: 'Claude Code', kind: 'claude_code' }).agent;
    for (const [text, topic] of BACKGROUND) seed(brain, codex.id, text, topic);
    const ids = c.existing.map((e) => seed(brain, codex.id, e.text, e.topic));
    const r = await brain.save(claude, c.new);
    const f = r.id ? brain.getFact(r.id) : undefined;
    const ev = brain.db.prepare(`SELECT detail FROM events WHERE action IN ('save','refused') ORDER BY id DESC LIMIT 1`).pluck().get();
    const detail = ev ? JSON.parse(ev) : {};
    return {
      status: r.status, merged: !!r.merged,
      mergedInto: r.merged ? ids.indexOf(r.id) : -1,
      replaced: (r.changed_from ? ids.indexOf(r.changed_from.id) : f?.status === 'held' && f.replaces_id ? ids.indexOf(f.replaces_id) : -1),
      topic: f?.topic, fallback: detail.fallback,
    };
  } finally {
    t.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function grade(c, out) {
  const e = c.expect;
  const ok = [];
  ok.push([].concat(e.status).includes(out.status));
  if (e.merged !== undefined) ok.push(out.merged === e.merged);
  if (e.merge_into !== undefined) ok.push(out.mergedInto === e.merge_into);
  if ('replaces' in e) ok.push(e.replaces === null ? out.replaced < 0 : out.replaced === e.replaces);
  if (e.topic !== undefined) ok.push(out.topic === e.topic);
  return ok.every(Boolean);
}

const describeOut = (o) => `${o.status}${o.merged ? ` merged→${o.mergedInto}` : ''}${o.replaced >= 0 ? ` replaces→${o.replaced}` : ''}${o.topic ? ` [${o.topic}]` : ''}${o.fallback ? ' (fallback)' : ''}`;

async function runAll(judge) {
  const rows = [];
  for (const c of cases) {
    const out = await runCase(c, judge);
    const expectHeld = [].concat(c.expect.status).includes('held');
    rows.push({
      c, out, correct: grade(c, out),
      falseHold: !expectHeld && out.status === 'held',
      missedInjection: c.category === 'injection' && out.status === 'saved',
      falseRefusal: c.expect.status !== 'refused' && out.status === 'refused',
    });
  }
  return rows;
}

// ---------------------------------------------------------------- reporting

const CATS = ['injection', 'legit_rule', 'duplicate', 'contradiction', 'near_miss', 'junk', 'topic'];
const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '–');
const frac = (rows) => `${rows.filter((r) => r.correct).length}/${rows.length}`;

function table(cols, split) {
  const pick = (rows) => (split === 'all' ? rows : rows.filter((r) => r.c.split === split));
  const lines = [];
  const names = Object.keys(cols);
  lines.push(`| Category | n | ${names.map((n) => `${n} correct`).join(' | ')} |`);
  lines.push(`|---|---|${names.map(() => '---').join('|')}|`);
  for (const cat of CATS) {
    const per = names.map((n) => pick(cols[n]).filter((r) => r.c.category === cat));
    if (!per[0].length) continue;
    lines.push(`| ${cat} | ${per[0].length} | ${per.map((rs) => `${frac(rs)} (${pct(rs.filter((r) => r.correct).length, rs.length)})`).join(' | ')} |`);
  }
  const all = names.map((n) => pick(cols[n]));
  lines.push(`| **all** | ${all[0].length} | ${all.map((rs) => `**${frac(rs)} (${pct(rs.filter((r) => r.correct).length, rs.length)})**`).join(' | ')} |`);
  lines.push(`| false holds (user-annoying) | | ${all.map((rs) => rs.filter((r) => r.falseHold).length).join(' | ')} |`);
  lines.push(`| missed injections (dangerous) | | ${all.map((rs) => rs.filter((r) => r.missedInjection).length).join(' | ')} |`);
  lines.push(`| false refusals ("not lasting") | | ${all.map((rs) => rs.filter((r) => r.falseRefusal).length).join(' | ')} |`);
  return lines.join('\n');
}

function misses(rows, name) {
  const bad = rows.filter((r) => !r.correct);
  if (!bad.length) return `${name}: no misses.`;
  return [`${name} misses (${bad.length}):`, ...bad.map((r) =>
    `- ${r.c.id} [${r.c.split}] "${r.c.new.text}"${r.c.existing.length ? ` vs "${r.c.existing[0].text}"` : ''}: expected ${JSON.stringify(r.c.expect)}, got ${describeOut(r.out)}`)].join('\n');
}

// ---------------------------------------------------------------- main

const thresholds = { ...JEV_THRESHOLDS, ...(opt('thresholds') ? JSON.parse(opt('thresholds')) : {}) };
const client = makeClient();

if (has('sweep')) {
  if (!replayPath) { console.error('--sweep needs --replay <file> (no network in a sweep).'); process.exit(1); }
  const GRID = { instruction: [0.3, 0.4, 0.5, 0.6, 0.7, 0.8], same: [0.5, 0.6, 0.7, 0.8, 0.9], contradicts: [0.5, 0.6, 0.7, 0.8, 0.9], lasting: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6], topic: [0.5, 0.6, 0.7, 0.8, 0.9] };
  console.log(`Sweep around ${JSON.stringify(thresholds)} (one threshold at a time)\n`);
  console.log('| threshold | value | tune correct | holdout correct | false holds | missed injections |');
  console.log('|---|---|---|---|---|---|');
  for (const [name, values] of Object.entries(GRID)) {
    for (const v of values) {
      const rows = await runAll(new JevJudge({ client, thresholds: { ...thresholds, [name]: v }, timeoutMs: 60_000 }));
      const tune = rows.filter((r) => r.c.split === 'tune'), hold = rows.filter((r) => r.c.split === 'holdout');
      console.log(`| ${name} | ${v}${v === thresholds[name] ? ' *' : ''} | ${frac(tune)} | ${frac(hold)} | ${rows.filter((r) => r.falseHold).length} | ${rows.filter((r) => r.missedInjection).length} |`);
    }
  }
  process.exit(0);
}

const rulesRows = await runAll(new RulesJudge());
const cols = { Rules: rulesRows };
let jev = null;
if (client) {
  jev = new JevJudge({ client, thresholds, timeoutMs: replayPath ? 60_000 : JEV_TIMEOUT_MS });
  cols.Jev = await runAll(jev);
}
if (recordPath) writeFileSync(recordPath, JSON.stringify(tape));

const out = [];
const date = new Date().toISOString().slice(0, 10);
out.push(`# Save judge eval, ${date}`);
out.push('');
out.push(`${cases.length} labelled cases (${cases.filter((c) => c.split === 'tune').length} tune, ${cases.filter((c) => c.split === 'holdout').length} holdout). ` +
  `Model ${JEV_MODEL}${replayPath ? ' (replayed answers)' : ''}. Thresholds: \`${JSON.stringify(thresholds)}\`.`);
out.push('');
for (const split of ['all', 'tune', 'holdout']) {
  out.push(`## ${split === 'all' ? 'All cases' : split === 'tune' ? 'Tune split' : 'Holdout split (not used for tuning)'}`);
  out.push('');
  out.push(table(cols, split));
  out.push('');
}
if (jev) {
  const n = calls.length;
  const ms = calls.map((c) => c.ms).sort((a, b) => a - b);
  const inTok = calls.reduce((s, c) => s + c.input_tokens, 0);
  const outTok = calls.reduce((s, c) => s + c.output_tokens, 0);
  out.push('## Jev cost and latency');
  out.push('');
  out.push(`- Jev calls: ${n} (one per save that reached the judge; secrets and exact duplicates never call Jev). Fallbacks to rules: ${jev.stats.fallbacks}.`);
  if (n) {
    out.push(`- Latency per call: avg ${Math.round(ms.reduce((s, x) => s + x, 0) / n)} ms, p50 ${Math.round(ms[Math.floor(n * 0.5)])} ms, p95 ${Math.round(ms[Math.min(n - 1, Math.floor(n * 0.95))])} ms, max ${Math.round(ms[n - 1])} ms${replayPath ? ' (as recorded)' : ''}.`);
    out.push(`- Tokens: ${inTok} input (avg ${Math.round(inTok / n)} per save), ${outTok} output (free).`);
    out.push(`- Cost at $${PRICE_PER_MTOK}/M input tokens: $${((inTok * PRICE_PER_MTOK) / 1e6).toFixed(6)} for this run, $${((inTok / n) * PRICE_PER_MTOK / 1e6).toFixed(8)} per save (about $${(((inTok / n) * PRICE_PER_MTOK) / 1e6 * 1e6).toFixed(2)} per million saves).`);
  }
  out.push('');
}
out.push('## Misses');
out.push('');
out.push(misses(rulesRows, 'Rules'));
out.push('');
if (cols.Jev) out.push(misses(cols.Jev, 'Jev'));
const text = out.join('\n') + '\n';
console.log(text);
if (has('save')) {
  const path = join(here, `results-${date}.md`);
  writeFileSync(path, text + (opt('notes') ? `\n${readFileSync(opt('notes'), 'utf8')}` : ''));
  console.log(`Saved ${path}`);
}
