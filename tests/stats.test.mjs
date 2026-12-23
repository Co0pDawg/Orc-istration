// stats: run statistics from cost logs, a board export, review run logs and metrics reports. Fixtures are written
// into temp folders from the strings below, in the real shapes (orchestration/log/TEMPLATE.md, the board export of
// tests/tooling.test.mjs, review/calibration.md run logs, review/metrics.md reports).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isolateHome } from './helpers.mjs';
import { main } from '../tools/orc.mjs';
import { statsFilter, parseTokens, resultStatus, engineOf, roleOf, parseLoopSignal, parseCostLog, boardStats, readBoard, verdictCounts, coldRead, foundByClass, statsReport } from '../tools/lib/stats.mjs';
import { cardVerdicts, costlog } from '../tools/lib/costlog.mjs';
import { loadRuns, uniqueAgents } from '../tools/lib/metrics.mjs';

isolateHome();
const tempDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `orc-stats-${name}-`));
// No config.json: the board default is skipped unless a test writes one.
process.env.ORC_DATA_DIR = tempDir('data');

async function run(argv) {
  const out = [];
  const err = [];
  const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => '' });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const write = (dir, files) => {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
};

// Format v2: per-dispatch table with Card, v2 loop lines and escape sub-bullets (one unparsed).
const V2 = `# Cost log: 2026-12-01 acme build

- Date: 2026-12-01
- Project: Acme (owner/acme, private)
- Branch: feature/build
- Task: build the thing
- Outcome: shipped

| # | Agent | Model | Purpose | Card | Tokens | Tools | Time | Result | Value |
|---|---|---|---|---|---|---|---|---|---|
| 1 | builder | opus | build | acme-1 | 120,000 | 40 | 12 | DONE, 43 tests | earned |
| 2 | refuter | sonnet | refute | acme-1 | ~80k | 20 | 9 | REWORK (2 must-fix), accepted inline after | earned |
| 3 | builder | antigravity (routed) | rework 1 | acme-1 | (in 1) | n/a | 5 | DONE | earned |
| 4 | refuter | gpt-5 via codex | refute round 2 | acme-1 | see card | n/a | 4 | ACCEPT | earned |
| 5 | review panel | opus/sonnet | pre-PR review | n/a | 1.2M | n/a | 60 | needs changes: 8 warnings | earned |
| 6 | researcher | haiku | standards | acme-2 | n/a | n/a | 3 | standards applied | marginal |
| 7 | builder | in-session | fix | acme-2 | lots | n/a | 2 | quota 429, no report | waste |

## Loop signal

- Spec defects found by builder: none
- Refuter must-fixes: 2 confirmed, 1 rejected
- REWORK rounds: 1 - one builder round
- First-pass ACCEPT: 1 of 2 tasks
- SPEC VS INTENT entries: 1
- Escaped defects: 2
  - found by codex second review; lane code-reviewer: null deref; missed because untested
  - found by user in game; lane none: menu froze; missed because no live run
  - the save file grew
`;

// Legacy: per-card-only table, free-text and bold loop lines.
const LEGACY = `# Cost log: 2026-12-02 widget legacy

- Date: 2026-12-02
- Project: Widget
- Outcome: shipped

| Card | What | Tokens | Result |
|---|---|---|---|
| w-1 | builder + refuter | 500,000 | done |

## Loop signal

- **Refuter must-fixes:** all confirmed
- **REWORK rounds:** 2 builder rounds
- SPEC VS INTENT entries: none
- **Escaped defects:** none known yet; the in-game check has not run
`;

// Columns in another order, no Card or Model, and no Loop signal section.
const REORDERED = `# Cost log: 2026-12-03 widget fix

- Project: Widget (owner/widget)

| # | Tokens | Result | Agent | Purpose |
|---|---|---|---|---|
| 1 | 2k | REWORK: one test | refuter | refute |
| 2 | 3000 | done, 12 tests | builder | fix |
`;

const BOARD = {
  sessions: {
    '2026-12-01-acme-build': { title: 'Acme build' },
    '2026-12-02-widget-legacy': { title: 'Widget' },
    '2026-11-20-acme-old': { title: 'old' },
    'widget-undated': { title: 'no date' },
  },
  cards: {
    'acme-1': { session: '2026-12-01-acme-build', tokens: 1000, progress: [{ at: 't', text: 'build green' }, { at: 't', text: 'verdict REWORK: 2 must-fixes' }, { at: 't', text: 'rework 1 started' }, { at: 't', text: 'verdict ACCEPT: clean' }] },
    'acme-2': { session: '2026-12-01-acme-build', tokens: 500, progress: [{ text: 'Verdict ACCEPT' }, { text: 'verdict revised to REWORK: missed a case' }, { text: 'verdict ACCEPT: fixed' }] },
    'acme-3': { session: '2026-12-01-acme-build', progress: [{ text: 'ACCEPT clean first time' }] },
    'widget-1': { session: '2026-12-02-widget-legacy', tokens: 'lots', progress: [{ text: 'rework 1 started' }, { text: 'accept later' }, { bad: true }, null] },
    'old-1': { session: '2026-11-20-acme-old', tokens: 999, progress: [{ text: 'verdict ACCEPT' }] },
    'undated-1': { session: 'widget-undated', tokens: 7, progress: [{ text: 'verdict REWORK' }] },
    'not-a-card': null,
  },
};

const RUN_LOG = `# Review Log: feature/acme → main

Date: 2026-12-02
Agents: review-code-explorer (code-reviewer), review-verifier
Leads: 4 raised, 2 confirmed, 1 plausible, 1 refuted
Verification: 3 checked, 2 confirmed, 1 plausible, 0 refuted
Verdict: needs changes — 1 issue / 2 warning / 3 suggestion / 0 nit / 1 question
Cold read: B — 1 omission / 0 contradiction / 0 unsupported, 0 dropped; blind

| # | Severity | Agent | Finding (one line) | Where | Verdict |
|---|----------|-------|--------------------|-------|---------|
| 1 | issue | code-reviewer | null check | a.js:1 | confirmed |
| 2 | warning | silent-failure-hunter | swallowed error | b.js:2 | _pending_ |

## Escaped defects

| # | Lane | Defect (one line) | Where | Found by | Why missed |
|---|------|-------------------|-------|----------|------------|
| 1 | code-reviewer | off by one | a.js:9 | second reviewer (codex) | no edge test |
| 2 | silent-failure-hunter, code-reviewer | lost write | b.js:3 | teammate | not traced |
| 3 | code-reviewer | crash on load | c.js:1 | user in game | no live run |
| 4 | pr-test-analyzer | weak test | t.js:1 | later refuter | not run |
`;

const RUN_LOG_2 = `# Review Log: feature/widget → main

Leads: 3 raised, 1 confirmed
Verdict: approve
Cold read: not run (no account)
`;

const RUN_LOG_3 = `# Review Log: feature/x → main

Cold read: excellent
`;

const agent = (agentId, agentType, context, extra = {}) => ({ agentId, agentType, runtimeSeconds: 600, tokens: { context, output: 10 }, tokensByModel: { 'claude-opus-5-5': { input: 1_000_000, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, context } }, ...extra });
const report = (runId, agents, extra = {}) => JSON.stringify({ schemaVersion: 1, runId, startedUtc: '2026-12-02T10:00:00Z', sessionId: 'sess-a', agents, ...extra });

// Every source, under one root. Returns the CLI arguments that read them.
function fixtures(root = tempDir('all')) {
  const logs = write(path.join(root, 'log'), {
    '2026-12-01-acme-build.md': V2,
    '2026-12-02-widget-legacy.md': LEGACY,
    '2026-12-03-widget-fix.md': REORDERED,
    '2026-11-20-acme-old.md': V2.replace('Project: Acme', 'Project: Old'),
    'anomalies.md': '# Anomalies\n\n- odd\n',
  });
  const reviews = write(path.join(root, 'reviews'), {
    '2026-12-02-feature-acme.md': RUN_LOG,
    '2026-12-03-feature-widget.md': RUN_LOG_2,
    '2026-12-04-feature-x.md': RUN_LOG_3,
    '2026-12-05-notes.md': '# Notes\n\nnothing\n',
    'Acme-feature-y.md': RUN_LOG,
  });
  const metrics = write(path.join(root, 'metrics', '2026-12'), {
    // Two overlapping windows of one session hold the same explorer: it counts once, from the fuller window.
    'a.json': report('run-a', [agent('x1', 'review-code-explorer', 1000)]),
    'b.json': report('run-b', [agent('x1', 'review-code-explorer', 1500), agent('v1', 'review-verifier', 200, { tokensByModel: { 'model-unpriced': { input: 5, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, context: 5 } } })], { partial: true }),
    'c.json': '{"not": "a report"}',
  });
  const board = path.join(root, 'board.json');
  fs.writeFileSync(board, JSON.stringify(BOARD));
  return { root, logs, reviews, metrics: path.dirname(metrics), board, args: ['--logs', logs, '--board-export', board, '--reviews', reviews, '--metrics', path.dirname(metrics)] };
}

// ---------- parsers ----------

test('parseTokens reads every Tokens cell form and counts the rest as unparsed, never 0', () => {
  assert.deepStrictEqual(parseTokens('120,000'), { kind: 'number', n: 120000 });
  assert.deepStrictEqual(parseTokens('54464'), { kind: 'number', n: 54464 });
  assert.deepStrictEqual(parseTokens('~80k'), { kind: 'number', n: 80000 });
  assert.deepStrictEqual(parseTokens('300K'), { kind: 'number', n: 300000 });
  assert.deepStrictEqual(parseTokens('1.25M'), { kind: 'number', n: 1250000 });
  assert.deepStrictEqual(parseTokens('~700k (120k+97k)'), { kind: 'number', n: 700000 }, 'a note after the figure');
  assert.deepStrictEqual(parseTokens('42k + 86k + ~1.5k'), { kind: 'number', n: 129500 }, 'a sum');
  assert.deepStrictEqual(parseTokens('27,423 (300,699 cumulative)'), { kind: 'number', n: 27423 }, 'a delta with the running total noted');
  assert.deepStrictEqual(parseTokens('27,423 (delta, not cumulative)'), { kind: 'number', n: 27423 });
  assert.deepStrictEqual(parseTokens("9,000 (in row 5's total)"), { kind: 'in-row' });
  for (const total of ['300k cumulative', '387,732 (exact, cumulative)', '12k (cumulative)', '1k + 2k cumulative']) assert.deepStrictEqual(parseTokens(total), { kind: 'unparsed' }, total);
  assert.deepStrictEqual(parseTokens('n/a'), { kind: 'none' });
  assert.deepStrictEqual(parseTokens('see card'), { kind: 'card' });
  assert.deepStrictEqual(parseTokens('(in 3)'), { kind: 'in-row' });
  for (const bad of ['lots', '', '-', '12abc', '1,2', 'about 300k']) assert.deepStrictEqual(parseTokens(bad), { kind: 'unparsed' }, bad);
});

test('resultStatus takes a leading status word in any case, else the first uppercase one by position', () => {
  assert.equal(resultStatus('DONE, 43 tests'), 'DONE');
  assert.equal(resultStatus('done, 43 tests'), 'DONE', 'older logs wrote it in lowercase');
  assert.equal(resultStatus('Partial (commit blocked)'), 'PARTIAL');
  assert.equal(resultStatus('REWORK (2 must-fix), accepted inline; ACCEPT after'), 'REWORK');
  assert.equal(resultStatus('needs one more: ACCEPT after REWORK'), 'ACCEPT', 'first by position');
  assert.equal(resultStatus('quota 429, no report'), 'no report');
  assert.equal(resultStatus('unknown (may still run)'), 'unknown');
  assert.equal(resultStatus('no rework needed, accepted'), null, 'lowercase words after the start are prose');
  assert.equal(resultStatus('699 tests'), null);
});

test('engineOf and roleOf map the Model and Agent cells', () => {
  assert.equal(engineOf('gpt-5', 'refuter'), 'Codex');
  assert.equal(engineOf('', 'codex refuter'), 'Codex');
  assert.equal(engineOf('antigravity (routed)', 'builder'), 'Antigravity (routed)');
  assert.equal(engineOf('neon', ''), 'Antigravity (routed)');
  assert.equal(engineOf('sonnet', ''), 'Claude Sonnet');
  assert.equal(engineOf('Mid', ''), 'Claude Sonnet');
  assert.equal(engineOf('opus', ''), 'Claude Opus');
  assert.equal(engineOf('in-session', ''), 'Claude Opus');
  assert.equal(engineOf('haiku', ''), 'Claude Haiku');
  assert.equal(engineOf('', 'builder'), 'unspecified');
  assert.equal(roleOf('review-code-explorer'), 'review panel');
  assert.equal(roleOf('Review panel'), 'review panel');
  assert.equal(roleOf('refuter (Mid)'), 'refuter');
  assert.equal(roleOf('builder'), 'builder');
  assert.equal(roleOf('codex'), 'second reviewer');
  assert.equal(roleOf('second reviewer (first try)'), 'second reviewer');
  assert.equal(roleOf('refuter (second review)'), 'refuter', 'a refuter row stays a refuter row');
  assert.equal(roleOf('someone'), 'other');
  // A note about a tool that did not run is not the engine; a cell that is only a note still is.
  assert.equal(engineOf('opus (in-session; Neon out of quota)', 'builder'), 'Claude Opus');
  assert.equal(engineOf('opus (Codex out of usage)', 'refuter'), 'Claude Opus');
  assert.equal(engineOf('gpt-6.2-astra (Codex, headless)', 'refuter'), 'Codex');
  assert.equal(engineOf('(sonnet)', 'refuter'), 'Claude Sonnet');
  assert.equal(engineOf('claude-opus-5-5-high (Antigravity)', 'builder'), 'Antigravity (routed)', 'a note naming the tool that ran');
  assert.equal(engineOf('gemini-3-pro-preview', 'builder'), 'Gemini (tool not named)');
  assert.equal(roleOf('builder + refuter'), 'builder + refuter');
});

test('parseLoopSignal reads v2 lines and escape sub-bullets; an unparsed value stays null, never 0', () => {
  const v2 = parseLoopSignal(V2.split('\n'));
  assert.equal(v2.section, true);
  assert.deepStrictEqual([v2.confirmed, v2.rejected, v2.rework, v2.specVsIntent, v2.escaped, v2.escapeClass], [2, 1, 1, 1, 2, 'count']);
  assert.deepStrictEqual(v2.firstPass, { accepted: 1, tasks: 2 });
  assert.deepStrictEqual(v2.escapes, [{ who: 'codex second review', lane: 'code-reviewer' }, { who: 'user in game', lane: 'none' }]);
  assert.equal(v2.badEscapes, 1);

  const legacy = parseLoopSignal(LEGACY.split('\n'));
  assert.equal(legacy.confirmed, null, '"all confirmed" has no number: unparsed, not 0');
  assert.equal(legacy.rejected, null);
  assert.equal(legacy.rework, 2, 'bold label, leading integer');
  assert.equal(legacy.specVsIntent, 0, '"none" is 0');
  assert.equal(legacy.escapeClass, 'not yet known');
  assert.equal(legacy.escaped, null, 'not yet known is not a zero');
  assert.equal(legacy.firstPass, null);
  assert.ok(!legacy.present.includes('firstPass'), 'a missing line is absent, not unparsed');

  const lines = (body) => parseLoopSignal(['## Loop signal', '', ...body, '', '## Spec misses', '- REWORK rounds: 9']);
  assert.equal(lines(['- REWORK rounds: a few']).rework, null);
  assert.equal(lines(['- REWORK rounds: 3', '- REWORK rounds: 5']).rework, 3, 'the first line counts');
  assert.equal(lines(['- Refuter must-fixes: none']).confirmed, 0);
  assert.equal(lines(['- Refuter must-fixes: 2 confirmed (one spec error)']).rejected, null);
  assert.equal(lines(['- First-pass ACCEPT: most tasks']).firstPass, null);
  assert.equal(lines(['- Escaped defects: none']).escaped, 0);
  assert.equal(lines(['- Escaped defects: none']).escapeClass, 'none');
  assert.equal(lines(['- Escaped defects: not yet known (no second review)']).escapeClass, 'not yet known');
  assert.equal(lines(['- Escaped defects: none so far; the in-game check has not run']).escapeClass, 'not yet known');
  for (const v of ['none known; the boot test has not run', 'none known; nothing run in game.', 'none known; not yet run in game', 'none known; in-game check pending', 'none - second review skipped, no in-game check yet', 'none - in-game check not performed', 'none - skipped the second review', '0 - in-game checks were skipped', "none; the second review hasn't run"]) {
    const l = lines([`- Escaped defects: ${v}`]);
    assert.deepStrictEqual([l.escapeClass, l.escaped], ['not yet known', null], v);
  }
  assert.equal(lines(['- Escaped defects: 0 - the in-game check has not run']).escapeClass, 'not yet known');
  for (const v of ['none', '0', 'none known', 'none after the panel; it caught one hitch, now fixed', 'none - codex found nothing, live run clean', 'none - nothing found in the second review or the in-game run', 'none; the fix for the untested branch landed', 'none - both checks ran, nothing left untested']) assert.deepStrictEqual(lines([`- Escaped defects: ${v}`]).escaped, 0, v);
  const freeText = lines(['- Escaped defects, found by the panel after the loop accepted:', '  - the drawer moved', '- REWORK rounds: 1']);
  assert.equal(freeText.escapeClass, 'unparsed');
  assert.equal(freeText.badEscapes, 1);
  assert.equal(freeText.rework, 1, 'a top-level line ends the escape bullets');
  assert.equal(lines(['  - found by user; lane x: stray']).escapes.length, 0, 'a sub-bullet outside Escaped defects is ignored');
  assert.equal(lines(['- Escaped defects: 1', '  - found by user; lane x: stray', '- Other: y', '  - found by user; lane z: q']).escapes.length, 1);
  assert.equal(lines(['plain text', '- Something else: 4']).present.length, 0);
  assert.equal(parseLoopSignal(['# Cost log', '- REWORK rounds: 2']).section, false);
});

test('parseCostLog reads every per-dispatch table by header name, in any column order', () => {
  const v2 = parseCostLog(V2);
  assert.equal(v2.isCostLog, true);
  assert.equal(v2.project, 'Acme', 'text before the parenthesis');
  assert.deepStrictEqual(v2.rows.map((r) => [r.role, r.engine, r.result, r.tokens.kind]), [
    ['builder', 'Claude Opus', 'DONE', 'number'],
    ['refuter', 'Claude Sonnet', 'REWORK', 'number'],
    ['builder', 'Antigravity (routed)', 'DONE', 'in-row'],
    ['refuter', 'Codex', 'ACCEPT', 'card'],
    ['review panel', 'Claude Sonnet', null, 'number'],
    ['researcher', 'Claude Haiku', null, 'none'],
    ['builder', 'Claude Opus', 'no report', 'unparsed'],
  ]);
  assert.equal(v2.rows[0].card, 'acme-1');
  const reordered = parseCostLog(REORDERED);
  assert.deepStrictEqual(reordered.rows.map((r) => [r.role, r.result, r.tokens.n, r.model, r.card]), [['refuter', 'REWORK', 2000, '', ''], ['builder', 'DONE', 3000, '', '']]);
  assert.equal(reordered.project, 'Widget');
  assert.equal(parseCostLog(LEGACY).rows.length, 0, 'a per-card table is not a per-dispatch table');
  assert.equal(parseCostLog('# Cost log: x\n').project, '(no Project line)');
  assert.equal(parseCostLog('# Anomalies\n').isCostLog, false);
  assert.equal(parseCostLog('# Handoff: issue 12\n').isCostLog, false);
  assert.equal(parseCostLog('# <date> · <project> · <slug>\n').isCostLog, false, 'the template');
  assert.equal(parseCostLog('# 2026-11-15 · acme · build\n').isCostLog, true, 'the older heading');
  const two = parseCostLog(`${V2}\n## Round 2\n\n| # | Agent | Model | Purpose | Tokens | Result |\n|---|---|---|---|---|---|\n| 1 | refuter | opus | round 2 | 5k | ACCEPT |\n| note | refuter | x | y | z | ACCEPT |\n`);
  assert.equal(two.rows.length, 8, 'a later table counts; a row whose # is not a number does not');
});

test('parseCostLog: a dispatch table split by a blank or prose line keeps its rows; ones that do not fit are counted', () => {
  const head = '# Cost log: x\n\n- Project:\n- Branch: b\n\n| # | Agent | Result |\n|---|---|---|\n| 1 | builder | DONE |\n';
  const split = parseCostLog(`${head}\nRound 2:\n| 2 | refuter | REWORK |\n| 3 | refuter | ACCEPT |\n\n| 4 | refuter |\n`);
  assert.deepStrictEqual(split.rows.map((r) => [r.role, r.result]), [['builder', 'DONE'], ['refuter', 'REWORK'], ['refuter', 'ACCEPT']]);
  assert.equal(split.unparsedRows, 1);
  assert.equal(split.project, '(no Project line)', 'a blank Project line does not take the next line');
  const odd = parseCostLog(`${head}\n| 2b | refuter | REWORK |\n| **3** | refuter | ACCEPT |\n\n|---|---|---|\n| 4 | refuter | REWORK |\n| 5 | refuter |\n`);
  assert.deepStrictEqual([odd.rows.length, odd.unparsedRows], [4, 1], 'a row short of a cell is counted, not shifted');
  assert.equal(parseCostLog(fs.readFileSync(path.join(import.meta.dirname, '..', 'orchestration', 'log', 'TEMPLATE.md'), 'utf8')).isCostLog, false, 'the shipped template');
  assert.equal(parseCostLog('# Cost log: x\n\n- **Project:** Acme (private)\n').project, 'Acme');
  const other = parseCostLog(`${head}\n| Card | Agent | Result |\n|---|---|---|\n| 7 | refuter | REWORK |\n`);
  assert.deepStrictEqual([other.rows.length, other.unparsedRows], [1, 0], 'a table with its own header is another table');
});

test('cardVerdicts: uppercase verdict lines only; revised to replaces the previous one', () => {
  assert.deepStrictEqual(cardVerdicts(BOARD.cards['acme-1']), ['REWORK', 'ACCEPT']);
  assert.deepStrictEqual(cardVerdicts(BOARD.cards['acme-2']), ['REWORK', 'ACCEPT'], 'the revision replaces the first ACCEPT');
  assert.deepStrictEqual(cardVerdicts(BOARD.cards['acme-3']), ['ACCEPT'], 'a bare leading word, as older cards wrote');
  assert.deepStrictEqual(cardVerdicts(BOARD.cards['widget-1']), [], 'lowercase rework and accept are progress');
  assert.deepStrictEqual(cardVerdicts({ progress: [{ text: 'verdict revised to ACCEPT: late' }] }), ['ACCEPT'], 'a revision with nothing to replace adds one');
  assert.deepStrictEqual(cardVerdicts({ progress: [{ text: 'verdict: REWORK (2 must-fixes)' }, { text: 'Verdict: ACCEPT' }, { text: 'refuter REWORK' }] }), ['REWORK', 'ACCEPT'], 'a colon after verdict; another word first is not a verdict line');
  assert.deepStrictEqual(cardVerdicts({ progress: [{ text: 'refuter: verdict REWORK: 2' }, { text: '12 run, 3 survived; verdict REWORK' }, { text: 'refuter: REWORK, 3 must-fixes' }, { text: 'REWORK fixed inline' }, { text: 'verdict ACCEPT' }] }), ['REWORK', 'REWORK', 'REWORK', 'ACCEPT'], 'a prefixed verdict counts; a note on its outcome does not');
  const unread = boardStats({ sessions: { s: {} }, cards: { a: { session: 's', progress: [{ text: 'second refuter ACCEPT' }] }, b: { session: 's', progress: [{ text: 'built' }] } } }, () => 'in');
  assert.deepStrictEqual([unread.withVerdict, unread.unreadLines], [0, 1]);
  const late = boardStats({ sessions: { s: {} }, cards: { a: { session: 's', progress: [{ text: 'refuter REWORK' }, { text: 'verdict ACCEPT' }] } } }, () => 'in');
  assert.deepStrictEqual([late.unreadLines, late.firstKnown, late.firstPass], [1, 0, 0], 'an unread earlier line leaves the first round unknown');
  assert.deepStrictEqual(cardVerdicts({ progress: [{ text: 'r2 verdict REWORK: 1' }, { text: 'Refuter verdict ACCEPT' }] }), ['REWORK', 'ACCEPT']);
  assert.deepStrictEqual(cardVerdicts({}), []);
  assert.deepStrictEqual(cardVerdicts({ progress: 'x' }), []);
});

test('boardStats counts first-pass ACCEPT from the first verdict, and filters cards by their session', () => {
  const all = boardStats(BOARD, statsFilter());
  assert.deepStrictEqual(all, { sessions: 4, keptSessions: 4, undated: 0, cards: 6, withVerdict: 5, unreadLines: 0, firstKnown: 5, firstPass: 2, reworkLines: 3, reachedAccept: 4, tokens: 2506, noTokens: 2 });
  const since = boardStats(BOARD, statsFilter({ since: '2026-12-01' }));
  assert.deepStrictEqual(since, { sessions: 4, keptSessions: 2, undated: 1, cards: 4, withVerdict: 3, unreadLines: 0, firstKnown: 3, firstPass: 1, reworkLines: 2, reachedAccept: 3, tokens: 1500, noTokens: 2 });
  assert.equal(boardStats({}, statsFilter()).cards, 0);
  const twice = { sessions: { 'acme-s': {} }, cards: { c1: { session: 'acme-s', progress: [{ text: 'verdict REWORK: a' }, { text: 'verdict REWORK: b' }, { text: 'verdict ACCEPT: c' }] } } };
  assert.equal(boardStats(twice, statsFilter()).reworkLines, 2, 'REWORK lines, not cards that have one');
});

test('statsFilter: include, exclude, since and until (inclusive), undated names and invalid regexes', () => {
  const f = statsFilter({ include: 'acme|widget', exclude: 'OLD', since: '2026-12-01', until: '2026-12-02' });
  assert.equal(f('2026-12-01-acme-build'), 'in');
  assert.equal(f('2026-12-02-widget'), 'in', 'until is inclusive');
  assert.equal(f('2026-12-03-widget'), 'out');
  assert.equal(f('2026-11-30-acme'), 'out');
  assert.equal(f('2026-12-01-acme-old'), 'out', 'exclude is case-insensitive');
  assert.equal(f('2026-12-01-gizmo'), 'out', 'not included');
  assert.equal(f('acme--2026-12-01-x'), 'in', 'a <project>--<date> name is dated');
  assert.equal(f('acme-no-date-x'), 'undated');
  assert.equal(statsFilter()('anything'), 'in');
  assert.equal(statsFilter({ since: '2026-12-05' })('Acme--2026-12-03-branch'), 'out', 'a <project>--<date> review-log name is dated');
  assert.equal(statsFilter({ since: '2026-12-05' })('Acme--2026-12-06-branch'), 'in');
  assert.equal(statsFilter({ until: '2026-12-01' })('2026-12-02-x'), 'out');
  assert.equal(statsFilter({ exclude: 'x' })('acme'), 'in');
  assert.throws(() => statsFilter({ include: '(' }), /^Error: stats: --include is not a valid regular expression/);
  assert.throws(() => statsFilter({ exclude: '[' }), /^Error: stats: --exclude is not a valid regular expression/);
});

test('foundByClass maps every documented value', () => {
  const documented = ['codex second review', 'review panel', 'later refuter', 'orchestrator', 'user in game', 'other'];
  for (const f of ['README.md', 'log/TEMPLATE.md']) assert.ok(fs.readFileSync(path.join(import.meta.dirname, '..', 'orchestration', f), 'utf8').includes(`found by <${documented.join(' | ')}>`), f);
  assert.deepStrictEqual(documented.map(foundByClass), ['second reviewer', 'review panel', 'later refuter', 'orchestrator', 'user in game', 'other']);
});

test('a costlog draft reads back: the board Result form, and a note when a verdict word was not read', () => {
  const at = (m) => `2026-12-01T10:${m}:00-05:00`;
  const session = { started: at('00'), events: [{ at: at('01'), text: 'builder dispatched on #1', card: 'c' }, { at: at('09'), text: 'builder done: 40 tests pass', card: 'c' }] };
  const draft = costlog({ sessions: { '2026-12-01-acme': session }, cards: { c: { session: '2026-12-01-acme', title: 'Build', progress: [{ text: 'refuter REWORK' }, { text: 'verdict ACCEPT' }] } } }, '2026-12-01-acme');
  const log = parseCostLog(draft);
  assert.deepStrictEqual([log.isCostLog, log.unparsedRows, log.rows.map((r) => [r.role, r.result])], [true, 0, [['builder', 'DONE']]]);
  assert.match(draft, /^- First-pass ACCEPT: TODO - TODO check: 1 progress line\(s\) with an unread verdict word$/m);
});

test('uniqueAgents takes a nested agent from its child report, and keeps it when that report is not loaded', () => {
  const a = { agentId: 'x', childRunId: 'child', tokens: { context: 5 } };
  const parent = { runId: 'parent', sessionId: 's', agents: [a] };
  assert.equal(uniqueAgents([parent]).length, 1);
  assert.deepStrictEqual(uniqueAgents([parent, { runId: 'child', sessionId: 's', agents: [{ agentId: 'x', tokens: { context: 5 } }] }]).map((r) => r.runId), ['child']);
  // Two captures of one window list each other as children: each agent still counts once, and one run stays on top.
  const dir = tempDir('cycle');
  const run = (runId, child) => JSON.stringify({ schemaVersion: 1, runId, startedUtc: '2026-12-02T10:00:00Z', sessionId: 's', childRuns: [{ runId: child }], agents: [{ agentId: 'x', childRunId: child }, { agentId: 'y', childRunId: child }] });
  write(dir, { 'a.json': run('a', 'b'), 'b.json': run('b', 'a'), 'bad.json': JSON.stringify({ schemaVersion: 1, runId: 'bad', startedUtc: '2026-12-02T10:00:00Z', agents: [null] }) });
  const runs = loadRuns(dir);
  assert.equal(runs.length, 2, 'a report whose agents are not objects is left out');
  assert.equal(runs.filter((r) => !r.nestedIn).length, 1);
  assert.deepStrictEqual(uniqueAgents(runs).map((r) => r.agentId).sort(), ['x', 'y']);
});

test('statsReport names what it left out: parser warnings, agents with no token count, unread rows and lines', () => {
  const root = tempDir('left-out');
  const logs = write(path.join(root, 'log'), { '2026-12-01-a.md': '# Cost log: a\n\n| # | Agent | Result |\n|---|---|---|\n| 1 | builder |\n' });
  const reviews = write(path.join(root, 'reviews'), { '2026-12-02-b.md': '# Review Log: b\n\nLeads: 4 raised\n' });
  const metrics = write(path.join(root, 'metrics'), { 'r.json': JSON.stringify({ schemaVersion: 1, runId: 'r', startedUtc: '2026-12-02T10:00:00Z', sessionId: 's', agents: [{ agentId: 'x', agentType: 'refuter' }] }) });
  const board = path.join(root, 'board.json');
  fs.writeFileSync(board, JSON.stringify({ sessions: { s: {} }, cards: { c: { session: 's', progress: [{ text: 'refuter REWORK' }] } } }));
  const md = statsReport({ logs, board: { file: board }, metrics, reviews });
  assert.match(md, /cell count differs from the header's: 1\./);
  assert.match(md, /^\| Progress lines with a verdict word not read as a verdict \| 1 \|$/m);
  assert.match(md, /^1 parser warning\(s\) in 2026-12-02-b\.md/m);
  assert.match(md, /^1 agent record\(s\) lack a token count/m);
});

test('verdictCounts, coldRead and foundByClass', () => {
  assert.deepStrictEqual(verdictCounts(RUN_LOG), { issue: 1, warning: 2, suggestion: 3, nit: 0, question: 1 });
  assert.deepStrictEqual(verdictCounts('Verdict: ok — 2 issues / 1 warnings / 0 suggestions / 0 nits / 0 questions'), { issue: 2, warning: 1, suggestion: 0, nit: 0, question: 0 });
  assert.equal(verdictCounts(RUN_LOG_2), 'unparsed');
  assert.equal(verdictCounts('# no verdict'), null);
  assert.equal(coldRead(RUN_LOG), 'B');
  assert.equal(coldRead(RUN_LOG_2), 'not run');
  assert.equal(coldRead(RUN_LOG_3), 'unparsed');
  assert.equal(coldRead('nothing'), null);
  assert.equal(foundByClass('second reviewer (codex)'), 'second reviewer');
  assert.equal(foundByClass('Second review'), 'second reviewer');
  assert.equal(foundByClass('later refuter'), 'later refuter');
  assert.equal(foundByClass('the owner, in game'), 'user in game');
  assert.equal(foundByClass('player report'), 'user in game');
  assert.equal(foundByClass('teammate'), 'other');
});

test('readBoard turns every failure into a skip reason without a path', () => {
  const dir = tempDir('board');
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{ not json');
  assert.match(readBoard({ file: bad }).skip, /^the --board-export file is not valid JSON/);
  assert.equal(readBoard({ file: path.join(dir, 'missing.json') }).skip, 'the --board-export file could not be read');
  assert.match(readBoard({ board: 'http://localhost:1', boardRepo: dir }).skip, /^the board export did not run/);
  const empty = path.join(dir, 'null.json');
  fs.writeFileSync(empty, 'null');
  assert.equal(readBoard({ file: empty }).skip, 'the board export holds no board data');
  for (const wrong of ['[]', '{"error":"offline"}', '{"sessions":[],"cards":{}}']) {
    fs.writeFileSync(empty, wrong);
    assert.equal(readBoard({ file: empty }).skip, 'the board export holds no board data', wrong);
  }
  assert.equal(readBoard({ skip: 'why' }).skip, 'why');
  for (const r of [readBoard({ file: bad }), readBoard({ board: 'http://localhost:1', boardRepo: dir })]) assert.ok(!r.skip.includes(dir), r.skip);
});

// ---------- the report ----------

test('stats prints every section in order from all four sources, with the counts', async () => {
  const fx = fixtures();
  const r = await run(['stats', ...fx.args, '--since', '2026-12-01']);
  assert.equal(r.code, 0, r.err);
  const md = r.out;
  const sections = ['# Run statistics', '## Coverage', '## Dispatches by role', '## Builder reports', '## Refuter verdicts', '## By engine', '## Loop signal', '## Board tasks', '## Review panel', '## By project', '## Appendix'];
  const at = sections.map((s) => md.indexOf(`\n${s}\n`) >= 0 ? md.indexOf(`\n${s}\n`) : md.indexOf(`${s}\n`));
  assert.ok(at.every((x) => x >= 0), `every section: ${at}`);
  assert.deepStrictEqual([...at].sort((a, b) => a - b), at, 'sections in order');
  assert.ok(!md.includes(fx.root) && !md.includes(os.tmpdir()), 'no folder in the output');

  // Coverage
  assert.match(md, /^\| Cost logs \| 3 \| 1 \(1 not a cost log\) \|$/m);
  assert.match(md, /^\| Board export \| 2 of 4 sessions \| 1 \(1 with no leading date while --since or --until is set\) \|$/m);
  assert.match(md, /^\| Review run logs \| 3 \| 2 \(1 not a run log, 1 with no leading date while --since or --until is set\) \|$/m);
  assert.match(md, /^\| Metrics reports \| 2 \| 1 \(1 not a readable schema-1 run report\) \|$/m);
  assert.match(md, /Left out by the filters: 1 cost log\(s\), 1 board session\(s\), 0 review log\(s\)\. Metrics reports are not filtered\./);

  // Dispatch rows: the old log is filtered out; the per-card-only log adds none.
  assert.match(md, /2 of 3 cost logs have a per-dispatch table; the other 1 are listed in the appendix/);
  assert.match(md, /^\| builder \| 4 \| 2 \| 123,000 \| 1 \| 0 \| 1 \|$/m);
  assert.match(md, /^\| refuter \| 3 \| 2 \| 82,000 \| 0 \| 1 \| 0 \|$/m);
  assert.match(md, /^\| review panel \| 1 \| 1 \| 1,200,000 \| 0 \| 0 \| 0 \|$/m);
  assert.match(md, /^\| researcher \| 1 \| 0 \| n\/a \| 0 \| 1 \| 0 \|$/m);
  assert.match(md, /## Builder reports\n\n\| Result \| Rows \|\n\|---\|---\|\n\| DONE \| 3 \|\n\| no report \| 1 \|/);
  assert.match(md, /^\| REWORK \| 2 \| 67% \|$/m);
  assert.match(md, /^\| ACCEPT \| 1 \| 33% \|$/m);
  assert.match(md, /^\| refuter \| Codex \| 1 \| 1 \| 0 \| 0 \| 0 \| 0 \| n\/a \|$/m, 'no recorded tokens is n/a, not 0');
  assert.match(md, /^\| refuter \| unspecified \| 1 \| 0 \| 1 \| 0 \| 0 \| 0 \| 2,000 \|$/m);
  assert.match(md, /^\| builder \| Claude Opus \| 2 \| 1 \| 0 \| 0 \| 1 \| 0 \| 120,000 \|$/m);

  // Loop signal: parsed, unparsed and missing apart; nothing unparsed counted as 0.
  assert.match(md, /^\| Refuter must-fixes confirmed \| 1 of 3 \| 1 \| 1 \| 2 \|$/m);
  assert.match(md, /^\| Refuter must-fixes rejected \| 1 of 3 \| 1 \| 1 \| 1 \|$/m);
  assert.match(md, /^\| REWORK rounds \| 2 of 3 \| 0 \| 1 \| 3 \|$/m);
  assert.match(md, /^\| First-pass ACCEPT \| 1 of 3 \| 0 \| 2 \| 1 of 2 tasks \|$/m);
  assert.match(md, /^\| SPEC VS INTENT entries \| 2 of 3 \| 0 \| 1 \| 1 \|$/m);
  assert.match(md, /^\| Escaped defects \| 1 of 3 \| 0 \(and 1 not yet known\) \| 1 \| 2 \|$/m);
  assert.match(md, /Escaped defects line by class: count 1, not yet known 1; missing 1\./);
  assert.match(md, /Escape sub-bullets: 2 in the `found by <who>; lane <lane>: \.\.\.` form, 1 unparsed\. By who caught it: second reviewer 1, user in game 1\. By lane: code-reviewer 1, none 1\./);

  // Board
  assert.match(md, /^\| Cards \| 4 \|$/m);
  assert.match(md, /^\| Cards with a verdict \| 3 \|$/m);
  assert.match(md, /^\| First-pass ACCEPT \(first verdict is ACCEPT\) \| 1 of 3 \(33%\) \|$/m);
  assert.match(md, /^\| REWORK verdict lines \| 2 \|$/m);
  assert.match(md, /^\| Cards reaching ACCEPT \| 3 \|$/m);
  assert.match(md, /^\| Tokens on cards \| 1,500 \(2 of 4 cards carry none\) \|$/m);

  // Review panel
  assert.match(md, /^\| Run logs \| 3 \|$/m);
  assert.match(md, /^\| Leads: raised \/ confirmed \/ plausible \/ refuted \| 4 \/ 2 \/ 1 \/ 1 \(1 logs; 1 unparsed, 1 missing\) \|$/m);
  assert.match(md, /^\| Verification: checked \/ confirmed \/ plausible \/ refuted \| 3 \/ 2 \/ 1 \/ 0 \(1 logs; 0 unparsed, 2 missing\) \|$/m);
  assert.match(md, /^\| Verdicts: issue \/ warning \/ suggestion \/ nit \/ question \| 1 \/ 2 \/ 3 \/ 0 \/ 1 \(1 logs; 1 unparsed, 1 missing\) \|$/m);
  assert.match(md, /^\| Cold-read grades \| B 1, not run 1, unparsed 1; missing 0 \|$/m);
  assert.match(md, /Escaped defects \(`## Escaped defects` rows\): 4\. By who caught it: later refuter 1, other 1, second reviewer 1, user in game 1\. By lane: code-reviewer 3, pr-test-analyzer 1, silent-failure-hunter 1\./);
  assert.match(md, /precision is n\/a, no developer false-positive verdicts; the verifier refuted 1 of 4 settled leads \(25%\)\./);
  assert.match(md, /run `node tools\/orc\.mjs calibration --logs <the same folder>`/);
  assert.match(md, /^\| review-code-explorer \| 1 \| 10\.0 \| 1,500 \| 10 \| \$4\.00 \|$/m, 'counted once, from the fuller window');
  assert.match(md, /^\| review-verifier \| 1 \| 10\.0 \| 200 \| 10 \| n\/a \|$/m, 'no priced model: n/a, not $0.00');
  assert.match(md, /Models with no price: model-unpriced; tokens on them are left out of the cost\./);
  assert.match(md, /1 report\(s\) are partial: routed agents ran outside Claude Code transcripts/);

  // By project and appendix
  assert.match(md, /^\| Acme \| 1 \| 7 \| 3 \| 2 \| 1 \| 1,400,000 \|$/m);
  assert.match(md, /^\| Widget \| 2 \| 2 \| 1 \| 1 \| 1 \| 5,000 \|$/m);
  assert.match(md, /### Logs with no per-dispatch table\n\n- 2026-12-02-widget-legacy\.md\n/);
  assert.match(md, /### Logs whose loop signal did not parse\n\n- 2026-12-02-widget-legacy\.md: Refuter must-fixes\n- 2026-12-03-widget-fix\.md: no Loop signal section$/);
});

test('stats: include and exclude match cost logs, board sessions and review logs', async () => {
  const fx = fixtures();
  const r = await run(['stats', ...fx.args, '--include', 'widget', '--exclude', 'fix']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^\| Cost logs \| 1 \| 1 \(1 not a cost log\) \|$/m, 'a file of another kind is counted whatever its name');
  assert.match(r.out, /^\| Board export \| 2 of 4 sessions \| 0 \|$/m, 'widget-legacy and widget-undated');
  assert.match(r.out, /^\| Review run logs \| 1 \| 1 \(1 not a run log\) \|$/m);
  assert.match(r.out, /Left out by the filters: 3 cost log\(s\), 2 board session\(s\), 3 review log\(s\)/);
  assert.match(r.out, /^\| Cards \| 2 \|$/m);
  assert.match(r.out, /^\| Widget \| 1 \| 0 \| 0 \| 0 \| 0 \| n\/a \|$/m);
});

test('stats: a file that cannot be read is counted as unreadable', async () => {
  const fx = fixtures();
  fs.mkdirSync(path.join(fx.logs, '2026-12-09-folder.md'));
  fs.mkdirSync(path.join(fx.reviews, '2026-12-09-folder.md'));
  const r = await run(['stats', ...fx.args]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^\| Cost logs \| 4 \| 2 \(1 not a cost log, 1 unreadable\) \|$/m);
  assert.match(r.out, /^\| Review run logs \| 4 \| 2 \(1 not a run log, 1 unreadable\) \|$/m);
});

test('stats: a missing folder or board is skipped with a line; no source at all exits 1', async () => {
  const fx = fixtures();
  const empty = tempDir('none');
  const r = await run(['stats', '--logs', fx.logs, '--reviews', path.join(empty, 'r'), '--metrics', path.join(empty, 'm')]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^\| Board export \| skipped: no --board-export, and no board in config\.json \| n\/a \|$/m);
  assert.match(r.out, /## Board tasks\n\nSkipped: no --board-export, and no board in config\.json\./);
  assert.match(r.out, /^\| Review run logs \| skipped: no folder \(--reviews\) \| n\/a \|$/m);
  assert.match(r.out, /^\| Metrics reports \| skipped: no folder \(--metrics\) \| n\/a \|$/m);
  assert.match(r.out, /Run logs skipped: no folder \(--reviews\)\.\n\nAgents skipped: no folder \(--metrics\)\./);
  assert.doesNotMatch(r.out, /Left out by the filters/, 'no filter line without filters');

  const none = await run(['stats', '--logs', path.join(empty, 'l'), '--reviews', path.join(empty, 'r'), '--metrics', path.join(empty, 'm')]);
  assert.equal(none.code, 1);
  assert.match(none.err, /^stats: no source could be read/);
  const onlyBoard = await run(['stats', '--logs', path.join(empty, 'l'), '--board-export', fx.board, '--reviews', path.join(empty, 'r'), '--metrics', path.join(empty, 'm')]);
  assert.equal(onlyBoard.code, 0, 'the board alone is a source');
  assert.match(onlyBoard.out, /^\| Cost logs \| skipped: no folder \(--logs\) \| n\/a \|$/m);
});

test('stats: usage errors exit 1 with a stats: message', async () => {
  const fx = fixtures();
  for (const [argv, re] of [
    [['--include', '('], /^stats: --include is not a valid regular expression/],
    [['--since', '2026-13-01'], /^stats: invalid --since "2026-13-01"/],
    [['--until', 'tomorrow'], /^stats: invalid --until "tomorrow"/],
    [['--since', '2026-12-05', '--until', '2026-12-01'], /^stats: --since is after --until/],
    [['--board', 'http://localhost:1'], /^stats: pass --board-export or --board, not both/],
    [['--board-repo', fx.root], /^stats: --board-repo does not apply/],
    [['extra'], /^usage: stats /],
  ]) {
    const r = await run(['stats', ...fx.args, ...argv]);
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.err, re, argv.join(' '));
  }
  const other = await run(['calibration', '--include', 'x']);
  assert.equal(other.code, 1);
  assert.match(other.err, /--include apply to stats only/);
  const until = await run(['calibration', '--until', '2026-12-01']);
  assert.match(until.err, /--until applies to queue and poll only \(and to stats, as a date\)/);
});

test('stats --out refuses to overwrite without --force', async () => {
  const fx = fixtures();
  const out = path.join(fx.root, 'stats.md');
  const first = await run(['stats', ...fx.args, '--out', out]);
  assert.equal(first.code, 0, first.err);
  assert.match(fs.readFileSync(out, 'utf8'), /^# Run statistics\n/);
  fs.writeFileSync(out, 'mine');
  const again = await run(['stats', ...fx.args, '--out', out]);
  assert.equal(again.code, 1);
  assert.match(again.err, /refusing to overwrite/);
  assert.equal(fs.readFileSync(out, 'utf8'), 'mine');
  assert.equal((await run(['stats', ...fx.args, '--out', out, '--force'])).code, 0);
  assert.match(fs.readFileSync(out, 'utf8'), /^# Run statistics\n/);
});

test('stats reads the board from config.json through board.repo, and skips one it cannot export', async () => {
  const fx = fixtures();
  const data = tempDir('cfg');
  const boardRepo = write(path.join(data, 'board', 'local'), { 'board.js': `process.stdout.write(${JSON.stringify(JSON.stringify(BOARD))});\n` });
  const config = (board) => fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ version: 1, board }));
  const before = process.env.ORC_DATA_DIR;
  process.env.ORC_DATA_DIR = data;
  try {
    const base = ['stats', '--logs', fx.logs, '--reviews', fx.reviews, '--metrics', fx.metrics];
    config({ url: 'http://localhost:8399', repo: path.dirname(boardRepo) });
    const r = await run(base);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^\| Board export \| 4 of 4 sessions \| 0 \|$/m);
    assert.match((await run([...base, '--board', 'http://localhost:8398'])).out, /^\| Board export \| 4 of 4 sessions \| 0 \|$/m, '--board with the config board.repo');
    assert.match((await run([...base, '--board', 'https://claude.ai/artifact/abc'])).out, /skipped: an artifact board cannot be exported here/);
    config({ url: 'https://claude.ai/artifact/abc' });
    assert.match((await run(base)).out, /skipped: an artifact board cannot be exported here/);
    assert.match((await run([...base, '--board', 'http://localhost:8399'])).out, /skipped: no board\.repo in config\.json/);
    config({ url: 'http://localhost:8399', repo: data });
    assert.match((await run(base)).out, /skipped: the board export did not run/, 'no board CLI there');
    fs.writeFileSync(path.join(data, 'config.json'), '{ broken');
    assert.match((await run(base)).out, /skipped: no --board-export, and config\.json could not be read/);
    assert.match((await run([...base, '--board', 'http://localhost:8399'])).out, /skipped: no --board-export, and config\.json could not be read/);
  } finally {
    process.env.ORC_DATA_DIR = before;
  }
});

test('stats: --logs defaults to <ORC_DATA_DIR>/log', async () => {
  const fx = fixtures();
  const before = process.env.ORC_DATA_DIR;
  process.env.ORC_DATA_DIR = fx.root;
  try {
    const r = await run(['stats', '--reviews', fx.reviews, '--metrics', fx.metrics]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^\| Cost logs \| 4 \| 1 \(1 not a cost log\) \|$/m);
  } finally {
    process.env.ORC_DATA_DIR = before;
  }
});

test('statsReport prints precision from developer verdicts once one is false-positive', () => {
  const fx = fixtures();
  const reviews = write(tempDir('fp'), { '2026-12-02-x.md': RUN_LOG.replace('| _pending_ |', '| false-positive — not reachable |') });
  const md = statsReport({ logs: fx.logs, board: { skip: 'none' }, metrics: fx.metrics, reviews });
  assert.match(md, /Precision from developer verdicts: n\/a under 5 verdicts \(1 confirmed, 1 false-positive\)\./);
  assert.doesNotMatch(md, /precision is n\/a/);
});

test('statsReport: the median runtime of an even number of agents is the mean of the middle two', () => {
  const fx = fixtures();
  const metrics = write(tempDir('even'), {
    'a.json': report('run-a', [agent('x1', 'builder', 10, { runtimeSeconds: 600 }), agent('x2', 'builder', 10, { runtimeSeconds: 1200 })]),
  });
  const md = statsReport({ logs: fx.logs, board: { skip: 'none' }, metrics, reviews: fx.reviews });
  assert.match(md, /^\| builder \| 2 \| 15\.0 \| 20 \| 20 \| \$8\.00 \|$/m);
});

test('help lists stats and its options', async () => {
  const r = await run(['help', 'stats']);
  assert.equal(r.code, 0);
  assert.match(r.out, /^usage: node tools\/orc\.mjs stats \[--logs <dir>\]/);
  for (const o of ['--logs <dir>', '--board-export <file>', '--board <url>', '--metrics <dir>', '--reviews <dir>', '--since <yyyy-mm-dd>', '--until <yyyy-mm-dd>', '--include <regex>', '--exclude <regex>', '--out <file>', '--force']) assert.ok(r.out.includes(`  ${o}`), o);
  assert.doesNotMatch(r.out, /--repo </);
  assert.match((await run(['help'])).out, /^ {2}stats +Run statistics/m);
});
