// Cost-log draft from board data and the usage read by usage.mjs, in the shape of orchestration/README.md "Record
// format", and the check of a finished log. Read-only: it never writes to the board. A figure no source holds is a TODO
// or `n/a (<why>)`, never a guess.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cells } from './calibration.mjs';
import { readText } from './text.mjs';
import { parseTokens } from './stats.mjs';
import { minutesBetween } from './usage.mjs';

export const EXPORT_MAX_BYTES = 256 * 1024 * 1024;

const DISPATCH = /^(\S+) dispatched on #(\S+)/;

export function readBoardExport({ file, board, boardRepo }) {
  if (file) return JSON.parse(readText(file));
  const cli = path.join(boardRepo, 'local', 'board.js');
  if (!fs.existsSync(cli)) throw new Error(`no board CLI at ${cli}`);
  const port = /^https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)/.exec(board)?.[1];
  if (!port) throw new Error(`--board must be http://localhost:<port>, got ${board}`);
  const r = spawnSync(process.execPath, [cli, 'export'], { encoding: 'utf8', shell: false, maxBuffer: EXPORT_MAX_BYTES, env: { ...process.env, ORC_BOARD_PORT: port } });
  if (r.error?.code === 'ENOBUFS') throw new Error(`board export is larger than ${EXPORT_MAX_BYTES / 1024 / 1024} MiB; export to a file and pass --board-export`);
  if (r.status !== 0) throw new Error(`board export failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return JSON.parse(r.stdout);
}

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

// Rows: one per dispatch event; the span ends at the next top-level event naming the same card.
// Events that are not objects with a text are skipped and counted, never a crash.
export function usableEvents(session) {
  const raw = Array.isArray(session.events) ? session.events : session.events == null ? [] : [session.events];
  const events = raw.filter((e) => e && typeof e === 'object' && !Array.isArray(e) && typeof e.text === 'string');
  return { events, skipped: raw.length - events.length };
}

export function dispatchRows(session) {
  const { events } = usableEvents(session);
  const rows = [];
  events.forEach((e, i) => {
    const m = DISPATCH.exec(e.text);
    if (!m) return;
    const end = e.card ? events.slice(i + 1).find((x) => x.card === e.card) : undefined;
    const span = end ? minutesBetween(e.at, end.at) : null;
    // An end event without usable times still ends the span: its text is the Result, the time is a TODO.
    const time = !end ? 'TODO (no end event)' : span === null ? 'TODO (no time on the start or end event)' : span;
    rows.push({ agent: m[1], task: m[2], card: e.card ?? null, start: e.at, end: end?.at ?? null, minutes: span, time, result: end?.text ?? null });
  });
  return rows;
}

// A refuter round's card progress line (orchestration/board.md "Verdict lines"): `verdict X` opening the line, after a
// `refuter 2` or `r2` prefix, or opening a clause after `:`, `;` or `.`; else, on older cards, the bare word opening the
// line or following `refuter:`. Uppercase only.
const VERDICT = /(?:^(?:(?:refuter|r)\s*\d*\s+)?|[:;.]\s+)[Vv]erdict:?\s+(revised to\s+)?(ACCEPT|REWORK)\b/i;
const BARE_VERDICT = /^(?:refuter\s*\d*:\s*)?(ACCEPT|REWORK)\b/i;
// `REWORK fixed inline` tells what became of a verdict already given.
const OUTCOME = /^(?:refuter\s*\d*:\s*)?(?:ACCEPT|REWORK)\s+(?:fixed|fixes|round|applied|done)\b/;
const upper = (word) => word !== undefined && word === word.toUpperCase();

// A card's verdicts in order (a `revised to` line replaces the previous one), how many lines hold an uppercase verdict
// word that was not read as one, and whether such a line came before the first verdict.
export function readVerdicts(card) {
  const verdicts = [];
  let unread = 0;
  let unreadFirst = false;
  for (const p of Array.isArray(card?.progress) ? card.progress : []) {
    if (typeof p?.text !== 'string') continue;
    const text = p.text.trim();
    if (OUTCOME.test(text)) continue;
    const m = VERDICT.exec(text);
    const word = [m?.[2], BARE_VERDICT.exec(text)?.[1]].find(upper);
    if (!word) {
      if (!/\b(?:ACCEPT|REWORK)\b/.test(text)) continue;
      unread++;
      if (!verdicts.length) unreadFirst = true;
    } else if (m?.[1] && verdicts.length) verdicts[verdicts.length - 1] = word;
    else verdicts.push(word);
  }
  return { verdicts, unread, unreadFirst };
}
export const cardVerdicts = (card) => readVerdicts(card).verdicts;

// A card's tokens as one number: agents have also written `{builder: n, refuter: n}`. Null when it holds no number.
export function cardTokens(card) {
  const t = card?.tokens;
  if (typeof t === 'number') return t;
  if (!t || typeof t !== 'object') return null;
  const parts = Object.values(t);
  return parts.length && parts.every((n) => typeof n === 'number') ? parts.reduce((a, b) => a + b, 0) : null;
}

// The task's window and cards, for reading its usage. It starts with the board session: planning done earlier cannot be
// told from other work in the same Claude Code session, so it is left out and the draft says so. With no `completed` it
// runs to now; with no readable time at all it starts never, so nothing is claimed by the clock (taskUsage warns).
export function sessionWindow(data, sessionId, now = Date.now()) {
  if (!data.sessions?.[sessionId]) throw new Error(`no session ${sessionId} in the board data`);
  const span = (session) => {
    const times = [session.started, ...usableEvents(session).events.map((e) => e.at)].map((t) => Date.parse(t)).filter(Number.isFinite);
    const done = Date.parse(session.completed);
    return { since: times.length ? Math.min(...times) : Infinity, until: Number.isFinite(done) ? done : now };
  };
  const own = span(data.sessions[sessionId]);
  return {
    ...own,
    cards: Object.entries(data.cards ?? {}).filter(([, c]) => c?.session === sessionId).map(([id]) => id),
    // The other board sessions open during this one: an agent with no card may be theirs (taskUsage).
    others: Object.entries(data.sessions).filter(([id, x]) => id !== sessionId && x && typeof x === 'object')
      .map(([id, x]) => ({ id, ...span(x) })).filter((o) => o.since <= own.until && o.until >= own.since),
  };
}

const MATCH_MS = 10 * 60000;
// Joins each usage row to the board dispatch it came from, for its card and result: same role, within ten minutes, the
// same card when the row knows its card; rows that know theirs choose first, then the closest pair. A board dispatch
// left over that falls inside a matched agent's run on the same card is that agent resumed, unless that agent had not
// reported yet (then it is a second agent): it joins the row, and its result, being later, replaces the row's. Any other left-over dispatch stays as a row with no usage.
function mergeUsage(boardRows, usageRows) {
  const rows = usageRows.map((u) => ({ ...u, result: null, resumed: 0 }));
  const pairs = rows.flatMap((u) => boardRows
    .filter((b) => b.agent === u.agent && (!u.card || b.card === u.card))
    .map((b) => ({ u, b, known: Boolean(u.card), gap: Math.abs(Date.parse(b.start) - Date.parse(u.start)) })))
    .filter((p) => p.gap <= MATCH_MS)
    .sort((a, b) => b.known - a.known || a.gap - b.gap);
  const free = new Set(boardRows);
  const matched = new Set();
  for (const { u, b } of pairs) {
    if (matched.has(u) || !free.has(b)) continue;
    matched.add(u);
    free.delete(b);
    u.card = b.card;
    u.result = b.result;
    u.reported = b.end;
  }
  for (const b of [...free]) {
    const at = Date.parse(b.start);
    const u = rows.find((r) => !r.routed && r.agent === b.agent && r.card !== null && r.card === b.card
      && at >= Date.parse(r.start) && at <= Date.parse(r.end) && !(DISPATCH.test(r.result) && r.reported === b.start));
    if (!u) continue;
    free.delete(b);
    u.resumed++;
    u.result = b.result;
    u.reported = b.end;
  }
  return [...rows, ...[...free].map((b) => ({ ...b, noUsage: true }))].sort((a, b) => (Date.parse(a.start) || 0) - (Date.parse(b.start) || 0));
}

// The orchestrator opens the board session itself, so a first turn this long after it means another session did.
const LATE_MIN = 30;
const k = (n) => `${Math.round(n / 1000)}k`;
const usd = (n) => `$${n.toFixed(2)}`;

// The orchestrator's two Totals lines from its usage and the draft's rows. A row with no price (a routed run, one with
// no usage, a model missing from the price table) is named, never counted as free.
function orchestratorLines(usage, rows) {
  const o = usage.orchestrator;
  if (!o) return ['- Orchestrator context: TODO k → TODO k (no Claude Code transcript; write `unmeasured (<tool>)` for a tool that keeps none)'];
  if (!o.turns) return ['- Orchestrator context: TODO k → TODO k (the transcript has no orchestrator turn in this task\'s window; pass --transcript for the session that ran it)'];
  const out = [`- Orchestrator context: ${k(o.start)} → ${k(o.end)} - peak ${k(o.peak)}, ${o.turns} turns, ${o.model}, from the board session's start (planning before it is not counted)`];
  if (usage.shared) out[0] += `; ${usage.shared} agent(s) of other tasks ran in the same window, so these turns are shared with those tasks`;
  if (o.late > LATE_MIN) out[0] += `; its first turn is ${o.late} min after that start, so a part run in an earlier Claude Code session is not counted`;
  const priced = rows.filter((r) => typeof r.cost === 'number');
  const unpriced = rows.length - priced.length;
  if (o.cost === null) out.push('- Orchestrator share: n/a (no list price for its model)');
  else if (unpriced && !priced.length) out.push(`- Orchestrator share: n/a (none of the ${unpriced} dispatches has a price; the orchestrator cost ${usd(o.cost)} at API list prices)`);
  else {
    const agents = priced.reduce((s, r) => s + r.cost, 0);
    const share = o.cost + agents > 0 ? Math.round((100 * o.cost) / (o.cost + agents)) : 0;
    out.push(`- Orchestrator share: ${share}% of cost - ${usd(o.cost)} of ${usd(o.cost + agents)} at API list prices${unpriced ? `; ${unpriced} dispatch(es) have no price and are left out, so the true share is lower` : ''}`);
  }
  return out;
}

// What a finished cost log still leaves unrecorded, one string per problem (`costlog check`).
export function checkCostLog(text) {
  const problems = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  // `see card` counts only when the Per card table holds that card's number.
  const cardCounts = new Set();
  let per = -1;
  for (const l of lines) {
    if (!/^\s*\|/.test(l)) per = -1;
    else if (cells(l)[0] === 'Card') per = cells(l).indexOf('Tokens');
    else if (per > 0 && parseTokens(cells(l)[per]).n > 0) cardCounts.add(cells(l)[0]);
  }
  let cols = null;
  let rows = 0;
  const counted = new Set(); // row numbers that hold a count
  const refs = []; // rows that say their tokens are on another row
  lines.forEach((l, i) => {
    const at = `line ${i + 1}`;
    if (/\bTODO\b/.test(l)) problems.push(`${at}: a TODO is left: ${l.trim().slice(0, 80)}`);
    if (!/^\s*\|/.test(l)) {
      cols = null;
      return;
    }
    const c = cells(l);
    if (c[0] === '#') {
      const agent = c.indexOf('Agent');
      const tokens = c.indexOf('Tokens');
      cols = agent >= 0 && tokens >= 0 ? { agent, tokens, card: c.indexOf('Card'), n: c.length } : null;
      return;
    }
    if (!cols || /^:?-+:?$/.test(c[0])) return;
    rows++;
    const no = /^\W*(\d+\w*)/.exec(c[0])?.[1];
    if (!no) problems.push(`${at}: the row has no number ("${c[0]}")`);
    if (c.length !== cols.n) {
      problems.push(`${at}: the row has ${c.length} cells, its header ${cols.n}`);
      return;
    }
    const cell = c[cols.tokens];
    const kind = parseTokens(cell);
    if (kind.kind === 'number' && kind.n > 0) counted.add(no);
    if (kind.kind === 'in-row') refs.push({ at, no, to: /\(in\s+(?:row\s*)?#?(\d+\w*)/i.exec(cell)?.[1], cell });
    const known = (kind.kind === 'number' && kind.n > 0) || kind.kind === 'in-row' || (kind.kind === 'card' && cardCounts.has(c[cols.card])) || /^n\/a\s*\([^)]*\w[^)]*\)/i.test(cell);
    if (!known && !/\bTODO\b/.test(cell)) problems.push(`${at}: ${c[cols.agent]} has no token count ("${cell}"): write the number, or \`n/a (<why>)\``);
  });
  for (const r of refs) if (r.to === r.no || !counted.has(r.to)) problems.push(`${r.at}: "${r.cell}" names no other row with a token count`);
  if (!rows) problems.push('no per-dispatch table (a header row starting with # that names Agent and Tokens)');
  const context = lines.find((l) => /^- Orchestrator context:/.test(l));
  if (!context) problems.push('no "- Orchestrator context:" line');
  else if (!/TODO/.test(context) && !/:\s*~?\d[\d.,]*\s*k?\s*(?:→|->)\s*~?\d[\d.,]*\s*k?/i.test(context) && !/:\s*unmeasured \([^)]*\w[^)]*\)/.test(context)) {
    problems.push(`the orchestrator's context is not recorded ("${context.slice(24).trim().slice(0, 80)}"): draft the log with \`costlog\`, which reads it from the transcript, or write \`unmeasured (<tool>)\` for a tool that keeps none`);
  }
  // A tool with no transcript has no cost to share, so `unmeasured` needs no share line.
  const share = lines.find((l) => /^- Orchestrator share:/.test(l));
  if (!share) {
    if (context && !/TODO|unmeasured/.test(context)) problems.push('no "- Orchestrator share:" line');
  } else if (!/TODO/.test(share) && !/:\s*~?\d[\d.]*\s*% of cost\b/.test(share) && !/:\s*n\/a \([^)]*\w[^)]*\)/.test(share)) {
    problems.push(`the orchestrator's share is not recorded ("${share.slice(22).trim().slice(0, 80)}"): write \`<n>% of cost\`, or \`n/a (<why>)\``);
  }
  return problems;
}

export function costlog(data, sessionId, usage = null) {
  const session = data.sessions?.[sessionId];
  if (!session) throw new Error(`no session ${sessionId} in the board data`);
  const cards = Object.entries(data.cards ?? {}).filter(([, c]) => c?.session === sessionId).sort(([, a], [, b]) => (a.order ?? 0) - (b.order ?? 0));
  const cardOf = Object.fromEntries(cards);
  const boardRows = dispatchRows(session);
  const rows = usage ? mergeUsage(boardRows, usage.rows) : boardRows;
  const date = /^\d{4}-\d{2}-\d{2}/.exec(sessionId)?.[0] ?? session.started?.slice(0, 10) ?? 'TODO';
  const out = [];
  out.push(`# Cost log draft: ${sessionId}`, '');
  out.push(`- Date: ${date}`);
  out.push('- Project: TODO');
  out.push(`- Branch: ${session.branch || 'TODO'}`);
  out.push(`- Task: ${[session.ticket, session.title].filter(Boolean).join(' ') || 'TODO'}`);
  out.push(`- Outcome: TODO (board status: ${session.status ?? 'unset'}${session.completed ? `, completed ${session.completed}` : ''})`, '');
  out.push(usage
    ? `Tokens, Model, Tools and Time come from ${usage.orchestrator ? 'the session transcript and the dispatch ledger' : 'the dispatch ledger; a dispatch it does not hold points at the per-card summary'}. Tokens is an agent's context when it finished (Codex: uncached input plus output); an agent that was resumed is one row.`
    : 'Tokens are recorded per card, not per dispatch, so the Tokens column points at the per-card summary instead of splitting them.', '');
  out.push('| # | Agent | Model | Purpose | Card | Start | Tokens | Tools | Time | Result | Value |');
  out.push('|---|---|---|---|---|---|---|---|---|---|---|');
  rows.forEach((r, i) => {
    const title = r.card ? cardOf[r.card]?.title : null;
    if (usage && !r.noUsage) {
      const tokens = r.tokens ?? `n/a (${r.routed ? 'the tool left no count for this run' : 'no usage in the transcript'})`;
      const result = r.result ?? (r.exit ? `TODO (exit ${r.exit})` : 'TODO');
      out.push(`| ${i + 1} | ${cell(r.agent)} | ${cell(r.model ?? 'n/a')} | ${cell(`${r.purpose || title || 'TODO'}${r.resumed ? ` (resumed ${r.resumed}x)` : ''}${r.alsoFits?.length ? ` TODO: its brief names no card and ${r.alsoFits.join(', ')} was open too; keep the row in one log only` : ''}`)} | ${cell(r.card ?? '-')} | ${cell(r.start)} | ${tokens} | ${r.tools ?? 'n/a'} | ${r.minutes ?? 'n/a'} | ${cell(result)} | TODO |`);
      return;
    }
    const purpose = title || `#${r.task}`;
    out.push(`| ${i + 1} | ${cell(r.agent)} | TODO | ${cell(purpose)} | ${cell(r.card ?? '-')} | ${cell(r.start ?? 'TODO')} | ${usage?.orchestrator ? 'TODO (no transcript or ledger entry)' : 'see card'} | TODO | ${r.time} | ${cell(r.result ?? 'TODO (no end event)')} | TODO |`);
  });
  // Runs another tool recorded with no card: nothing says whose they are.
  if (usage?.unplaced?.length) {
    out.push('');
    for (const e of usage.unplaced) out.push(`TODO: a ${cell(e.role)} run on ${cell(e.tool)} at ${cell(e.startedUtc)} (${e.tokens ?? 'no count'} tokens, brief ${cell(e.brief ?? '?')}) names no card; add its row if it was this task's, else delete this line`);
  }
  out.push('', '## Per card', '');
  out.push('| Card | Title | Agent | Dispatches | Tokens | Commit | Stages | Verdicts |');
  out.push('|---|---|---|---|---|---|---|---|');
  let tokenSum = 0;
  let tokensKnown = cards.length > 0;
  const verdictsByCard = [];
  const firstVerdicts = []; // of the cards with no unread line before it
  let unreadLines = 0;
  for (const [id, c] of cards) {
    const n = rows.filter((r) => r.card === id).length;
    const stages = Array.isArray(c.stages) ? c.stages.map((s) => `${s.label}: ${s.state}`).join(', ') : '';
    const { verdicts, unread, unreadFirst } = readVerdicts(c);
    unreadLines += unread;
    if (verdicts.length) verdictsByCard.push(verdicts);
    if (verdicts.length && !unreadFirst) firstVerdicts.push(verdicts[0]);
    const cardSum = cardTokens(c);
    if (cardSum !== null) tokenSum += cardSum;
    else tokensKnown = false;
    out.push(`| ${cell(id)} | ${cell(c.title)} | ${cell(c.agent ?? '')} | ${n} | ${cardSum ?? (usage?.orchestrator ? 'n/a' : 'TODO')} | ${cell(c.commit ?? '')} | ${cell(stages)} | ${verdicts.join(', ')} |`);
  }
  const mins = rows.reduce((s, r) => s + (r.minutes ?? 0), 0);
  const open = boardRows.filter((r) => r.result === null).length;
  const { skipped } = usableEvents(session);
  // No verdict line on any card means the board does not hold these counts: TODO, never 0.
  const noVerdicts = 'TODO (no card progress line starts with "verdict")';
  const reworkRounds = verdictsByCard.length ? verdictsByCard.flat().filter((v) => v === 'REWORK').length : noVerdicts;
  const firstPass = firstVerdicts.length ? `${firstVerdicts.filter((v) => v === 'ACCEPT').length} of ${firstVerdicts.length} tasks` : verdictsByCard.length ? 'TODO' : noVerdicts;
  out.push('', '## Totals', '');
  if (usage) {
    const counted = rows.filter((r) => typeof r.tokens === 'number');
    const rest = rows.length - counted.length;
    out.push(rest && !counted.length
      ? `- Tokens: n/a (none of the ${rest} rows above has a count)`
      : `- Tokens: ${counted.reduce((s, r) => s + r.tokens, 0)} (sum of the rows above${rest ? `; ${rest} without a count` : ''})`);
  } else out.push(`- Tokens: ${tokensKnown ? tokenSum : 'TODO'} (sum of card tokens${tokensKnown ? '' : '; a card has no numeric tokens'})`);
  out.push(`- Wall clock: ${mins} min across ${rows.length} dispatch(es)${open ? `; ${open} without an end event (TODO)` : ''}`);
  if (usage) out.push(...orchestratorLines(usage, rows), '');
  else out.push('- Orchestrator context: TODO k → TODO k', '- Model per dispatch, Tools, Value: TODO', '');
  if (skipped) out.push(`TODO: ${skipped} board event(s) skipped (not an object with a text)`, '');
  out.push('## Loop signal', '');
  out.push('- Spec defects found by builder: TODO (none | list)');
  out.push('- Refuter must-fixes: TODO (<n> confirmed, <n> rejected)');
  const check = verdictsByCard.length && unreadLines ? ` - TODO check: ${unreadLines} progress line(s) with an unread verdict word` : '';
  out.push(`- REWORK rounds: ${reworkRounds}${check}`);
  out.push(`- First-pass ACCEPT: ${firstPass}${check}`);
  out.push('- SPEC VS INTENT entries: TODO (<n>)');
  out.push('- Escaped defects: TODO (<n | none | not yet known>, then one sub-bullet per defect: found by <codex second review | review panel | later refuter | orchestrator | user in game | other>; lane <lane or none>: <what>; missed because <why>)', '');
  out.push('## Spec misses', '', 'TODO', '');
  return out.join('\n');
}
