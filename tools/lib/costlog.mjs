// Cost-log draft from board data, in the shape of orchestration/README.md "Record format". Read-only: it never
// writes to the board. What the board does not hold is a TODO marker, never a guess.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readText } from './text.mjs';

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

const minutes = (a, b) => {
  const d = (Date.parse(b) - Date.parse(a)) / 60000;
  return Number.isFinite(d) ? Math.round(d) : null;
};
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
    const span = end ? minutes(e.at, end.at) : null;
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

export function costlog(data, sessionId) {
  const session = data.sessions?.[sessionId];
  if (!session) throw new Error(`no session ${sessionId} in the board data`);
  const cards = Object.entries(data.cards ?? {}).filter(([, c]) => c?.session === sessionId).sort(([, a], [, b]) => (a.order ?? 0) - (b.order ?? 0));
  const cardOf = Object.fromEntries(cards);
  const rows = dispatchRows(session);
  const date = /^\d{4}-\d{2}-\d{2}/.exec(sessionId)?.[0] ?? session.started?.slice(0, 10) ?? 'TODO';
  const out = [];
  out.push(`# Cost log draft: ${sessionId}`, '');
  out.push(`- Date: ${date}`);
  out.push('- Project: TODO');
  out.push(`- Branch: ${session.branch || 'TODO'}`);
  out.push(`- Task: ${[session.ticket, session.title].filter(Boolean).join(' ') || 'TODO'}`);
  out.push(`- Outcome: TODO (board status: ${session.status ?? 'unset'}${session.completed ? `, completed ${session.completed}` : ''})`, '');
  out.push('Tokens are recorded per card, not per dispatch, so the Tokens column points at the per-card summary instead of splitting them.', '');
  out.push('| # | Agent | Model | Purpose | Card | Start | Tokens | Tools | Time | Result | Value |');
  out.push('|---|---|---|---|---|---|---|---|---|---|---|');
  rows.forEach((r, i) => {
    const purpose = r.card && cardOf[r.card]?.title ? cardOf[r.card].title : `#${r.task}`;
    out.push(`| ${i + 1} | ${cell(r.agent)} | TODO | ${cell(purpose)} | ${cell(r.card ?? '-')} | ${cell(r.start ?? 'TODO')} | see card | TODO | ${r.time} | ${cell(r.result ?? 'TODO (no end event)')} | TODO |`);
  });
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
    if (typeof c.tokens === 'number') tokenSum += c.tokens;
    else tokensKnown = false;
    out.push(`| ${cell(id)} | ${cell(c.title)} | ${cell(c.agent ?? '')} | ${n} | ${c.tokens ?? 'TODO'} | ${cell(c.commit ?? '')} | ${cell(stages)} | ${verdicts.join(', ')} |`);
  }
  const mins = rows.reduce((s, r) => s + (r.minutes ?? 0), 0);
  const open = rows.filter((r) => r.result === null).length;
  const { skipped } = usableEvents(session);
  // No verdict line on any card means the board does not hold these counts: TODO, never 0.
  const noVerdicts = 'TODO (no card progress line starts with "verdict")';
  const reworkRounds = verdictsByCard.length ? verdictsByCard.flat().filter((v) => v === 'REWORK').length : noVerdicts;
  const firstPass = firstVerdicts.length ? `${firstVerdicts.filter((v) => v === 'ACCEPT').length} of ${firstVerdicts.length} tasks` : verdictsByCard.length ? 'TODO' : noVerdicts;
  out.push('', '## Totals', '');
  out.push(`- Tokens: ${tokensKnown ? tokenSum : 'TODO'} (sum of card tokens${tokensKnown ? '' : '; a card has no numeric tokens'})`);
  out.push(`- Wall clock: ${mins} min across ${rows.length} dispatch(es)${open ? `; ${open} without an end event (TODO)` : ''}`);
  out.push('- Orchestrator context: TODO k → TODO k');
  out.push('- Model per dispatch, Tools, Value: TODO', '');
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
