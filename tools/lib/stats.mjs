// Run statistics across projects: builder and refuter rows from cost logs, task verdicts from a board export, and the
// review panel's run logs and metrics. Read-only. A cell or line that does not parse is counted as unparsed, never as
// 0 or an estimate, and the report names files without their folders.
import fs from 'node:fs';
import path from 'node:path';
import { parseRunLog, cells, aggregate, MIN_DENOMINATOR } from './calibration.mjs';
import { uniqueAgents, DEFAULT_PRICES, cost, loadRuns, median } from './metrics.mjs';
import { readBoardExport, readVerdicts } from './costlog.mjs';
import { jsonProblem } from './config.mjs';
import { readText } from './text.mjs';

// ---------- filter ----------

const LEADING_DATE = /^(\d{4}-\d{2}-\d{2})/;
const NAMED_DATE = /--(\d{4}-\d{2}-\d{2})/;

const regex = (flag, source) => {
  if (source === undefined) return null;
  try {
    return new RegExp(source, 'i');
  } catch (e) {
    throw new Error(`stats: --${flag} is not a valid regular expression: ${e instanceof Error ? e.message : String(e)}`);
  }
};

// One rule for cost-log names (without .md), board session ids and review-log names. Returns 'in', 'out' (left out by
// a filter) or 'undated' (a date bound is set and the name has no leading yyyy-mm-dd, or `<project>--yyyy-mm-dd`, to compare).
export function statsFilter({ include, exclude, since, until } = {}) {
  const inc = regex('include', include);
  const exc = regex('exclude', exclude);
  return (name) => {
    if (inc && !inc.test(name)) return 'out';
    if (exc && exc.test(name)) return 'out';
    if (since === undefined && until === undefined) return 'in';
    const date = LEADING_DATE.exec(name)?.[1] ?? NAMED_DATE.exec(name)?.[1];
    if (!date) return 'undated';
    if (since !== undefined && date < since) return 'out';
    if (until !== undefined && date > until) return 'out';
    return 'in';
  };
}

// ---------- cost-log cells ----------

// A Tokens cell: { kind: 'number', n } (exact, or ~N, Nk, N.NM, or a sum `a + b`) | 'in-row' ((in <row>)) | 'none' (n/a) | 'card' (see card) | 'unparsed'.
export function parseTokens(cell = '') {
  const s = cell.trim();
  if (/^n\/a\b/i.test(s)) return { kind: 'none' };
  if (/^see card\b/i.test(s)) return { kind: 'card' };
  if (/^\(in\s+[^)]+\)/i.test(s) || /^[~\d.,]+\s*[kKmM]?\s*\(in row\b/.test(s)) return { kind: 'in-row' };
  let n = 0;
  let rest = s;
  do {
    const m = /^~?\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*([kKmM])?(?![\w.,])\s*/.exec(rest);
    if (!m) return { kind: 'unparsed' };
    const unit = (m[2] ?? '').toLowerCase();
    n += Number(m[1].replace(/,/g, '')) * (unit === 'm' ? 1e6 : unit === 'k' ? 1e3 : 1);
    rest = rest.slice(m[0].length);
  } while (/^\+\s*~?\s*\d/.test(rest) && (rest = rest.replace(/^\+\s*/, '')));
  // A resumed agent's running total holds tokens another row already counts.
  if (/^(?:cumulative\b|\((?![^)]*\b(?:delta|not)\b)[^)\d]*\bcumulative\b)/i.test(rest)) return { kind: 'unparsed' };
  return { kind: 'number', n: Math.round(n) };
}

// A Result cell's status: a status word the cell starts with, in any case (older logs wrote `done, 43 tests`; a costlog
// draft copies the board's `builder done: 43 tests`), else
// the first uppercase status word or `no report` by position; else null. Lowercase words later in the cell are prose.
const LEADING_STATUS = /^(?:(?:builder|refuter|debugger)\s+)?(done|blocked|partial|question|accept|rework|no report|unknown)\b/i;
const STATUS = /\b(DONE|BLOCKED|PARTIAL|QUESTION|ACCEPT|REWORK|[Nn]o report|NO REPORT)\b/;
const normal = (word) => (/^(no report|unknown)$/i.test(word) ? word.toLowerCase() : word.toUpperCase());
export function resultStatus(cell = '') {
  const m = LEADING_STATUS.exec(cell.trim()) ?? STATUS.exec(cell);
  return m ? normal(m[1]) : null;
}

const ENGINES = [
  [/codex|gpt/i, 'Codex'],
  [/antigravity|\bagy\b|neon|helium|routed/i, 'Antigravity (routed)'],
  [/gemini/i, 'Gemini (tool not named)'],
  [/sonnet|mid/i, 'Claude Sonnet'],
  [/opus|high|in-session/i, 'Claude Opus'],
  [/haiku/i, 'Claude Haiku'],
];
// A note in the Model cell about a tool that did not run (`opus (in-session; Neon out of quota)`) is not the engine.
const NOT_RUN_NOTE = /\([^)]*\b(?:out of|down|fallback|unavailable|quota|usage limit|failed|instead of)\b[^)]*\)?/gi;
export function engineOf(model = '', agent = '') {
  // `costlog` writes a headless run as `<model> (<tool>, routed)`: there the tool decides, and Claude Code's by its model.
  const s = `${model.replace(NOT_RUN_NOTE, ' ').replace(/\(([\w-]+), routed\)/g, '($1)')} ${agent}`;
  return ENGINES.find(([re]) => re.test(s))?.[1] ?? 'unspecified';
}

export function roleOf(agent = '') {
  const a = agent.toLowerCase();
  if (/review[- ]panel|^review-|panel/.test(a)) return 'review panel';
  if (/builder\s*(?:\+|&|and|\/)\s*refuter/.test(a)) return 'builder + refuter';
  const named = ['builder', 'refuter', 'debugger', 'researcher', 'scout', 'orchestrator'].find((r) => a.includes(r));
  if (named) return named;
  return /codex|second review/.test(a) ? 'second reviewer' : 'other';
}

// ---------- cost log ----------

const COLUMNS = { agent: /^agent/, model: /^model/, card: /^card$/, tokens: /^tokens/, result: /^result/ };

const RULE = /^:?-+:?$/;
const ROW_NUMBER = /^\W*\d/; // `3`, `2b`, `**2**`

// Every per-dispatch table (a header whose first cell is `#` and that names an Agent column), read by header name. A
// table split by a blank or prose line goes on without repeating its header: a block that opens with a numbered row
// uses the last dispatch header. A row with another number of cells than its header is counted as `unparsed`, since its
// columns may have shifted.
export function* dispatchTable(lines) {
  let cols = null;
  let last = null;
  let inTable = false;
  for (const [index, line] of lines.entries()) {
    if (!/^\s*\|/.test(line)) {
      cols = null;
      inTable = false;
      continue;
    }
    const c = cells(line);
    if (!inTable) {
      inTable = true;
      if (last && (ROW_NUMBER.test(c[0]) || RULE.test(c[0]))) cols = last;
    }
    if (c[0] === '#') {
      const lower = c.map((x) => x.toLowerCase());
      last = lower.some((x) => COLUMNS.agent.test(x)) ? { width: c.length, at: Object.fromEntries(Object.entries(COLUMNS).map(([k, re]) => [k, lower.findIndex((x) => re.test(x))])) } : null;
      cols = last;
      continue;
    }
    if (cols && !c.every((x) => RULE.test(x))) yield { index, c, cols };
  }
}

function dispatchRows(lines) {
  const rows = [];
  let unparsed = 0;
  for (const { c, cols } of dispatchTable(lines)) {
    if (!ROW_NUMBER.test(c[0])) continue;
    if (c.length !== cols.width) {
      unparsed++;
      continue;
    }
    const get = (k) => (cols.at[k] < 0 ? '' : c[cols.at[k]]);
    rows.push({ agent: get('agent'), model: get('model'), card: get('card'), tokens: parseTokens(get('tokens')), result: resultStatus(get('result')), role: roleOf(get('agent')), engine: engineOf(get('model'), get('agent')) });
  }
  return { rows, unparsed };
}

const LOOP_LINES = [
  ['mustFixes', /^refuter must-fixes\b/i],
  ['rework', /^rework rounds\b/i],
  ['firstPass', /^first-pass accept\b/i],
  ['specVsIntent', /^spec vs intent entries\b/i],
  ['escaped', /^escaped defects\b/i],
];

// `none known; the in-game check has not run`: a check that is still to come or was skipped, so the line is not a zero.
const PENDING = /\b(?:pending|awaiting|not yet|yet to|still to)\b|(?:\b(?:not|never)|n't)(?:\s+(?:yet|been))*\s+(?:run|ran|started|happened|done|tested|checked|performed)\b|\b(?:review|check|test)s?\s+(?:(?:was|were)\s+)?skipped\b|\bskipped\b[^.;,]*\b(?:review|check|test)s?\b|\bnothing\s+(?:(?:has\s+)?been\s+|was\s+)?run\b|\bno\b[^.;,]*\b(?:review|check|test)\s+yet\b/i;

const count = (v) => {
  const m = /^(\d+)\b/.exec(v);
  if (m) return Number(m[1]);
  return /^none\b/i.test(v) ? 0 : null;
};

// The escaped-defects sub-bullet: `found by <who>; lane <lane>: <what>; missed because <why>`.
const ESCAPE_BULLET = /^found by\s+([^;]+);\s*lane\s+([^:]+):/i;

// The Loop signal section: each line by its label (bold and case tolerated), the value after its first colon.
// `null` in a field means the line is there but did not parse; a missing line is absent from `present`.
export function parseLoopSignal(lines) {
  const start = lines.findIndex((l) => /^##\s+Loop signal\b/i.test(l));
  const out = { section: start >= 0, present: [], confirmed: null, rejected: null, rework: null, firstPass: null, specVsIntent: null, escaped: null, escapeClass: null, escapes: [], badEscapes: 0 };
  if (start < 0) return out;
  let inEscaped = false;
  for (const raw of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(raw)) break;
    const line = raw.replace(/\*\*/g, '');
    if (/^\s+[-*]\s+/.test(line)) {
      if (!inEscaped) continue;
      const m = ESCAPE_BULLET.exec(line.replace(/^\s+[-*]\s+/, ''));
      if (m) out.escapes.push({ who: m[1].trim(), lane: m[2].trim() });
      else out.badEscapes++;
      continue;
    }
    const top = /^[-*]\s+(.*)$/.exec(line);
    if (!top) continue;
    inEscaped = false;
    const hit = LOOP_LINES.find(([, re]) => re.test(top[1]));
    if (!hit || out.present.includes(hit[0])) continue;
    const key = hit[0];
    out.present.push(key);
    const colon = top[1].indexOf(':');
    const value = colon < 0 ? '' : top[1].slice(colon + 1).trim();
    if (key === 'mustFixes') {
      const none = /^none\b/i.test(value);
      const c = /^(\d+)\s+confirmed\b/i.exec(value);
      const r = /\b(\d+)\s+rejected\b/i.exec(value);
      out.confirmed = none ? 0 : c ? Number(c[1]) : null;
      out.rejected = none ? 0 : r ? Number(r[1]) : null;
    } else if (key === 'firstPass') {
      const m = /^(\d+)\s+of\s+(\d+)\b/i.exec(value);
      out.firstPass = m ? { accepted: Number(m[1]), tasks: Number(m[2]) } : null;
    } else if (key === 'escaped') {
      inEscaped = true;
      const n = /^(\d+)\b/.exec(value);
      if (Number(n?.[1]) === 0 && PENDING.test(value)) out.escapeClass = 'not yet known';
      else if (n) [out.escaped, out.escapeClass] = [Number(n[1]), 'count'];
      else if (/^(not yet known|none (known )?yet|none so far)\b/i.test(value) || (/^none\b/i.test(value) && PENDING.test(value))) out.escapeClass = 'not yet known';
      else if (/^none\b/i.test(value)) [out.escaped, out.escapeClass] = [0, 'none'];
      else out.escapeClass = 'unparsed';
    } else out[key] = count(value);
  }
  return out;
}

// A cost log has a `# Cost log` heading, or, in the older shape, a heading that starts with its date
// (`# 2026-11-15 · <project> · ...`). Anything else in the folder (anomalies, handoffs, the template) is not one.
export function parseCostLog(text) {
  const lines = text.split('\n');
  const isCostLog = lines.some((l) => /^#\s+(Cost log\b(?!.*<YYYY-MM-DD>)|\d{4}-\d{2}-\d{2}\b)/i.test(l));
  const project = /^[ \t]*-[ \t]*Project:[ \t]*([^(\n]*)/m.exec(text.replace(/\*\*/g, ''))?.[1].trim() || '(no Project line)';
  const { rows, unparsed } = dispatchRows(lines);
  return { isCostLog, project, rows, unparsedRows: unparsed, loop: parseLoopSignal(lines) };
}

// ---------- board ----------

export function boardStats(data, keep) {
  const sessions = Object.keys(data?.sessions ?? {});
  const kept = sessions.filter((s) => keep(s) === 'in');
  const cards = Object.values(data?.cards ?? {}).filter((c) => c && typeof c === 'object' && keep(String(c.session ?? '')) === 'in');
  const read = cards.map(readVerdicts);
  const verdicts = read.map((r) => r.verdicts);
  const withVerdict = verdicts.filter((v) => v.length);
  // An unread verdict word before the first read verdict leaves the first round unknown.
  const firstKnown = read.filter((r) => r.verdicts.length && !r.unreadFirst);
  const tokens = cards.filter((c) => typeof c.tokens === 'number');
  return {
    sessions: sessions.length,
    keptSessions: kept.length,
    undated: sessions.filter((s) => keep(s) === 'undated').length,
    cards: cards.length,
    withVerdict: withVerdict.length,
    unreadLines: read.reduce((s, r) => s + r.unread, 0),
    firstKnown: firstKnown.length,
    firstPass: firstKnown.filter((r) => r.verdicts[0] === 'ACCEPT').length,
    reworkLines: verdicts.flat().filter((x) => x === 'REWORK').length,
    reachedAccept: withVerdict.filter((v) => v.includes('ACCEPT')).length,
    tokens: tokens.reduce((s, c) => s + c.tokens, 0),
    noTokens: cards.length - tokens.length,
  };
}

// {data} or {skip: reason}. Reasons are written here, so no path or file content from an error reaches the report.
export function readBoard(source) {
  if (source.skip) return { skip: source.skip };
  try {
    const data = readBoardExport(source);
    const isMap = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
    return isMap(data) && isMap(data.sessions) && isMap(data.cards) ? { data } : { skip: 'the board export holds no board data' };
  } catch (e) {
    if (source.file) return { skip: e instanceof SyntaxError ? `the --board-export file is ${jsonProblem(e)}` : 'the --board-export file could not be read' };
    return { skip: 'the board export did not run (is the board up?); pass --board-export <file>' };
  }
}

// ---------- review panel ----------

const SEVERITIES = ['issue', 'warning', 'suggestion', 'nit', 'question'];

// The `Verdict:` line's severity counts by keyword: null when absent, 'unparsed' when a count is missing.
export function verdictCounts(text) {
  const line = /^\s*Verdict:(.*)$/m.exec(text)?.[1];
  if (line === undefined) return null;
  const counts = {};
  for (const k of SEVERITIES) {
    const m = new RegExp(`(\\d+)\\s*${k}s?\\b`, 'i').exec(line);
    if (!m) return 'unparsed';
    counts[k] = Number(m[1]);
  }
  return counts;
}

// The `Cold read:` grade letter, 'not run', 'unparsed', or null when the line is absent.
export function coldRead(text) {
  const line = /^\s*Cold read:\s*(.*)$/m.exec(text)?.[1];
  if (line === undefined) return null;
  const grade = /^([A-F])\b/.exec(line.trim())?.[1];
  if (grade) return grade;
  return /^not run\b/i.test(line.trim()) ? 'not run' : 'unparsed';
}

export function foundByClass(who = '') {
  const w = who.toLowerCase();
  if (/codex|second review/.test(w)) return 'second reviewer';
  if (/review[- ]panel/.test(w)) return 'review panel';
  if (/refuter/.test(w)) return 'later refuter';
  if (/orchestrator/.test(w)) return 'orchestrator';
  if (/user|owner|in game|player/.test(w)) return 'user in game';
  return 'other';
}

// ---------- reading ----------

const mdFiles = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
const isDir = (dir) => fs.existsSync(dir) && fs.statSync(dir).isDirectory();
const jsonCount = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.json')).length;

// Each .md file in `dir`, parsed first (`parse` returns null for a file of another kind, counted as such whatever its
// name), then filtered by name without .md.
function readFolder(dir, keep, parse) {
  const r = { readable: isDir(dir), files: [], other: 0, unreadable: 0, filtered: 0, undated: 0 };
  if (!r.readable) return r;
  for (const f of mdFiles(dir)) {
    let parsed;
    try {
      parsed = parse(readText(path.join(dir, f)));
    } catch {
      r.unreadable++;
      continue;
    }
    const state = parsed ? keep(f.replace(/\.md$/, '')) : null;
    if (!parsed) r.other++;
    else if (state === 'out') r.filtered++;
    else if (state === 'undated') r.undated++;
    else r.files.push({ file: f, ...parsed });
  }
  return r;
}

const costLog = (text) => {
  const log = parseCostLog(text);
  return log.isCostLog ? log : null;
};

// A clean review has a heading and no table; a file with neither is not a run log (as calibration reads them).
const runLog = (text) => {
  const log = parseRunLog(text);
  return log.tables || log.heading ? { ...log, verdict: verdictCounts(text), cold: coldRead(text) } : null;
};

function readMetrics(dir) {
  if (!isDir(dir)) return { readable: false };
  const runs = loadRuns(dir);
  return { readable: true, runs, files: jsonCount(dir) };
}

// ---------- report ----------

const fmt = (n) => (n === null || n === undefined ? 'n/a' : Number(n).toLocaleString('en-US'));
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : 'n/a');
const cell = (s) => String(s).replace(/\|/g, '\\|');
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const tally = (xs, key) => {
  const m = new Map();
  for (const x of xs) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
};
const recorded = (rows) => rows.filter((d) => d.tokens.kind === 'number');
// n/a, not 0, when no row in the group recorded a number.
const tokenSum = (rows) => (recorded(rows).length ? fmt(sum(recorded(rows).map((d) => d.tokens.n))) : 'n/a');
const listOf = (items) => items.map(([k, n]) => `${k} ${n}`).join(', ') || 'none';

function table(L, head, rows) {
  L.push(`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`);
  for (const r of rows) L.push(`| ${r.map(cell).join(' | ')} |`);
  L.push('');
}

function skippedText(parts) {
  const items = parts.filter(([n]) => n);
  return items.length ? `${sum(items.map(([n]) => n))} (${items.map(([n, why]) => `${n} ${why}`).join(', ')})` : '0';
}

// `sources`: { logs, board: {file} | {board, boardRepo} | {skip}, metrics, reviews } (folders and files resolved by the
// caller), `filter`: the statsFilter options. Throws a `stats:` error when no source at all can be read.
export function statsReport({ logs: logsDir, board: boardSource, metrics: metricsDir, reviews: reviewsDir }, filter = {}) {
  const keep = statsFilter(filter);
  const costLogs = readFolder(logsDir, keep, costLog);
  const board = readBoard(boardSource);
  const reviews = readFolder(reviewsDir, keep, runLog);
  const metrics = readMetrics(metricsDir);
  if (!costLogs.readable && !board.data && !reviews.readable && !metrics.readable) throw new Error('stats: no source could be read (cost logs, board, review run logs or metrics); pass --logs, --board-export, --reviews or --metrics');

  const logs = costLogs.files;
  const rows = logs.flatMap((l) => l.rows.map((r) => ({ ...r, project: l.project })));
  // A per-dispatch table with no rows (a draft never filled in) adds nothing, so it counts as no table.
  const withTable = logs.filter((l) => l.rows.length);
  const noTable = logs.filter((l) => !l.rows.length);
  const bstats = board.data ? boardStats(board.data, keep) : null;
  const L = ['# Run statistics', ''];
  const filters = [['include', filter.include], ['exclude', filter.exclude], ['since', filter.since], ['until', filter.until]].filter(([, v]) => v !== undefined);
  L.push(`Filters: ${filters.length ? filters.map(([k, v]) => `--${k} ${v}`).join(', ') : 'none'}. A cell or line that does not parse is counted as unparsed, never as 0.`, '');

  // Coverage
  L.push('## Coverage', '');
  const undatedNote = (n) => [n, 'with no leading date while --since or --until is set'];
  table(L, ['Source', 'Files read', 'Files skipped or unparsed'], [
    ['Cost logs', costLogs.readable ? String(logs.length) : 'skipped: no folder (--logs)', costLogs.readable ? skippedText([[costLogs.other, 'not a cost log'], [costLogs.unreadable, 'unreadable'], undatedNote(costLogs.undated)]) : 'n/a'],
    ['Board export', board.data ? `${bstats.keptSessions} of ${bstats.sessions} sessions` : `skipped: ${board.skip}`, board.data ? skippedText([undatedNote(bstats.undated)]) : 'n/a'],
    ['Review run logs', reviews.readable ? String(reviews.files.length) : 'skipped: no folder (--reviews)', reviews.readable ? skippedText([[reviews.other, 'not a run log'], [reviews.unreadable, 'unreadable'], undatedNote(reviews.undated)]) : 'n/a'],
    ['Metrics reports', metrics.readable ? String(metrics.runs.length) : 'skipped: no folder (--metrics)', metrics.readable ? skippedText([[metrics.files - metrics.runs.length, 'not a readable schema-1 run report']]) : 'n/a'],
  ]);
  const left = [costLogs.readable && `${costLogs.filtered} cost log(s)`, bstats && `${bstats.sessions - bstats.keptSessions - bstats.undated} board session(s)`, reviews.readable && `${reviews.filtered} review log(s)`].filter(Boolean);
  if (filters.length) L.push(`Left out by the filters: ${left.join(', ') || 'nothing'}. Metrics reports are not filtered.`, '');

  // Dispatches by role
  L.push('## Dispatches by role', '');
  L.push(`${withTable.length} of ${logs.length} cost logs have a per-dispatch table; the other ${noTable.length} are listed in the appendix and add no rows. Numbered rows left out because their cell count differs from the header's: ${sum(logs.map((l) => l.unparsedRows))}.`, '');
  const roles = tally(rows, (d) => d.role).map(([r]) => r);
  table(L, ['Role', 'Rows', 'Rows with tokens', 'Tokens (where recorded)', 'Tokens on another row', 'n/a or see card', 'Tokens unparsed'], roles.map((r) => {
    const rs = rows.filter((d) => d.role === r);
    const k = (kind) => String(rs.filter((d) => kind.includes(d.tokens.kind)).length);
    return [r, String(rs.length), String(recorded(rs).length), tokenSum(rs), k(['in-row']), k(['none', 'card']), k(['unparsed'])];
  }));

  const statusTable = (role, share) => {
    const rs = rows.filter((d) => d.role === role);
    table(L, share ? ['Result', 'Rows', 'Share'] : ['Result', 'Rows'], tally(rs, (d) => d.result ?? 'no status word').map(([s, n]) => (share ? [s, String(n), pct(n, rs.length)] : [s, String(n)])));
  };
  L.push('## Builder reports', '');
  statusTable('builder', false);
  L.push('## Refuter verdicts', '');
  statusTable('refuter', true);

  L.push('## By engine', '');
  const loop = rows.filter((d) => d.role === 'builder' || d.role === 'refuter');
  const engines = [...new Set(loop.map((d) => `${d.role}|${d.engine}`))].sort();
  table(L, ['Role', 'Engine', 'Rows', 'DONE or ACCEPT', 'REWORK', 'BLOCKED, PARTIAL or QUESTION', 'No report or unknown', 'No status word', 'Tokens (where recorded)'], engines.map((k) => {
    const [role, engine] = k.split('|');
    const rs = loop.filter((d) => d.role === role && d.engine === engine);
    const n = (...s) => String(rs.filter((d) => s.includes(d.result)).length);
    return [role, engine, String(rs.length), n('DONE', 'ACCEPT'), n('REWORK'), n('BLOCKED', 'PARTIAL', 'QUESTION'), n('no report', 'unknown'), n(null), tokenSum(rs)];
  }));

  // Loop signal
  L.push('## Loop signal', '');
  const ls = logs.map((l) => ({ file: l.file, ...l.loop }));
  const line = (label, key, field, total) => {
    const present = ls.filter((l) => l.present.includes(key));
    const parsed = present.filter((l) => l[field] !== null);
    return [label, `${parsed.length} of ${logs.length}`, String(present.length - parsed.length), String(logs.length - present.length), total(parsed)];
  };
  // `not yet known` is neither a count nor unparsed: it is shown beside the unparsed count.
  const escapedLine = () => {
    const parsed = ls.filter((l) => l.escaped !== null);
    const notYet = ls.filter((l) => l.escapeClass === 'not yet known').length;
    return ['Escaped defects', `${parsed.length} of ${logs.length}`, `${ls.filter((l) => l.escapeClass === 'unparsed').length} (and ${notYet} not yet known)`, String(ls.filter((l) => !l.escapeClass).length), String(sum(parsed.map((l) => l.escaped)))];
  };
  table(L, ['Line', 'Logs parsed', 'Unparsed', 'Missing', 'Total'], [
    line('Refuter must-fixes confirmed', 'mustFixes', 'confirmed', (p) => String(sum(p.map((l) => l.confirmed)))),
    line('Refuter must-fixes rejected', 'mustFixes', 'rejected', (p) => String(sum(p.map((l) => l.rejected)))),
    line('REWORK rounds', 'rework', 'rework', (p) => String(sum(p.map((l) => l.rework)))),
    line('First-pass ACCEPT', 'firstPass', 'firstPass', (p) => `${sum(p.map((l) => l.firstPass.accepted))} of ${sum(p.map((l) => l.firstPass.tasks))} tasks`),
    line('SPEC VS INTENT entries', 'specVsIntent', 'specVsIntent', (p) => String(sum(p.map((l) => l.specVsIntent)))),
    escapedLine(),
  ]);
  const classes = tally(ls.filter((l) => l.escapeClass), (l) => l.escapeClass);
  L.push(`Escaped defects line by class: ${listOf(classes)}; missing ${ls.filter((l) => !l.escapeClass).length}. \`not yet known\` means the second review or in-game check had not run, so it is not a zero.`);
  const bullets = ls.flatMap((l) => l.escapes);
  L.push(`Escape sub-bullets: ${bullets.length} in the \`found by <who>; lane <lane>: ...\` form, ${sum(ls.map((l) => l.badEscapes))} unparsed. By who caught it: ${listOf(tally(bullets, (e) => foundByClass(e.who)))}. By lane: ${listOf(tally(bullets, (e) => e.lane))}.`, '');

  // Board
  L.push('## Board tasks', '');
  if (!bstats) L.push(`Skipped: ${board.skip}.`, '');
  else {
    table(L, ['Measure', 'Number'], [
      ['Sessions', String(bstats.keptSessions)],
      ['Cards', String(bstats.cards)],
      ['Cards with a verdict', String(bstats.withVerdict)],
      ['Progress lines with a verdict word not read as a verdict', String(bstats.unreadLines)],
      ['First-pass ACCEPT (first verdict is ACCEPT)', `${bstats.firstPass} of ${bstats.firstKnown} (${pct(bstats.firstPass, bstats.firstKnown)})${bstats.withVerdict > bstats.firstKnown ? `; ${bstats.withVerdict - bstats.firstKnown} left out, an earlier line was not read` : ''}`],
      ['REWORK verdict lines', String(bstats.reworkLines)],
      ['Cards reaching ACCEPT', String(bstats.reachedAccept)],
      ['Tokens on cards', `${fmt(bstats.tokens)} (${bstats.noTokens} of ${bstats.cards} cards carry none)`],
    ]);
  }

  // Review panel
  L.push('## Review panel', '');
  if (!reviews.readable) L.push('Run logs skipped: no folder (--reviews).', '');
  else {
    const rl = reviews.files;
    const complete = (o) => o && Object.values(o).every((v) => v !== null);
    const leads = rl.filter((l) => complete(l.leads));
    const ver = rl.filter((l) => complete(l.verification));
    const verdicts = rl.filter((l) => l.verdict && l.verdict !== 'unparsed');
    const s = (xs, f) => sum(xs.map(f));
    const [lc, lp, lr] = [s(leads, (l) => l.leads.confirmed), s(leads, (l) => l.leads.plausible), s(leads, (l) => l.leads.refuted)];
    const unparsed = (xs, f) => xs.filter(f).length;
    table(L, ['Measure', 'Number'], [
      ['Run logs', String(rl.length)],
      ['Leads: raised / confirmed / plausible / refuted', `${s(leads, (l) => l.leads.raised)} / ${lc} / ${lp} / ${lr} (${leads.length} logs; ${unparsed(rl, (l) => l.leads && !complete(l.leads))} unparsed, ${unparsed(rl, (l) => !l.leads)} missing)`],
      ['Verification: checked / confirmed / plausible / refuted', `${s(ver, (l) => l.verification.checked)} / ${s(ver, (l) => l.verification.confirmed)} / ${s(ver, (l) => l.verification.plausible)} / ${s(ver, (l) => l.verification.refuted)} (${ver.length} logs; ${unparsed(rl, (l) => l.verification && !complete(l.verification))} unparsed, ${unparsed(rl, (l) => !l.verification)} missing)`],
      ['Verdicts: issue / warning / suggestion / nit / question', `${SEVERITIES.map((k) => s(verdicts, (l) => l.verdict[k])).join(' / ')} (${verdicts.length} logs; ${unparsed(rl, (l) => l.verdict === 'unparsed')} unparsed, ${unparsed(rl, (l) => !l.verdict)} missing)`],
      ['Cold-read grades', `${listOf(tally(rl.filter((l) => l.cold), (l) => l.cold).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))}; missing ${unparsed(rl, (l) => !l.cold)}`],
    ]);
    const escapes = rl.flatMap((l) => l.escapes);
    L.push(`Escaped defects (\`## Escaped defects\` rows): ${escapes.length}. By who caught it: ${listOf(tally(escapes, (e) => foundByClass(e.foundBy)))}. By lane: ${listOf(tally(escapes.flatMap((e) => e.lanes), (x) => x))}.`);
    const warned = rl.filter((l) => l.warnings.length);
    if (warned.length) L.push(`${sum(warned.map((l) => l.warnings.length))} parser warning(s) in ${warned.map((l) => l.file).join(', ')}: lines the counts above leave out. \`calibration\` prints them.`);
    L.push('');
    const { bySeverity } = aggregate(rl);
    const confirmed = sum(Object.values(bySeverity).map((c) => c.confirmed));
    const fp = sum(Object.values(bySeverity).map((c) => c.falsePositive));
    L.push(fp ? `Precision from developer verdicts: ${confirmed + fp >= MIN_DENOMINATOR ? pct(confirmed, confirmed + fp) : `n/a under ${MIN_DENOMINATOR} verdicts`} (${confirmed} confirmed, ${fp} false-positive).` : `precision is n/a, no developer false-positive verdicts; the verifier refuted ${lr} of ${lc + lp + lr} settled leads (${pct(lr, lc + lp + lr)}).`);
    L.push('Per-lane precision and recall: run `node tools/orc.mjs calibration --logs <the same folder>`.', '');
  }
  if (!metrics.readable) L.push('Agents skipped: no folder (--metrics).', '');
  else {
    const agents = uniqueAgents(metrics.runs);
    const unpriced = new Set();
    const uncounted = agents.filter((a) => typeof a.tokens?.context !== 'number' || typeof a.tokens?.output !== 'number').length;
    // Each model priced on its own, so only an unpriced model's tokens are left out; the cost cell is n/a, not $0.00,
    // when no model of that agent type has a price.
    const priced = (a) => Object.entries(a.tokensByModel ?? {}).map(([m, t]) => {
      const c = cost({ [m]: t }, DEFAULT_PRICES);
      if (c === null) unpriced.add(m);
      return c;
    }).filter((c) => c !== null);
    const costCell = (costs) => (costs.length ? `$${sum(costs).toFixed(2)}` : 'n/a');
    L.push(`Agents from ${metrics.runs.length} metrics report(s), each agent counted once per session:`, '');
    table(L, ['Agent', 'Dispatches', 'Median runtime (min)', 'Context tokens', 'Output tokens', 'API-equivalent cost'], tally(agents, (a) => a.agentType).map(([type]) => {
      const as = agents.filter((a) => a.agentType === type);
      const mins = median(as.map((a) => a.runtimeSeconds));
      return [type, String(as.length), mins === null ? 'n/a' : (mins / 60).toFixed(1), fmt(sum(as.map((a) => a.tokens?.context ?? 0))), fmt(sum(as.map((a) => a.tokens?.output ?? 0))), costCell(as.flatMap(priced))];
    }));
    if (unpriced.size) L.push(`Models with no price: ${[...unpriced].sort().join(', ')}; tokens on them are left out of the cost.`);
    if (uncounted) L.push(`${uncounted} agent record(s) lack a token count; the token columns leave them out.`);
    const partial = metrics.runs.filter((r) => r.partial).length;
    if (partial) L.push(`${partial} report(s) are partial: routed agents ran outside Claude Code transcripts and are not counted.`);
    L.push('');
  }

  // By project
  L.push('## By project', '');
  const projects = [...new Set(logs.map((l) => l.project))].sort();
  table(L, ['Project', 'Logs', 'Dispatch rows', 'Builder rows', 'Refuter rows', 'REWORK refuter rows', 'Tokens (where recorded)'], projects.map((p) => {
    const rs = rows.filter((d) => d.project === p);
    const refuters = rs.filter((d) => d.role === 'refuter');
    return [p, String(logs.filter((l) => l.project === p).length), String(rs.length), String(rs.filter((d) => d.role === 'builder').length), String(refuters.length), String(refuters.filter((d) => d.result === 'REWORK').length), tokenSum(rs)];
  }));

  // Appendix
  L.push('## Appendix', '', '### Logs with no per-dispatch table', '');
  L.push(...(noTable.length ? noTable.map((l) => `- ${l.file}`) : ['none']), '');
  L.push('### Logs whose loop signal did not parse', '');
  const LABELS = { mustFixes: 'Refuter must-fixes', rework: 'REWORK rounds', firstPass: 'First-pass ACCEPT', specVsIntent: 'SPEC VS INTENT entries', escaped: 'Escaped defects' };
  const bad = ls.flatMap((l) => {
    if (!l.section) return [`- ${l.file}: no Loop signal section`];
    const failed = l.present.filter((k) => (k === 'mustFixes' ? l.confirmed === null || l.rejected === null : k === 'escaped' ? l.escapeClass === 'unparsed' : l[k] === null));
    return failed.length ? [`- ${l.file}: ${failed.map((k) => LABELS[k]).join(', ')}`] : [];
  });
  L.push(...(bad.length ? bad : ['none']));
  return `${L.join('\n')}\n`;
}
