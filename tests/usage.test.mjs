// What a task used: the transcript and ledger readers, costlog's usage columns, costlog check, dispatch's record and
// --tier, the brief's lighter tier and the Small review tier.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolateHome } from './helpers.mjs';
import { main } from '../tools/orc.mjs';
import { briefCard, lighterTier } from '../tools/lib/brief.mjs';
import { cardTokens, checkCostLog, costlog, sessionWindow } from '../tools/lib/costlog.mjs';
import { smallReason, isRiskPath } from '../tools/lib/reviewtier.mjs';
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
  assert.match(r.out, /^- Orchestrator share: 5\d% of cost - \$0\.24 of \$0\.4\d at API list prices$/m);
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
  fs.appendFileSync(ledgerFile(env), 'not json\n');
  const got = readLedger({ since: T0, until: T0 + 120 * 60000, sessionId: 'sess-1', cards: ['c1'], env });
  assert.deepEqual(got.entries.map((x) => [x.sessionId, x.card, x.tokens]), [['sess-1', null, 5], ['other', 'c1', null]]);
  assert.equal(got.bad, 1);
  const u = taskUsage(transcript(), { since: T0, until: T0 + 120 * 60000, cards: ['c1'], env });
  const md = costlog(BOARD, 's1', u);
  assert.match(md, /\| m \(codex, routed\) \| b\.md \| c1 \| \S+ \| n\/a \(the tool left no count for this run\) \|/);
  assert.match(md, /2 dispatch\(es\) have no price and are left out/);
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
  const proj = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(proj, { recursive: true });
  const now = new Date(since).toISOString();
  fs.writeFileSync(path.join(proj, 'x.jsonl'), [
    JSON.stringify({ type: 'user', timestamp: now, message: { content: briefText } }),
    JSON.stringify({ type: 'assistant', timestamp: now, message: { id: 'q', model: 'claude-opus-5-6', usage: { input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 3 }, content: [] } }),
  ].join('\n'));
  assert.equal(headlessTokens({ ...base, toolId: 'claude-code' }), 33);
});

const BRIEF = (scope) => ['1. Goal: g', `2. Scope: ${scope}`, '   Worktree: C:/x/src on b @ abcdef1, fresh', '3. May change: src/other.js'].join('\n');
const role = (name, tier = 'high') => ({ name, tier });

test('lighterTier: docs-only builders and tests-and-docs refuters; anything unclear keeps the tier', () => {
  assert.equal(lighterTier(BRIEF('`README.md`, docs/guide.md'), role('builder'))?.tier, 'mid');
  assert.equal(lighterTier(BRIEF('tests/a.test.js and docs/guide.md'), role('refuter'))?.tier, 'mid');
  for (const [scope, r] of [
    ['tests/a.test.js', role('builder')],
    ['docs/guide.md, src/app.js', role('refuter')],
    ['docs/guide.md, src/', role('builder')],
    ['core/AGENTS.md', role('builder')],
    ['C:/repos/docs/app.js', role('refuter')],
    ['https://example.com/docs/x.md', role('builder')],
    ['the relevant files', role('builder')],
    ['README.md, Dockerfile', role('builder')],
    ['README.md', role('debugger')],
    ['README.md', role('builder', 'mid')],
  ]) assert.equal(lighterTier(BRIEF(scope), r), null, `${r.name}: ${scope}`);
  assert.equal(briefCard('11. Board:\n   BOARD: http://localhost:1 card cards/c-1 stage Build\n'), 'c-1');
  assert.equal(briefCard('> BOARD: x card cards/quoted stage Build\nBOARD: none'), null);
});

const FULL_BRIEF = (scope, board = 'BOARD: http://localhost:1 card cards/c9 stage Build') => ['1. Goal: g', `2. Scope: ${scope}`, '   Worktree: here on b @ abcdef1, fresh', '3. May change / must not change: only that', '4. Must verify: `node --test`', '5. Do not: guess', '6. Output format and cap: 40 lines', '7. Known: nothing', '8. Scratch path: s/x.md', '9. Intent: n/a', '10. Data precondition: none needed', `11. Board: below`, `   ${board}`, ''].join('\n');
function briefFile(text) {
  const f = path.join(tempDir('brief'), 'my-brief.md');
  fs.writeFileSync(f, text);
  return f;
}

test('brief lint prints the lighter tier before next:, only when there is one', async () => {
  const light = await run(['brief', 'lint', briefFile(FULL_BRIEF('README.md')), '--role', 'builder']);
  assert.equal(light.code, 0, light.err);
  assert.match(light.err, /^tier: mid is enough for this builder \(every Scope path is documentation\): add `--tier mid` to orc dispatch, .*keep high when/);
  assert.match(light.err, /\nnext: dispatch the builder/);
  assert.doesNotMatch((await run(['brief', 'lint', briefFile(FULL_BRIEF('src/a.js')), '--role', 'builder'])).err, /tier:/);
});

test('dispatch: --tier picks that tier\'s model; the run is recorded, and a dry run is not', async () => {
  const dir = tempDir('stub');
  const stub = path.join(dir, 'stub.mjs');
  fs.writeFileSync(stub, 'process.stdout.write(JSON.stringify({ status: "SUCCESS", response: "ok", usage: { total_tokens: 4321 } }) + "\\n");');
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
  assert.deepEqual([e.sessionId, e.card, e.role, e.tool, e.model, e.tokens, e.exit, e.brief], ['sess-9', 'c9', 'builder', 'antigravity', models.mid, 4321, 0, 'my-brief.md']);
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

const LOG = (tokens, context) => ['# Cost log: x', '', '| # | Agent | Model | Tokens | Result |', '|---|---|---|---|---|', ...tokens.map((t, i) => `| ${i + 1} | builder | opus | ${t} | DONE |`), '', '## Totals', '', ...(context === null ? [] : [`- Orchestrator context: ${context}`])].join('\n');

test('costlog check names every figure a log leaves out', async () => {
  assert.deepEqual(checkCostLog(LOG(['120000', '~95k', '(in 1)', 'n/a (usage limit)'], '40k → 210k - peak 400k')), []);
  assert.deepEqual(checkCostLog(LOG(['1'], 'unmeasured (Antigravity)')), []);
  for (const bad of ['n/a', 'not reported', 'see card', '0', '', '-', '[object Object]']) {
    const p = checkCostLog(LOG([bad], '40k → 210k'));
    assert.equal(p.length, 1, `${bad}: ${p.join('; ')}`);
    assert.match(p[0], /builder has no token count/);
  }
  for (const bad of ['not read (the status line is not visible)', 'unmeasured', 'not captured']) assert.match(checkCostLog(LOG(['5000'], bad)).join(), /context is not recorded/, bad);
  const seeCard = (n) => `# Cost log\n\n| # | Agent | Card | Tokens |\n|---|---|---|---|\n| 1 | builder | c1 | see card |\n\n- Orchestrator context: 1k → 2k\n\n| Card | Title | Tokens |\n|---|---|---|\n| c1 | t | ${n} |\n`;
  assert.deepEqual(checkCostLog(seeCard(120)), []);
  assert.match(checkCostLog(seeCard('n/a')).join(), /builder has no token count/);
  assert.match(checkCostLog(LOG(['5000'], null)).join(), /no "- Orchestrator context:" line/);
  assert.match(checkCostLog('# Cost log\n- Orchestrator context: 1k → 2k').join(), /no per-dispatch table/);
  const file = path.join(tempDir('log'), 'l.md');
  fs.writeFileSync(file, `${LOG(['5000'], '1k → 2k')}\n- Escaped defects: TODO\n`);
  const r = await run(['costlog', 'check', file]);
  assert.equal(r.code, 1);
  assert.match(r.err, /^line 10: a TODO is left/);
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
  for (const p of ['core/roles/builder.md', 'AGENTS.md', 'db/001.sql', 'src/PaymentService.cs', 'src/passwordReset.js', 'src/auth/index.js', 'src/JWTToken.cs', 'package.json', 'src/appSettings.js', '.github/workflows/x.yml', 'src/user_roles.py', 'package-lock.json', 'vendor/x.js', 'src/a.min.js', 'tools/guard.mjs', 'src/authz.js', 'src/sso/x.js', 'infra/main.tf']) assert.equal(small([p]), false, p);
  for (const p of ['src/Author.cs', 'src/tokenizer.js', 'src/controller.js']) assert.equal(isRiskPath(p), false, p);
  assert.equal(smallReason(['bin/Core.dll'], '-\t-\tbin/Core.dll').small, false, 'a binary has no line count');
  assert.equal(smallReason(['src/a.js', 'docs/x.png'], '1\t0\tsrc/a.js\n-\t-\tdocs/x.png').small, true);
  assert.equal(small(['src/ledger.js'], 5, 'ledger'), false, 'the repo\'s own sensitive paths');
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
