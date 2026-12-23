// What a task's agents used, read from what the tools already wrote to disk: the Claude Code session transcript (the
// orchestrator and every subagent) and the dispatch ledger, one line per headless run that `orc dispatch` finished.
// Used by costlog, so nobody has to copy a figure off a status line that the orchestrator cannot see.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { orcHome } from './config.mjs';
import { cost, DEFAULT_PRICES, readTranscript, measureAgent, runReport } from './metrics.mjs';

export const ledgerFile = (env = process.env) => path.join(orcHome(env), 'usage', 'dispatches.jsonl');

const minutesBetween = (a, b) => {
  const d = (Date.parse(b) - Date.parse(a)) / 60000;
  return Number.isFinite(d) ? Math.round(d) : null;
};

// ---------- the ledger ----------

const LOOKBACK_MS = 5000; // file times are coarser than Date.now() on some disks

// The .jsonl files under `dir` (to `depth` folders down) written at or after `since`. Unreadable folders are skipped.
function recentJsonl(dir, since, depth) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return depth > 0 ? recentJsonl(p, since, depth - 1) : [];
    if (!e.name.endsWith('.jsonl')) return [];
    try {
      return fs.statSync(p).mtimeMs >= since - LOOKBACK_MS ? [p] : [];
    } catch {
      return [];
    }
  });
}

// The one session file this run wrote: recent, started after the run began, and holding the brief's own text. Two
// headless runs can share a folder and a second, so time and folder alone could name another run's file. None or
// several is null: a count that may be someone else's is not recorded.
function sessionFile(files, briefText, since) {
  const needle = JSON.stringify(briefText.trim().slice(0, 2000)).slice(1, -1);
  if (!needle) return null;
  const hits = files.filter((f) => {
    try {
      const text = fs.readFileSync(f, 'utf8');
      const first = Date.parse(/"timestamp":\s*"([^"]+)"/.exec(text)?.[1] ?? '');
      return first >= since - LOOKBACK_MS && text.includes(needle);
    } catch {
      return false;
    }
  });
  return hits.length === 1 ? hits[0] : null;
}

// Codex: uncached input plus output, the figure `codex exec` itself prints as "tokens used".
export function codexTokens(text) {
  let total = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"token_count"')) continue;
    try {
      total = JSON.parse(line).payload?.info?.total_token_usage ?? total;
    } catch {
      // a line cut off mid-write
    }
  }
  if (!total) return null;
  const n = Number(total.input_tokens) - Number(total.cached_input_tokens ?? 0) + Number(total.output_tokens);
  return Number.isFinite(n) ? n : null;
}

// Tokens of one finished headless run, or null when the tool left no count that is certainly this run's.
export function headlessTokens({ toolId, briefText, since, result = null, env = process.env, home = os.homedir() }) {
  if (Number.isFinite(result?.tokens)) return result.tokens;
  if (toolId === 'codex') {
    const f = sessionFile(recentJsonl(path.join(env.CODEX_HOME?.trim() || path.join(home, '.codex'), 'sessions'), since, 3), briefText, since);
    return f ? codexTokens(fs.readFileSync(f, 'utf8')) : null;
  }
  if (toolId === 'claude-code') {
    const f = sessionFile(recentJsonl(path.join(env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude'), 'projects'), since, 1), briefText, since);
    return f ? measureAgent(readTranscript(f), -Infinity, Infinity, [], 'headless').finalContextTokens : null;
  }
  return null;
}

export function appendLedger(entry, env = process.env) {
  const file = ledgerFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

// Ledger entries that started in [since, until] for one Claude session or one of the task's cards. A line that is not
// an entry is counted in `bad`.
export function readLedger({ since, until, sessionId = null, cards = [], env = process.env }) {
  const file = ledgerFile(env);
  const entries = [];
  let bad = 0;
  if (!fs.existsSync(file)) return { entries, bad };
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let e = null;
    try {
      e = JSON.parse(line);
    } catch {
      // counted below
    }
    const at = Date.parse(e?.startedUtc);
    if (!e?.role || Number.isNaN(at)) {
      bad++;
      continue;
    }
    if (at < since || at > until) continue;
    if (e.card ? cards.includes(e.card) : sessionId !== null && e.sessionId === sessionId) entries.push(e);
  }
  return { entries, bad };
}

// ---------- one task ----------

const SKIP_AGENT = /^(unknown|model-calls)$/;

// {rows, orchestrator, warnings} for one task's window. A row: {agent, model, purpose, card, start, tokens, tools,
// minutes, cost, routed}. `tokens` is the agent's context when it finished plus its last answer, the figure Claude Code
// shows in a completion notice, so it compares with older logs. `cost` is in US dollars at API list prices, or null.
export function taskUsage(transcript, { since, until, cards = [], prices = DEFAULT_PRICES, env = process.env }) {
  const { report } = runReport(transcript, 'session', { since, until });
  const rows = report.agents
    .filter((a) => !SKIP_AGENT.test(a.agentType))
    .map((a) => ({
      agent: a.agentType,
      model: a.model,
      purpose: a.description,
      card: null,
      start: a.startedUtc,
      tokens: a.finalContextTokens,
      tools: Object.values(a.toolCalls).reduce((s, n) => s + n, 0),
      minutes: minutesBetween(a.startedUtc, a.endedUtc),
      cost: cost(a.tokensByModel, prices),
      routed: false,
    }));
  const ledger = readLedger({ since, until, sessionId: report.sessionId, cards, env });
  for (const e of ledger.entries) {
    rows.push({
      agent: e.role,
      model: `${e.model ?? 'unknown model'} (${e.tool}, routed)`,
      purpose: e.brief ?? '',
      card: e.card ?? null,
      start: e.startedUtc,
      tokens: e.tokens ?? null,
      tools: null,
      minutes: minutesBetween(e.startedUtc, e.endedUtc),
      cost: null,
      routed: true,
      exit: e.exit ?? null,
    });
  }
  rows.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const o = report.orchestrator;
  return {
    rows,
    orchestrator: {
      turns: o.turns,
      model: o.model,
      start: o.initialContextTokens,
      end: o.finalContextTokens,
      peak: o.peakContextTokens,
      cost: cost(o.tokensByModel, prices),
    },
    warnings: ledger.bad ? [`${ledger.bad} line(s) of ${path.basename(ledgerFile(env))} are not dispatch records`] : [],
  };
}
