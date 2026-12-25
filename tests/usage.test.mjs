// What a task used: the transcript and ledger readers, costlog's usage columns, costlog check, dispatch's record and
// --tier, the card a brief names and the Small review tier.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolateHome, STUB_USAGE_BRANCH } from './helpers.mjs';
import { main } from '../tools/orc.mjs';
import { briefCard } from '../tools/lib/brief.mjs';
import { cardTokens, checkCostLog, costlog, sessionWindow } from '../tools/lib/costlog.mjs';
import { score } from '../tools/lib/prsize.mjs';
import { smallReason, isLightPath, isRiskPath } from '../tools/lib/reviewtier.mjs';
import { engineOf } from '../tools/lib/stats.mjs';
import { appendLedger, codexTokens, headlessTokens, ledgerFile, readLedger, taskUsage } from '../tools/lib/usage.mjs';

isolateHome();
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `orc-${name}-`));
process.env.ORC_DATA_DIR = tempDir('usage-data');
delete process.env.CLAUDE_CODE_SESSION_ID;

async function run(argv) {
  const out = [];
  const err = [];
  const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => '' });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const T0 = Date.parse('2026-11-15T14:00:00Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const turn = (id, min, model, input, cacheRead, output, tools = []) => JSON.stringify({
  type: 'assistant', timestamp: at(min),
  message: { id, model, usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0, output_tokens: output }, content: tools.map((name, i) => ({ type: 'tool_use', id: `${id}-${i}`, name, input: {} })) },
});

// A session: the orchestrator before, during and after the task, one builder and one refuter in it.
function transcript() {
  const dir = tempDir('projects');
  const main = path.join(dir, 'sess-1.jsonl');
  fs.writeFileSync(main, [
    turn('m0', -60, 'claude-opus-5-6', 900000, 0, 1000),
    turn('m1', 1, 'claude-opus-5-6', 40000, 0, 1000),
    turn('m2', 50, 'claude-opus-5-6', 0, 100000, 2000),
    turn('m3', 500, 'claude-opus-5-6', 900000, 0, 1000),
  ].join('\n'));
  const subs = path.join(dir, 'sess-1', 'subagents');
  fs.mkdirSync(subs, { recursive: true });
  const agent = (id, type, lines) => {
    fs.writeFileSync(path.join(subs, `agent-${id}.jsonl`), lines.join('\n'));
    fs.writeFileSync(path.join(subs, `agent-${id}.meta.json`), JSON.stringify({ agentType: type, description: `${type} work` }));
  };
  agent('a', 'builder', [turn('b1', 6, 'claude-opus-5-6', 20000, 0, 500, ['Read', 'Edit']), turn('b2', 26, 'claude-opus-5-6', 1000, 49000, 700, ['Bash'])]);
  agent('b', 'refuter', [turn('r1', 30, 'claude-sonnet-5-6', 30000, 0, 300, ['Read'])]);
  return main;
}

const BOARD = {
  sessions: { s1: { title: 'Task', branch: 'b', status: 'Done', started: at(0), completed: at(120), events: [
    { at: at(5), text: 'builder dispatched on #1', card: 'c1' },
    { at: at(27), text: 'builder DONE: 4 tests', card: 'c1' },
    { at: at(29), text: 'refuter dispatched on #1', card: 'c1' },
    { at: at(31), text: 'refuter ACCEPT', card: 'c1' },
    { at: at(80), text: 'scout dispatched on #1', card: 'c1' },
    { at: at(81), text: 'scout done', card: 'c1' },
  ] } },
  cards: { c1: { session: 's1', order: 1, title: 'Card one', tokens: { builder: 100, refuter: 50 }, progress: [] } },
};

test('taskUsage counts only the task window, with the finishing context as an agent\'s tokens', () => {
  const u = taskUsage(transcript(), sessionWindow(BOARD, 's1'));
  assert.deepEqual(u.rows.map((r) => [r.agent, r.model, r.tokens, r.tools, r.minutes, r.purpose]), [
    ['builder', 'claude-opus-5-6', 50700, 3, 20, 'builder work'],
    ['refuter', 'claude-sonnet-5-6', 30300, 1, 0, 'refuter work'],
  ]);
  assert.deepEqual([u.orchestrator.turns, u.orchestrator.start, u.orchestrator.end, u.orchestrator.peak], [2, 40000, 102000, 100000]);
  // 40k in, 100k cache read, 3k out at Opus prices.
  assert.equal(u.orchestrator.cost.toFixed(4), '0.2400');
});

test('costlog fills tokens, model, tools, time and the orchestrator from the transcript, and joins the board card and result', async () => {
  const dir = tempDir('board');
  const file = path.join(dir, 'export.json');
  fs.writeFileSync(file, JSON.stringify(BOARD));
  const r = await run(['costlog', '--session', 's1', '--board-export', file, '--transcript', transcript()]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^\| 1 \| builder \| claude-opus-5-6 \| builder work \| c1 \| \S+ \| 50700 \| 3 \| 20 \| builder DONE: 4 tests \| TODO \|$/m);
  assert.match(r.out, /^\| 2 \| refuter \| claude-sonnet-5-6 \| refuter work \| c1 \| \S+ \| 30300 \| 1 \| 0 \| refuter ACCEPT \| TODO \|$/m);
  assert.match(r.out, /^\| 3 \| scout \| TODO \| Card one \| c1 \| \S+ \| TODO \(no transcript or ledger entry\) \|/m, 'a board dispatch with no usage stays visible');
  assert.match(r.out, /^- Tokens: 81000 \(sum of the rows above; 1 without a count\)$/m);
  assert.match(r.out, /^- Orchestrator context: 40k → 102k - peak 100k, 2 turns, claude-opus-5-6, from the board session's start \(planning before it is not counted\)$/m);
  assert.match(r.out, /^- Orchestrator share: 57% of cost - \$0\.24 of \$0\.42 at API list prices; 1 dispatch\(es\) have no price and are left out, so the true share is lower$/m, 'the scout with no usage is named');
  assert.match(r.out, /^\| c1 \| Card one \|  \| 3 \| 150 \|/m, 'an object of token counts is summed');
  assert.doesNotMatch(r.out, /object Object/);
  // A transcript that is not there is an error when it was named, and a WARN when it was only the default.
  assert.equal((await run(['costlog', '--session', 's1', '--board-export', file, '--transcript', path.join(dir, 'no.jsonl')])).code, 1);
  process.env.CLAUDE_CODE_SESSION_ID = 'not-on-disk';
  try {
    const fallback = await run(['costlog', '--session', 's1', '--board-export', file]);
    assert.equal(fallback.code, 0);
    assert.match(fallback.err, /^WARN costlog: only the dispatch ledger was read/);
    assert.match(fallback.out, /Orchestrator context: TODO/);
  } finally {
    delete process.env.CLAUDE_CODE_SESSION_ID;
  }
});

test('a message that called the advisor counts its context once, and the advisor\'s own request in the cost', () => {
  const file = path.join(tempDir('advisor'), 'a.jsonl');
  const req = (type, input, read, output, model = null) => ({ type, model, input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: 0, output_tokens: output });
  const say = (iterations) => fs.writeFileSync(file, JSON.stringify({ type: 'assistant', timestamp: at(1), message: { id: 'm', model: 'claude-sonnet-5-6', content: [], usage: { input_tokens: 0, cache_read_input_tokens: 201000, cache_creation_input_tokens: 0, output_tokens: 320, iterations } } }));
  const measure = () => taskUsage(file, { since: T0, until: T0 + 3600000 }).orchestrator;
  const own = [req('message', 0, 100000, 20), req('message', 0, 101000, 300)];
  say(own);
  const plain = measure();
  assert.deepEqual([plain.start, plain.end, plain.peak], [100000, 101300, 101000]);
  say([req('message', 0, 20000, 1), req('message', 0, 10000, 1)]);
  assert.equal(measure().peak, 20000, 'the largest request, not the last');
  say([own[0], req('advisor_message', 90000, 0, 4000, 'claude-opus-5-6'), own[1]]);
  const advised = measure();
  assert.deepEqual([advised.end, advised.model], [101300, 'claude-sonnet-5-6'], 'the agent keeps its own model');
  // 90k in and 4k out at Opus prices, as 40k in, 100k cached and 3k out cost $0.24 above.
  assert.ok(advised.cost > plain.cost + 0.2, `${plain.cost} -> ${advised.cost}`);
});

test('a transcript with no turn in the window says so instead of reporting zero', () => {
  const usage = taskUsage(transcript(), { since: T0 + 1e9, until: T0 + 2e9 });
  assert.match(costlog(BOARD, 's1', usage), /Orchestrator context: TODO k → TODO k \(the transcript has no orchestrator turn/);
});

test('the ledger: entries of this session or of the task\'s cards, inside the window; bad lines are counted', () => {
  const env = { ORC_DATA_DIR: tempDir('ledger') };
  const e = (over) => ({ startedUtc: at(10), endedUtc: at(14), sessionId: 'sess-1', card: null, role: 'builder', tool: 'codex', model: 'm', tokens: 5, exit: 0, brief: 'b.md', ...over });
  appendLedger(e({}), env);
  appendLedger(e({ sessionId: 'other' }), env);
  appendLedger(e({ sessionId: 'other', card: 'c1', tokens: null }), env);
  appendLedger(e({ card: 'another-task' }), env);
  appendLedger(e({ startedUtc: at(999) }), env);
  appendLedger(e({ sessionId: 'other', card: 'c1', startedUtc: at(130), tokens: 7 }), env);
  fs.appendFileSync(ledgerFile(env), 'not json\n');
  appendLedger(e({ sessionId: 'other', card: 'c1', startedUtc: at(120 + 1441) }), env);
  appendLedger(e({ sessionId: 'other', card: 'c1', startedUtc: at(-1441) }), env);
  const got = readLedger({ since: T0, until: T0 + 120 * 60000, sessionId: 'sess-1', cards: ['c1'], env });
  assert.deepEqual(got.entries.map((x) => [x.sessionId, x.card, x.tokens]), [['sess-1', null, 5], ['other', 'c1', null], ['other', 'c1', 7]], 'a run that names the card counts within a day of the task');
  assert.equal(got.bad, 1);
  const u = taskUsage(transcript(), { since: T0, until: T0 + 120 * 60000, cards: ['c1'], env });
  const md = costlog(BOARD, 's1', u);
  assert.match(md, /\| m \(codex, routed\) \| b\.md \| c1 \| \S+ \| n\/a \(the tool left no count for this run\) \|/);
  assert.match(md, /4 dispatch\(es\) have no price and are left out/, 'three routed runs and the scout');
});

test('headless tokens: Antigravity\'s result, Codex\'s and Claude Code\'s session files, matched by the brief', () => {
  const home = tempDir('home');
  const since = Date.now();
  const briefText = '1. Goal: "quote" and\nline two of this brief';
  const base = { briefText, since, env: {}, home };
  assert.equal(headlessTokens({ ...base, toolId: 'antigravity', result: { tokens: 900 } }), 900);
  assert.equal(headlessTokens({ ...base, toolId: 'antigravity', result: null }), null);
  const count = (i, c, o) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: i, cached_input_tokens: c, output_tokens: o } } } });
  const day = path.join(home, '.codex', 'sessions', '2026', '12', '23');
  fs.mkdirSync(day, { recursive: true });
  const rollout = (name, brief, ts, ...counts) => fs.writeFileSync(path.join(day, name), [JSON.stringify({ timestamp: new Date(ts).toISOString(), type: 'session_meta' }), JSON.stringify({ text: `role body\n\n---\n\n${brief}` }), ...counts].join('\n'));
  rollout('rollout-other.jsonl', 'another brief', since, count(9, 0, 9));
  rollout('rollout-old.jsonl', briefText, since - 3600000, count(8, 0, 8));
  rollout('rollout-mine.jsonl', briefText, since, count(100, 40, 5), count(470025, 399640, 3277));
  assert.equal(headlessTokens({ ...base, toolId: 'codex' }), 73662, 'the last count, without cached input');
  rollout('rollout-twin.jsonl', briefText, since, count(1, 0, 1));
  assert.equal(headlessTokens({ ...base, toolId: 'codex' }), null, 'two candidates: no guess');
  assert.equal(codexTokens('{"token_count" cut off'), null);
  assert.equal(codexTokens(`${count(100, 40, 5)}\n{"token_count" cut off`), 65, 'a cut-off last count keeps the one before');
  const proj = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(proj, { recursive: true });
  const now = new Date(since).toISOString();
  fs.writeFileSync(path.join(proj, 'x.jsonl'), [
    JSON.stringify({ type: 'user', timestamp: now, message: { content: briefText } }),
    JSON.stringify({ type: 'assistant', timestamp: now, message: { id: 'q', model: 'claude-opus-5-6', usage: { input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 3 }, content: [] } }),
  ].join('\n'));
  assert.equal(headlessTokens({ ...base, toolId: 'claude-code' }), 33);
  // CLAUDE_CONFIG_DIR and CODEX_HOME move the folders.
  assert.equal(headlessTokens({ ...base, toolId: 'claude-code', home: tempDir('empty'), env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude') } }), 33);
  fs.rmSync(path.join(day, 'rollout-twin.jsonl'));
  assert.equal(headlessTokens({ ...base, toolId: 'codex', home: tempDir('empty'), env: { CODEX_HOME: path.join(home, '.codex') } }), 73662);
  // Stopped before its first answer: no count, never zero.
  fs.writeFileSync(path.join(proj, 'x.jsonl'), [
    JSON.stringify({ type: 'user', timestamp: now, message: { content: briefText } }),
    JSON.stringify({ type: 'assistant', timestamp: now, message: { id: 'q', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: 'text', text: 'usage limit' }] } }),
  ].join('\n'));
  assert.equal(headlessTokens({ ...base, toolId: 'claude-code' }), null);
});

test('briefCard reads the card from the brief\'s own BOARD line only', () => {
  assert.equal(briefCard('11. Board:\n   BOARD: http://localhost:1 card cards/c-1 stage Build\n'), 'c-1');
  assert.equal(briefCard('> BOARD: x card cards/quoted stage Build\nBOARD: none'), null);
  for (const l of ['11. **Board** (builders): `BOARD: http://localhost:1 card cards/c-1 stage Build`', '   - BOARD: http://localhost:1 card cards/c-1 stage Build', '`BOARD: http://localhost:1 card cards/c-1 stage Build`']) assert.equal(briefCard(l), 'c-1', l);
  assert.equal(briefCard('7. Known: the last round used BOARD: http://localhost:1 card cards/other stage Build'), null, 'prose');
  assert.equal(briefCard('BOARD: <board address> card cards/<card id> stage <label>'), null);
});

const FULL_BRIEF = (scope, board = 'BOARD: http://localhost:1 card cards/c9 stage Build') => ['1. Goal: g', `2. Scope: ${scope}`, '   Worktree: here on b @ abcdef1, fresh', '3. May change / must not change: only that', '4. Must verify: `node --test`', '5. Do not: guess', '6. Output format and cap: 40 lines', '7. Known: nothing', '8. Scratch path: s/x.md', '9. Intent: n/a', '10. Data precondition: none needed', `11. Board: below`, `   ${board}`, ''].join('\n');
function briefFile(text) {
  const f = path.join(tempDir('brief'), 'my-brief.md');
  fs.writeFileSync(f, text);
  return f;
}

test('dispatch: --tier picks that tier\'s model; the run is recorded, and a dry run is not', async () => {
  const dir = tempDir('stub');
  const stub = path.join(dir, 'stub.mjs');
  fs.writeFileSync(stub, STUB_USAGE_BRANCH + 'process.stdout.write(JSON.stringify({ status: "SUCCESS", response: "ok", usage: { total_tokens: 4321 } }) + "\\n");');
  const models = JSON.parse(fs.readFileSync(path.join(REPO, 'models.json'), 'utf8')).antigravity.headless;
  const data = tempDir('dispatch-data');
  const brief = briefFile(FULL_BRIEF('src/a.js'));
  const go = (...extra) => spawnSync(process.execPath, [path.join(REPO, 'tools', 'orc.mjs'), 'dispatch', '--tool', 'antigravity', '--role', 'builder', '--brief', brief, ...extra], {
    encoding: 'utf8', env: { ...process.env, ORC_DATA_DIR: data, ORC_TOOL_BIN_ANTIGRAVITY: stub, CLAUDE_CODE_SESSION_ID: 'sess-9' },
  });
  const ledger = path.join(data, 'usage', 'dispatches.jsonl');
  const dry = go('--tier', 'mid', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(dry.stdout.includes(models.mid) && !dry.stdout.includes(models.high), dry.stdout);
  assert.equal(fs.existsSync(ledger), false);
  assert.ok(go('--dry-run').stdout.includes(models.high));
  const real = go('--tier', 'mid');
  assert.equal(real.status, 0, real.stderr);
  const e = JSON.parse(fs.readFileSync(ledger, 'utf8').trim());
  assert.deepEqual(Object.keys(e), ['startedUtc', 'endedUtc', 'sessionId', 'card', 'role', 'tool', 'model', 'effort', 'tokens', 'exit', 'outcome', 'denied', 'brief'], 'no prompt text');
  assert.deepEqual([e.sessionId, e.card, e.role, e.tool, e.model, e.tokens, e.exit, e.brief], ['sess-9', 'c9', 'builder', 'antigravity', models.mid, 4321, 0, 'my-brief.md']);
  // A run that is killed at its timeout is recorded with its exit code; one that never started is not.
  const env = { ...process.env, ORC_DATA_DIR: data };
  const slow = path.join(dir, 'slow.mjs');
  fs.writeFileSync(slow, STUB_USAGE_BRANCH + 'setTimeout(() => {}, 60000);');
  const bad = path.join(dir, 'bad.exe');
  fs.writeFileSync(bad, 'not a program');
  const other = (bin, ...extra) => spawnSync(process.execPath, [path.join(REPO, 'tools', 'orc.mjs'), 'dispatch', '--tool', 'antigravity', '--role', 'builder', '--brief', brief, ...extra], { encoding: 'utf8', env: { ...env, ORC_TOOL_BIN_ANTIGRAVITY: bin } });
  assert.equal(other(slow, '--timeout', '1').status, 124);
  const entries = () => fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(entries().map((x) => [x.exit, x.tokens, x.outcome, x.denied]), [[0, 4321, 'ok', []], [124, null, 'timeout', []]]);
  assert.notEqual(other(bad).status, 0);
  assert.equal(entries().length, 2);
  // A ledger that cannot be written is one WARN and never changes the exit code.
  fs.rmSync(path.join(data, 'usage'), { recursive: true });
  fs.writeFileSync(path.join(data, 'usage'), 'a file in the way');
  const blocked = go();
  assert.equal(blocked.status, 0);
  assert.match(blocked.stderr, /WARN dispatch: the run was not recorded for the cost log/);
  assert.match(go('--tier', 'huge').stderr, /--tier must be low, mid or high/);
  assert.match(go('--tier', 'mid', '--model', 'x').stderr, /--tier or --model, not both/);
  assert.match((await run(['gate', '--tier', 'mid'])).err, /--tier applies to dispatch only/);
});

const LOG = (tokens, context, share = '20% of cost - $1.00 of $5.00 at API list prices') => ['# Cost log: x', '', '| # | Agent | Model | Tokens | Result |', '|---|---|---|---|---|', ...tokens.map((t, i) => `| ${i + 1} | builder | opus | ${t} | DONE |`), '', '## Totals', '', ...(context === null ? [] : [`- Orchestrator context: ${context}`]), ...(share === null ? [] : [`- Orchestrator share: ${share}`])].join('\n');

test('costlog check names every figure a log leaves out', async () => {
  assert.deepEqual(checkCostLog(LOG(['120000', '~95k', '(in 1)', 'n/a (usage limit)'], '40k → 210k - peak 400k')), []);
  assert.deepEqual(checkCostLog(LOG(['1'], 'unmeasured (Antigravity)', null)), []);
  assert.deepEqual(checkCostLog(LOG(['1'], '1k → 2k', 'n/a (no list price for its model)')), []);
  assert.match(checkCostLog(LOG(['1'], '1k → 2k', null)).join(), /no "- Orchestrator share:" line/);
  for (const bad of ['not read', 'n/a', '20%']) assert.match(checkCostLog(LOG(['1'], '1k → 2k', bad)).join(), /share is not recorded/, bad);
  for (const [bad, ...cells] of [['(in 9)', '5'], ['(in 2)', '5'], ['(in unknown)', '5'], ['(in 1)', 'n/a (usage limit)']]) assert.match(checkCostLog(LOG([...cells, bad], '1k → 2k')).join(), /names no earlier row with a token count/, bad);
  assert.match(checkCostLog(LOG(['(in 2)', '5'], '1k → 2k')).join(), /names no earlier row/, 'a later row');
  assert.match(checkCostLog(LOG(['4', '5', '(in 2.5)'], '1k → 2k')).join(), /names no earlier row/);
  assert.deepEqual(checkCostLog(LOG(['5', '120k (in row 1)'], '1k → 2k')), []);
  for (const form of ["9,000 (in row 1's total)", '(in row 1 total)', '(in 1 above)']) assert.deepEqual(checkCostLog(LOG(['5', form], '1k → 2k')), [], form);
  const noTokens = '\n| # | Agent | Note |\n|---|---|---|\n| 1 | builder | x |\n';
  assert.deepEqual(checkCostLog(LOG(['5'], '1k → 2k') + noTokens), [], 'a table with no Tokens column is not the dispatch table');
  assert.deepEqual(checkCostLog(LOG(['5', '6', '(in 1)', '(in 1b)'], '1k → 2k').replace('| 2 |', '| 1b |')), []);
  const gap = LOG(['5', '6', 'n/a'], '1k → 2k').replace('| 2 |', '|  |');
  assert.match(checkCostLog(gap).join(), /the row has no number.*builder has no token count/, 'an unnumbered row does not end the table');
  assert.match(checkCostLog(LOG(['5', '0'], '1k → 2k').replace('\n| 2 |', '\n\n| 2 |')).join(), /line 7: builder has no token count/, 'a table goes on after a blank line');
  assert.match(checkCostLog(LOG(['5', '0'], '1k → 2k').replace('| 2 |', '| - |')).join(), /the row has no number.*no token count/);
  assert.match(checkCostLog(LOG(['5'], '1k → 2k').replace(' | DONE |', ' |')).join(), /the row has 4 cells, its header 5/);
  for (const bad of ['n/a', 'not reported', 'see card', '0', '', '-', '[object Object]']) {
    const p = checkCostLog(LOG([bad], '40k → 210k'));
    assert.equal(p.length, 1, `${bad}: ${p.join('; ')}`);
    assert.match(p[0], /builder has no token count/);
  }
  for (const bad of ['not read (the status line is not visible)', 'unmeasured', 'not captured']) assert.match(checkCostLog(LOG(['5000'], bad)).join(), /context is not recorded/, bad);
  const seeCard = (n) => `# Cost log\n\n| # | Agent | Card | Tokens |\n|---|---|---|---|\n| 1 | builder | c1 | see card |\n\n- Orchestrator context: 1k → 2k\n- Orchestrator share: 9% of cost\n\n| Card | Title | Tokens |\n|---|---|---|\n| c1 | t | ${n} |\n`;
  assert.deepEqual(checkCostLog(seeCard(120)), []);
  assert.match(checkCostLog(seeCard('n/a')).join(), /builder has no token count/);
  assert.match(checkCostLog(LOG(['5000'], null)).join(), /no "- Orchestrator context:" line/);
  assert.match(checkCostLog('# Cost log\n- Orchestrator context: 1k → 2k').join(), /no per-dispatch table/);
  const file = path.join(tempDir('log'), 'l.md');
  fs.writeFileSync(file, `${LOG(['5000'], '1k → 2k')}\n- Escaped defects: TODO\n`);
  const r = await run(['costlog', 'check', file]);
  assert.equal(r.code, 1);
  assert.match(r.err, /^line 11: a TODO is left/);
  fs.writeFileSync(file, LOG(['5000'], '1k → 2k'));
  assert.equal((await run(['costlog', 'check', file])).code, 0);
});

test('cardTokens: a number, a sum of an object, else null', () => {
  assert.equal(cardTokens({ tokens: 5 }), 5);
  assert.equal(cardTokens({ tokens: { a: 1, b: 2 } }), 3);
  for (const tokens of [undefined, null, 'many', {}, { a: 'x' }]) assert.equal(cardTokens({ tokens }), null);
});

test('Small review tier: little product code, no prompt or sensitive path', () => {
  const small = (paths, n = 50, sensitive) => smallReason(paths, paths.map((p) => `${n}\t0\t${p}`).join('\n'), sensitive).small;
  assert.equal(small(['src/app.js', 'tests/app.test.js']), true);
  assert.equal(small(['src/app.js'], 400), true);
  assert.equal(small(['src/app.js'], 401), false);
  assert.equal(small(['src/app.js', 'tests/payment.test.js']), true, 'a test path is not a risk');
  for (const p of ['orchestration/sub/steps.MD', 'orchestration/sprint/sprint-log.mjs', 'core/roles/builder.md', 'AGENTS.md', 'db/001.sql', 'src/PaymentService.cs', 'src/passwordReset.js', 'src/auth/index.js', 'src/JWTToken.cs', 'package.json', 'src/appSettings.js', '.github/workflows/x.yml', 'src/user_roles.py', 'package-lock.json', 'vendor/x.js', 'src/a.min.js', 'tools/guard.mjs', 'src/authz.js', 'src/sso/x.js', 'infra/main.tf', 'src/appsettings.json', 'src/app/packages.lock.json', 'npm-shrinkwrap.json', 'go.sum', 'gradle.lockfile', 'third_party/x.js', 'src/oauth2.js', 'src/OAuth2Client.cs', 'src/authenticate.js', 'src/AuthorizeFilter.cs', 'src/encrypt.js', 'src/api-keys.js', 'src/apikeys.js', 'src/ApiKeyController.cs', 'src/APIKey.ts', 'Package.resolved', 'src/App.fsproj', 'src/client/tsconfig.json', 'src/encryption.js']) assert.equal(small([p]), false, p);
  for (const p of ['src/Author.cs', 'src/tokenizer.js', 'src/controller.js', 'src/authoring.js', 'src/cryptic.js']) assert.equal(isRiskPath(p), false, p);
  assert.equal(smallReason(['bin/Core.dll'], '-\t-\tbin/Core.dll').small, false, 'a binary has no line count');
  assert.equal(smallReason(['src/a.js', 'docs/x.png'], '1\t0\tsrc/a.js\n-\t-\tdocs/x.png').small, true);
  assert.equal(small(['src/ledger.js'], 5, 'ledger'), false, 'the repo\'s own sensitive paths');
  assert.equal(small(['src/ledger-test.js'], 5, '^src/ledger-test[.]js$'), false, 'product to this check, whatever pr-size calls it');
  for (const p of ['docs/package-lock.json', 'vendor/lib/tests/app.js', 'tests/go.sum']) assert.equal(isLightPath(p), false, p);
  assert.equal(score('600\t0\tsrc/README.md generator.js').product, 600, 'a name with spaces is read whole');
  assert.equal(smallReason(['src/file.md\nhelper.bin'], '-\t-\tsrc/file.md\nhelper.bin\0', null).small, false, 'NUL records keep a name with a line break');
});

test('review tiers: lock, vendored, manifest, container and key files are read by family, wherever they sit', () => {
  const dependency = ['yarn.lock', 'bun.lockb', 'gradle.lockfile', 'Package.resolved', 'cabal.project.freeze', 'pnpm-lock.yaml', 'conda-lock.yml', 'packages.lock.json', '.terraform.lock.hcl', 'pylock.dev-lock.toml', 'npm-shrinkwrap.json', 'go.sum', 'go.work.sum',
    'vendor/x.js', 'vendors/x.js', 'vendored/x.js', '_vendor/x.js', 'third_party/x.js', 'node_modules/x/index.js', 'bower_components/x.js', '.yarn/releases/yarn.cjs', 'Pods/x.m'];
  const manifest = ['App.csproj', 'App.fsproj', 'x.gemspec', 'App.nuspec', 'x.cabal', 'build.sbt', 'build.gradle', 'build.gradle.kts', 'a.pem', 'a.key', 'a.pfx', 'a.p12', 'a.crt', 'a.cer', 'a.jks', 'a.keystore', 'a.ppk', 'a.snk', 'api.dockerfile',
    'package.json', 'composer.json', 'bower.json', 'vcpkg.json', 'global.json', 'deno.json', 'deno.jsonc', 'Directory.Packages.props', 'Directory.Build.targets', 'packages.config', 'NuGet.Config', 'go.mod', 'go.work', 'Cargo.toml', 'pyproject.toml', 'Gemfile', 'Pipfile', 'Podfile', 'Package.swift', 'setup.py', 'setup.cfg', 'mix.exs', 'conanfile.txt', 'conanfile.py', 'pom.xml',
    'gradle.properties', 'gradle/wrapper/gradle-wrapper.properties', 'Dockerfile', 'Dockerfile.prod', 'Containerfile', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'requirements.txt', 'dev-requirements.txt', 'requirements-dev.txt', 'requirements.in', 'constraints.txt', 'requirements/base.txt', 'requirements/base.in'];
  for (const name of [...dependency, ...manifest]) {
    for (const folder of ['tests/', 'docs/']) assert.equal(isLightPath(folder + name), false, folder + name);
    assert.equal(isRiskPath(name), true, name);
  }
  for (const name of dependency) assert.equal(isLightPath(`tests/fixtures/${name}`), false, name);
  for (const name of manifest) assert.equal(isLightPath(`tests/fixtures/${name}`), true, `${name} as test data`);
  assert.equal(isLightPath('src/__tests__/__fixtures__/package.json'), true);
  assert.equal(isLightPath('fixtures/package.json'), false, 'fixtures/ alone is neither a test nor a doc');
  for (const p of ['a.yml', 'a.yaml', 'a.toml', 'a.ini', 'a.cfg', 'a.conf', 'a.config', 'prod.env', 'a.props', 'a.targets', 'a.tfvars', 'a.bicep', '.npmrc', 'web/.npmrc', 'web/Makefile', 'Form1.Designer.cs', 'App.sln', 'App.slnx', 'main.tf', 'x.bazel', 'x.cmake', 'CMakeLists.txt', 'Makefile', 'Jenkinsfile', 'build.rs', 'src/bcrypt.js', 'src/scrypt.js', 'src/encrypt.js', 'src/decrypt.js']) assert.equal(isRiskPath(p), true, p);
  for (const p of ['src/keyboard.js', 'src/block.js', 'src/lockScreen.js', 'src/clock.json', 'src/setup.js', 'src/monkey.js', 'src/dockerfileParser.ts', 'src/pods/list.ts', 'src/requirements.ts']) assert.equal(isRiskPath(p), false, p);
  for (const p of ['docs/locking.md', 'tests/lock.test.mjs', 'docs/vendors.md', 'tests/pods/list.test.ts', 'docs/requirements.md', 'docs/dockerfile-guide.md']) assert.equal(isLightPath(p), true, p);
});

test('--sensitive for the Small tier ignores case and leaves tests and docs out', () => {
  const small = (paths) => smallReason(paths, paths.map((p) => `5\t0\t${p}`).join('\n'), 'ledger').small;
  assert.equal(small(['src/Ledger.js']), false);
  assert.equal(small(['src/a.js', 'tests/ledger.test.js', 'docs/ledger.md']), true);
});

test('review-tier prints Small-eligible for a small change, and Full with the reason for a sensitive one', async () => {
  const dir = tempDir('small');
  const git = (...a) => assert.equal(spawnSync('git', a, { cwd: dir }).status, 0, a.join(' '));
  git('init', '-q', '-b', 'base');
  git('config', 'user.email', 't@example.invalid');
  git('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'app.js'), 'a\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'work');
  fs.writeFileSync(path.join(dir, 'app.js'), 'b\n');
  git('commit', '-qam', 'change');
  const tier = (...extra) => run(['review-tier', '--base', 'base', '--repo-dir', dir, ...extra]);
  const small = await tier();
  assert.match(small.out, /^Small-eligible: size score 2 \(at most 400\)/);
  assert.match(small.err, /^next: if those hold, run the Small review: .*`code errors comments`/m);
  assert.match((await tier('--sensitive', '^app')).out, /^Full: not tests or docs: app\.js \(sensitive path app\.js\)$/m);
  assert.equal((await tier('--sensitive', '(')).code, 1);
  // What git prints must not hide a path: quoted letters, a binary or a big file renamed out of tests/, a subfolder run.
  const change = async (from, make, sub = '') => {
    git('checkout', '-q', '-B', 'try', from);
    make();
    git('add', '-A');
    git('commit', '-qm', 'try');
    return (await run(['review-tier', '--base', 'base', '--repo-dir', path.join(dir, sub)])).out;
  };
  const put = (f, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  };
  const big = Array.from({ length: 600 }, (_, i) => `line ${i}\n`).join('');
  assert.match(await change('base', () => put('db/añadir.sql', 'x\n')), /^Full: .*sensitive path db\/añadir\.sql/);
  assert.match(await change('base', () => put('review/résumé.md', 'x\n')), /^Full: .*prompt file/);
  git('checkout', '-q', 'base');
  put('tests/core.dll', Buffer.from([0, 1, 2, 0, 3]));
  put('tests/helper.js', big);
  put('sub/x.js', 'a\n');
  git('add', '-A');
  git('commit', '-qm', 'more base');
  assert.match(await change('base', () => { put('lib/x.txt', ''); git('mv', 'tests/core.dll', 'lib/native.dll'); }), /^Full: .*binary file lib\/native\.dll/);
  assert.match(await change('base', () => git('mv', 'tests/helper.js', 'helper.js')), /^Full: .*size score \d+ is over/);
  assert.match(await change('base', () => put('big.js', big), 'sub'), /^Full: .*size score 600 is over/);
});

// A Claude session holding `agents` ({id, type, card, from, to, tokens}), minutes from T0.
function sessionWith(agents) {
  const dir = tempDir('multi');
  const file = path.join(dir, 'sess-m.jsonl');
  fs.writeFileSync(file, turn('m', 1, 'claude-opus-5-6', 1000, 0, 10));
  const subs = path.join(dir, 'sess-m', 'subagents');
  fs.mkdirSync(subs, { recursive: true });
  for (const a of agents) {
    const prompt = a.card ? `1. Goal\nBOARD: http://localhost:1 card cards/${a.card} stage Build` : 'see the brief file';
    fs.writeFileSync(path.join(subs, `agent-${a.id}.jsonl`), [
      JSON.stringify({ type: 'user', timestamp: at(a.from), message: { content: prompt } }),
      turn(`${a.id}1`, a.from, 'claude-opus-5-6', 1, 0, 1), turn(`${a.id}2`, a.to, 'claude-opus-5-6', a.tokens, 0, 0),
    ].join('\n'));
    if (a.dead) fs.writeFileSync(path.join(subs, `agent-${a.id}.jsonl`), JSON.stringify({ type: 'user', timestamp: at(a.from), message: { content: [{ type: 'text', text: prompt }] } }));
    if (a.type) fs.writeFileSync(path.join(subs, `agent-${a.id}.meta.json`), JSON.stringify({ agentType: a.type, description: a.id }));
  }
  return file;
}
const board = (events, cards = ['c1', 'c2']) => ({
  sessions: { s: { started: at(0), completed: at(120), events: events.map(([min, text, card]) => ({ at: at(min), text, card })) } },
  cards: Object.fromEntries(cards.map((c) => [c, { session: 's', title: c, tokens: 1, progress: [] }])),
});
const draft = (data, file) => costlog(data, 's', taskUsage(file, sessionWindow(data, 's')));
// [purpose, card, tokens, result] per dispatch row.
const cellsOf = (md) => md.split('\n').filter((l) => /^\| \d/.test(l)).map((l) => l.split('|').map((x) => x.trim())).map((c) => [c[4], c[5], c[7], c[10]]);

test('rows and board dispatches pair by the brief\'s own card first, then by the smallest gap, role by role', () => {
  const two = board([[5, 'builder dispatched on #1', 'c1'], [6, 'A done', 'c1'], [8, 'builder dispatched on #2', 'c2'], [9, 'B done', 'c2']]);
  // `x` starts between the two dispatches and is listed first; `y` is almost on the second.
  assert.deepEqual(cellsOf(draft(two, sessionWith([{ id: 'x', type: 'builder', from: 7, to: 20, tokens: 100 }, { id: 'y', type: 'builder', from: 8.1, to: 20, tokens: 200 }]))),
    [['x', 'c1', '100', 'A done'], ['y', 'c2', '200', 'B done']]);
  // The card in the brief beats the clock.
  assert.deepEqual(cellsOf(draft(two, sessionWith([{ id: 'x', type: 'builder', card: 'c2', from: 5, to: 20, tokens: 100 }, { id: 'y', type: 'builder', card: 'c1', from: 8, to: 20, tokens: 200 }]))),
    [['x', 'c2', '100', 'B done'], ['y', 'c1', '200', 'A done']]);
  // One row between two dispatches takes the nearer, not the first.
  assert.deepEqual(cellsOf(draft(two, sessionWith([{ id: 'x', type: 'builder', from: 8.1, to: 20, tokens: 100 }]))).find((c) => c[0] === 'x'), ['x', 'c2', '100', 'B done']);
  // A row that knows its card beats a nearer row that does not.
  const one = cellsOf(draft(board([[5, 'builder dispatched on #1', 'c1'], [6, 'A done', 'c1']]), sessionWith([{ id: 'x', type: 'builder', from: 5.1, to: 20, tokens: 100 }, { id: 'y', type: 'builder', card: 'c1', from: 7, to: 20, tokens: 200 }])));
  assert.deepEqual(one, [['x', '-', '100', 'TODO'], ['y', 'c1', '200', 'A done']]);
  // Nine minutes apart still matches.
  assert.equal(cellsOf(draft(board([[5, 'builder dispatched on #1', 'c1']]), sessionWith([{ id: 'x', type: 'builder', from: 14, to: 20, tokens: 100 }]))).find((c) => c[0] === 'x')[1], 'c1');
  // Another role, or a dispatch more than ten minutes away, is not a match.
  const far = cellsOf(draft(board([[5, 'builder dispatched on #1', 'c1'], [6, 'A done', 'c1']]), sessionWith([{ id: 'r', type: 'refuter', from: 5, to: 9, tokens: 100 }, { id: 'late', type: 'builder', from: 16, to: 20, tokens: 100 }])));
  assert.deepEqual(far.map((r) => r[1]), ['-', 'c1', '-']);
  assert.match(far[1][2], /TODO \(no transcript or ledger entry\)/);
});

test('an agent belongs to one task: its card\'s, else the one it started in; shared orchestrator turns are named', () => {
  const file = sessionWith([
    { id: 'other', type: 'builder', card: 'elsewhere', from: 5, to: 30, tokens: 100 },
    { id: 'earlier', type: 'builder', from: -20, to: 10, tokens: 100 },
    { id: 'mine-early', type: 'builder', card: 'c1', from: -2, to: 10, tokens: 300 },
    { id: 'untyped', from: 40, to: 50, tokens: 400 },
  ]);
  const data = board([]);
  const u = taskUsage(file, sessionWindow(data, 's'));
  assert.deepEqual(u.rows.map((r) => [r.agent, r.purpose, r.tokens, r.minutes]), [['builder', 'mine-early', 300, 12], ['unknown', '', 400, 10]]);
  assert.equal(u.shared, 2);
  assert.match(u.warnings.join(), /agent-untyped\.jsonl has no readable/);
  assert.match(costlog(data, 's', u), /2 agent\(s\) of other tasks ran in the same window/);
});

test('a resumed agent is one row with its last result; a second agent on the card keeps its own', () => {
  const data = board([[5, 'builder dispatched on #1', 'c1'], [20, 'builder DONE', 'c1'], [30, 'builder dispatched on #1', 'c1'], [50, 'builder rework DONE', 'c1'], [70, 'builder dispatched on #1', 'c1'], [80, 'second DONE', 'c1']]);
  const md = draft(data, sessionWith([{ id: 'a', type: 'builder', from: 5, to: 50, tokens: 100 }, { id: 'b', type: 'builder', from: 70, to: 80, tokens: 200 }]));
  assert.deepEqual(cellsOf(md), [['a (resumed 1x)', 'c1', '100', 'builder rework DONE'], ['b', 'c1', '200', 'second DONE']]);
  assert.match(md, /- Wall clock: 55 min across 2 dispatch\(es\)/);
});

test('only a dispatch of the same role and card, made while the agent was in use, is a resume', () => {
  const refuter = { id: 'r1', type: 'refuter', from: 20, to: 30, tokens: 100 };
  const first = [[20, 'refuter dispatched on #1', 'c1'], [30, 'refuter REWORK', 'c1']];
  const rows = (min, text, card, agent = refuter) => cellsOf(draft(board([...first, [min, text, card], [min + 1, 'other result', card]].sort((a, b) => a[0] - b[0])), sessionWith([agent])));
  for (const [why, ...event] of [
    ['after it ended', 34, 'refuter dispatched on #1', 'c1'],
    ['another role', 25, 'builder dispatched on #1', 'c1'],
    ['another card', 25, 'refuter dispatched on #2', 'c2'],
    ['before it started', 5, 'refuter dispatched on #1', 'c1'],
  ]) {
    const got = rows(...event);
    assert.equal(got.length, 2, why);
    assert.equal(got.filter((r) => /TODO \(no transcript/.test(r[2])).length, 1, why);
    assert.notEqual(got.find((r) => r[0] === 'r1')[3], 'other result', why);
  }
  // A resume with no end event has no result yet: the earlier one is not repeated as if it were.
  const open = cellsOf(draft(board([...first, [31, 'refuter dispatched on #1', 'c1']]), sessionWith([{ ...refuter, to: 40 }])));
  assert.deepEqual(open, [['r1 (resumed 1x)', 'c1', '100', 'TODO']]);
  // A routed run is never resumed.
  const env = { ORC_DATA_DIR: tempDir('routed') };
  appendLedger({ startedUtc: at(20), endedUtc: at(30), sessionId: null, card: 'c1', role: 'refuter', tool: 'codex', model: 'm', tokens: 5, exit: 0, brief: 'b' }, env);
  const data = board([...first, [25, 'refuter dispatched on #1', 'c1']].sort((a, b) => a[0] - b[0]));
  assert.equal(cellsOf(costlog(data, 's', taskUsage(null, { ...sessionWindow(data, 's'), env }))).length, 2);
});

test('an agent with no card that fits two open board sessions is flagged in both drafts, only when this session wrote to the other', () => {
  const data = board([]);
  data.sessions['other-session'] = { started: at(30), completed: at(60), events: [] };
  const file = sessionWith([
    { id: 'plain', type: 'builder', from: 40, to: 50, tokens: 100 },
    { id: 'carded', type: 'builder', card: 'c1', from: 40, to: 50, tokens: 100 },
    { id: 'outside', type: 'builder', from: 70, to: 80, tokens: 100 },
    { id: 'later', type: 'builder', from: 130, to: 140, tokens: 100 },
  ]);
  const flagged = (md) => cellsOf(md).filter((r) => /TODO: its brief names no card and other-session was open too/.test(r[0])).length;
  assert.equal(flagged(draft(data, file)), 0, 'another Claude session ran it');
  const say = (type, block) => fs.appendFileSync(file, `\n${JSON.stringify({ type, timestamp: at(30), message: { content: [block] } })}`);
  say('user', { type: 'tool_result', tool_use_id: 't', content: 'listed: other-session' });
  assert.equal(flagged(draft(data, file)), 0, 'only seen in a listing');
  say('assistant', { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'board.js session start other-session' } });
  const md = draft(data, file);
  assert.equal(flagged(md), 1);
  assert.equal(cellsOf(md).length, 3, 'an agent that started after the window is not in it');
  assert.equal(taskUsage(file, sessionWindow(data, 's')).shared, 0, 'nor counted as sharing it');
  assert.match(checkCostLog(md).join(), /a TODO is left: .*plain TODO: its brief/);
});

test('with no transcript the ledger is still read, and the other dispatches point at their card', async () => {
  const data = board([[5, 'builder dispatched on #1', 'c1'], [6, 'done', 'c1'], [30, 'refuter dispatched on #1', 'c1'], [31, 'ACCEPT', 'c1']]);
  appendLedger({ startedUtc: at(5), endedUtc: at(9), sessionId: null, card: 'c1', role: 'builder', tool: 'codex', model: 'm', tokens: 73662, exit: 0, brief: 'b.md' });
  const file = path.join(tempDir('nt'), 'e.json');
  fs.writeFileSync(file, JSON.stringify(data));
  try {
    const r = await run(['costlog', '--session', 's', '--board-export', file]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(cellsOf(r.out).map((c) => c[2]), ['73662', 'see card']);
    assert.match(r.out, /Orchestrator context: TODO k → TODO k \(no Claude Code transcript/);
  } finally {
    fs.rmSync(ledgerFile());
  }
});

test('an agent stopped before its first answer keeps its own row and result, with no count', () => {
  const data = board([[5, 'builder dispatched on #1', 'c1'], [15, 'builder dispatched on #1', 'c1'], [16, 'builder no report (usage limit)', 'c1'], [40, 'builder DONE', 'c1']]);
  const long = { id: 'long', type: 'builder', card: 'c1', from: 5, to: 40, tokens: 100 };
  const md = draft(data, sessionWith([long, { id: 'dead', type: 'builder', card: 'c1', from: 15, to: 15, dead: true }]));
  assert.deepEqual(cellsOf(md).map((c) => [c[0], c[2], c[3]]), [['long', '100', 'builder dispatched on #1'], ['dead', 'n/a (no usage in the transcript)', 'builder no report (usage limit)']]);
  assert.match(md, /1 dispatch\(es\) have no price and are left out/, 'no answer is no price, not a free run');
  // The same second agent with nothing on disk is not the first one resumed: that one had not reported.
  assert.equal(cellsOf(draft(data, sessionWith([long]))).length, 2);
  // Nor when another role's dispatch came between.
  const three = board([[5, 'scout dispatched on #1', 'c1'], [6, 'researcher dispatched on #1', 'c1'], [7, 'scout dispatched on #1', 'c1'], [9, 'scout failed', 'c1']]);
  assert.equal(cellsOf(draft(three, sessionWith([{ id: 'a', type: 'scout', from: 5, to: 20, tokens: 1 }, { id: 'b', type: 'researcher', from: 6, to: 20, tokens: 2 }]))).length, 3);
});

test('totals and share with nothing to add up say so instead of 0 and 100%', () => {
  const env = { ORC_DATA_DIR: tempDir('none') };
  appendLedger({ startedUtc: at(5), endedUtc: at(9), sessionId: 'sess-m', card: 'c1', role: 'builder', tool: 'codex', model: 'm', tokens: null, exit: 1, brief: 'b.md' }, env);
  const data = board([]);
  const md = costlog(data, 's', taskUsage(sessionWith([]), { ...sessionWindow(data, 's'), env }));
  assert.match(md, /^- Tokens: n\/a \(none of the 1 rows above has a count\)$/m);
  assert.match(md, /^- Orchestrator share: n\/a \(none of the 1 dispatches has a price; /m);
});

test('an orchestrator whose first turn is long after the board session began says part of it is missing', () => {
  const data = board([]);
  const file = path.join(tempDir('late'), 'l.jsonl');
  const line = (min) => {
    fs.writeFileSync(file, turn('m', min, 'claude-opus-5-6', 1000, 0, 10));
    return /^- Orchestrator context:.*/m.exec(draft(data, file))[0];
  };
  assert.match(line(45), /its first turn is 45 min after that start/);
  assert.doesNotMatch(line(20), /first turn/);
  // A model with no list price is said, not counted as free.
  fs.writeFileSync(file, turn('m', 1, 'some-model', 1000, 0, 10));
  assert.match(draft(data, file), /^- Orchestrator share: n\/a \(no list price for its model\)$/m);
});

test('with no transcript every open board session may own a run with no card', () => {
  const env = { ORC_DATA_DIR: tempDir('rival'), CLAUDE_CODE_SESSION_ID: 'gone' };
  appendLedger({ startedUtc: at(35), endedUtc: at(39), sessionId: 'gone', card: null, role: 'refuter', tool: 'codex', model: 'm', tokens: 9, exit: 0, brief: 'b' }, env);
  const data = board([]);
  data.sessions['other-session'] = { started: at(30), completed: at(60), events: [] };
  assert.match(costlog(data, 's', taskUsage(null, { ...sessionWindow(data, 's'), env })), /TODO: its brief names no card and other-session was open too/);
});

test('outside Claude Code a run with no card is a TODO in the draft, never dropped', () => {
  const env = { ORC_DATA_DIR: tempDir('unplaced') };
  const e = { startedUtc: at(5), endedUtc: at(9), sessionId: null, card: null, role: 'refuter', tool: 'codex', model: 'm', tokens: 9, exit: 0, brief: 'second.md' };
  appendLedger(e, env);
  appendLedger({ ...e, startedUtc: at(500) }, env);
  appendLedger({ ...e, sessionId: 'a-claude-session' }, env);
  const data = board([]);
  const md = costlog(data, 's', taskUsage(null, { ...sessionWindow(data, 's'), env }));
  assert.equal(md.match(/^TODO: a refuter run on codex .*\(9 tokens, brief second\.md\) names no card/gm)?.length, 1);
  assert.equal(taskUsage(sessionWith([]), { ...sessionWindow(data, 's'), env }).unplaced.length, 0, 'a Claude session records its own id');
});

test('the command shows a run with no card even when the ledger holds nothing else', async () => {
  const file = path.join(tempDir('only'), 'e.json');
  fs.writeFileSync(file, JSON.stringify(board([])));
  appendLedger({ startedUtc: at(5), endedUtc: at(9), sessionId: null, card: null, role: 'refuter', tool: 'codex', model: 'm', tokens: 900, exit: 0, brief: 'b' });
  try {
    assert.match((await run(['costlog', '--session', 's', '--board-export', file])).out, /^TODO: a refuter run on codex .*900 tokens/m);
  } finally {
    fs.rmSync(ledgerFile());
  }
});

test('a board session with no readable time claims no agent by the clock, and says so', () => {
  const data = board([]);
  data.sessions.s = { started: 'soon', events: [] };
  const u = taskUsage(sessionWith([{ id: 'x', type: 'builder', from: 5, to: 9, tokens: 1 }, { id: 'y', type: 'builder', card: 'c1', from: 5, to: 9, tokens: 1 }]), sessionWindow(data, 's'));
  assert.deepEqual(u.rows.map((r) => r.purpose), ['y']);
  assert.match(u.warnings.join(), /no readable start time/);
  const env = { ORC_DATA_DIR: tempDir('undated') };
  appendLedger({ startedUtc: at(5), endedUtc: at(9), sessionId: null, card: 'c1', role: 'refuter', tool: 'codex', model: 'm', tokens: 9, exit: 0, brief: 'b' }, env);
  assert.equal(taskUsage(null, { ...sessionWindow(data, 's'), env }).rows.length, 1, 'a run that names the card still counts');
});

test('another session is a rival only under its whole id', () => {
  const data = board([]);
  data.sessions['2026-x'] = { started: at(0), completed: at(60), events: [] };
  const file = sessionWith([{ id: 'plain', type: 'builder', from: 5, to: 9, tokens: 1 }]);
  fs.appendFileSync(file, `\n${JSON.stringify({ type: 'assistant', timestamp: at(3), message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'event 2026-x-2 "hi"' } }] } })}`);
  assert.doesNotMatch(draft(data, file), /was open too/);
});

test('costlog finds the running session\'s transcript by itself, also under CLAUDE_CONFIG_DIR', async () => {
  const config = tempDir('config');
  const from = transcript();
  fs.cpSync(path.dirname(from), path.join(config, 'projects', 'p'), { recursive: true });
  const file = path.join(tempDir('auto'), 'e.json');
  fs.writeFileSync(file, JSON.stringify(BOARD));
  Object.assign(process.env, { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: 'sess-1' });
  try {
    const r = await run(['costlog', '--session', 's1', '--board-export', file]);
    assert.equal(r.err, '');
    assert.match(r.out, /^- Orchestrator context: 40k → 102k/m);
  } finally {
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CODE_SESSION_ID;
  }
});

test('stats reads the tool of a routed run from the drafted Model cell', () => {
  for (const [cell, engine] of [['claude-opus-5-6 (claude-code, routed)', 'Claude Opus'], ['sonnet (claude-code, routed)', 'Claude Sonnet'], ['gpt-6.3-astra (codex, routed)', 'Codex'], ['gemini-helium-high (antigravity, routed)', 'Antigravity (routed)']]) assert.equal(engineOf(cell), engine, cell);
});
