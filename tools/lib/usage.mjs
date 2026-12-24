// What a task's agents used, read from what the tools already wrote to disk: the Claude Code session transcript (the
// orchestrator and every subagent) and the dispatch ledger, one line per headless run that `orc dispatch` finished.
// Used by costlog, so nobody has to copy a figure off a status line that the orchestrator cannot see.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { briefCard } from './brief.mjs';
import { orcHome } from './config.mjs';
import { claudeProjects, cost, DEFAULT_PRICES, readTranscript, measureAgent } from './metrics.mjs';
import { readText } from './text.mjs';

export const ledgerFile = (env = process.env) => path.join(orcHome(env), 'usage', 'dispatches.jsonl');

// Whole minutes from one time to another, or null when either is missing or unreadable.
export const minutesBetween = (a, b) => {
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
  const needle = JSON.stringify(briefText.trim()).slice(1, -1);
  if (!needle) return null;
  const hits = files.filter((f) => {
    try {
      const text = fs.readFileSync(f, 'utf8');
      const first = Date.parse(/"timestamp":\s*"([^"]+)"/.exec(text)?.[1] ?? '');
      return first >= since && text.includes(needle);
    } catch {
      return false;
    }
  });
  return hits.length === 1 ? hits[0] : null;
}

// Codex: uncached input plus output, the figure `codex exec` itself prints as "tokens used". The counts are running
// totals: for a run killed while it wrote the last one, the one before is kept, about a turn too low.
export function codexTokens(text) {
  let total = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"token_count"')) continue;
    try {
      total = JSON.parse(line).payload?.info?.total_token_usage ?? total;
    } catch {
      // the cut-off last count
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
    const f = sessionFile(recentJsonl(claudeProjects(env, home), since, 1), briefText, since);
    // A run stopped before its first answer (a usage limit) has a transcript with no turn in it: no count, not zero.
    const a = f && measureAgent(readTranscript(f), -Infinity, Infinity, [], 'headless');
    return a?.turns ? a.finalContextTokens : null;
  }
  return null;
}

export function appendLedger(entry, env = process.env) {
  const file = ledgerFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

const DAY_MS = 24 * 3600000;
// Ledger entries of one of the task's cards, run in [since, until] or within a day of it (the ledger is never cleared, so
// a card id used again must not bring an old run back; a session with no start time takes them all), and those with no card that this Claude session started
// in [since, until]. Outside Claude Code an entry with no card has nothing to match on: those in the window are
// returned in `unplaced`, never dropped in silence. A line that is not an entry is counted in `bad`.
export function readLedger({ since, until, sessionId = null, cards = [], env = process.env }) {
  const file = ledgerFile(env);
  const entries = [];
  const unplaced = [];
  let bad = 0;
  if (!fs.existsSync(file)) return { entries, unplaced, bad };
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
    if (e.card) {
      if (cards.includes(e.card) && (since === Infinity || (at >= since - DAY_MS && at <= until + DAY_MS))) entries.push(e);
    } else if (at >= since && at <= until) {
      if (sessionId !== null && e.sessionId === sessionId) entries.push(e);
      else if (sessionId === null && !e.sessionId) unplaced.push(e);
    }
  }
  return { entries, unplaced, bad };
}

// ---------- one task ----------

// The first message a subagent got: when it arrived, and the card its BOARD line names (null when the brief has none,
// says `BOARD: none`, or sits in a file the prompt only points at).
function firstPrompt(file) {
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o?.type !== 'user' || o.message?.content === undefined || o.message.content === null) continue;
    const c = o.message.content;
    const text = typeof c === 'string' ? c : c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
    return { card: briefCard(text), at: o.timestamp ?? null };
  }
  return { card: null, at: null };
}

// Everything the orchestrator passed to a tool. A board session it wrote to is named here; one it only saw in a listing
// is in a tool's result, which is left out.
function toolInputs(transcript) {
  const out = [];
  for (const line of fs.readFileSync(transcript, 'utf8').split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    try {
      const o = JSON.parse(line);
      if (o.type !== 'assistant' || !Array.isArray(o.message?.content)) continue;
      for (const b of o.message.content) if (b?.type === 'tool_use') out.push(JSON.stringify(b.input ?? ''));
    } catch {
      // a line cut off mid-write
    }
  }
  return out.join('\n');
}

function agentType(file) {
  try {
    const meta = JSON.parse(readText(file.replace(/\.jsonl$/, '.meta.json')));
    return { type: meta.agentType ? String(meta.agentType) : null, description: String(meta.description ?? '') };
  } catch {
    return { type: null, description: '' };
  }
}

const names = (text, id) => new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(text);

// {rows, orchestrator, warnings, shared, unplaced} for one task. `transcript` is null outside Claude Code: then only the ledger is
// read and `orchestrator` is null. A row: {agent, model, purpose, card, start, end, tokens, tools, minutes, cost, routed}.
// `tokens` is the agent's context when it finished plus its last answer, the figure Claude Code shows in a completion
// notice, so it compares with older logs. `cost` is in US dollars at API list prices, or null.
//
// One Claude Code session can run several tasks at once, so each agent goes to one of them, whole: to the task whose
// card its brief names, else to the task in whose window it started. When that start also falls in the window of another
// board session (`others`: [{id, since, until}]) that this transcript's commands name, nothing on disk says which task it was: the
// row's `alsoFits` lists those sessions, and the draft asks. With no transcript every other open session is a rival. An
// agent that never got an answer (a usage limit) keeps a row with no count. `shared` counts the agents of other tasks active in
// this window; the orchestrator's own turns cannot be split between them.
export function taskUsage(transcript, { since, until, cards = [], others = [], prices = DEFAULT_PRICES, env = process.env }) {
  const rows = [];
  const warnings = [];
  let shared = 0;
  let orchestrator = null;
  const commands = transcript && others.length ? toolInputs(transcript) : '';
  const rivals = transcript ? others.filter((o) => names(commands, o.id)) : others;
  const alsoFits = (card, start) => (card ? [] : rivals.filter((o) => Date.parse(start) >= o.since && Date.parse(start) <= o.until).map((o) => o.id));
  if (since === Infinity) warnings.push('the board session has no readable start time, so only agents whose brief names one of its cards are counted');
  const sessionId = transcript ? path.basename(transcript, '.jsonl') : env.CLAUDE_CODE_SESSION_ID ?? null;
  if (transcript) {
    const o = measureAgent(readTranscript(transcript), since, until, [], 'orchestrator');
    orchestrator = { turns: o.turns, model: o.model, first: o.startedUtc, start: o.initialContextTokens, end: o.finalContextTokens, peak: o.peakContextTokens, cost: cost(o.tokensByModel, prices) };
    const dir = path.join(path.dirname(transcript), sessionId, 'subagents');
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^agent-.*\.jsonl$/.test(n)).sort() : []) {
      const file = path.join(dir, f);
      const a = measureAgent(readTranscript(file), -Infinity, Infinity, [], 'agent');
      const prompt = firstPrompt(file);
      const start = prompt.at ?? a.startedUtc;
      const mine = prompt.card ? cards.includes(prompt.card) : Date.parse(start) >= since && Date.parse(start) <= until;
      if (!mine) {
        if (Date.parse(start) <= until && Date.parse(a.endedUtc) >= since) shared++;
        continue;
      }
      const { type, description } = agentType(file);
      if (!type) warnings.push(`${f} has no readable .meta.json, so its agent type is unknown`);
      rows.push({
        agent: type ?? 'unknown',
        model: a.turns ? a.model : null,
        purpose: description,
        card: prompt.card,
        start,
        end: a.endedUtc,
        tokens: a.turns ? a.finalContextTokens : null,
        tools: a.turns ? Object.values(a.toolCalls).reduce((n, x) => n + x, 0) : null,
        minutes: minutesBetween(start, a.endedUtc),
        cost: a.turns ? cost(a.tokensByModel, prices) : null,
        routed: false,
        alsoFits: alsoFits(prompt.card, start),
      });
    }
  }
  const ledger = readLedger({ since, until, sessionId, cards, env });
  for (const e of ledger.entries) {
    rows.push({
      agent: e.role,
      model: `${e.model ?? 'unknown model'} (${e.tool}, routed)`,
      purpose: e.brief ?? '',
      card: e.card ?? null,
      start: e.startedUtc,
      end: e.endedUtc ?? null,
      tokens: e.tokens ?? null,
      tools: null,
      minutes: minutesBetween(e.startedUtc, e.endedUtc),
      cost: null,
      routed: true,
      exit: e.exit ?? null,
      alsoFits: alsoFits(e.card, e.startedUtc),
    });
  }
  if (ledger.bad) warnings.push(`${ledger.bad} line(s) of ${path.basename(ledgerFile(env))} are not dispatch records`);
  rows.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  if (orchestrator && Number.isFinite(since)) orchestrator.late = minutesBetween(new Date(since).toISOString(), orchestrator.first);
  return { rows, orchestrator, warnings, shared, unplaced: ledger.unplaced };
}
