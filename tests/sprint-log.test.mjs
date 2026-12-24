import { test } from 'node:test';
import { isolateHome } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run, parseAcs, makeSessionId, buildBoardBatch, withLock, writeJsonAtomic } from '../orchestration/sprint/sprint-log.mjs';
import { checkEvents, checkMeta } from '../orchestration/sprint/make-story.mjs';

isolateHome();

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO, 'orchestration', 'sprint', 'sprint-log.mjs');
const MAKE_STORY = path.join(REPO, 'orchestration', 'sprint', 'make-story.mjs');

// Isolate shared ~/.orc state so no test in this file can ever read the user's real config.json.
const EMPTY_ORC_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-sprintlog-data-'));
process.env.ORC_DATA_DIR = EMPTY_ORC_DATA;
process.on('exit', () => fs.rmSync(EMPTY_ORC_DATA, { recursive: true, force: true }));

function makeTemp(t, prefix = 'orc-sprint-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    // A record's back-off file sits in the shared temp folder and is named after the session in it.
    try { fs.rmSync(backoffFile(dir), { force: true }); } catch { /* no record in this folder */ }
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.lstatSync(full).isSymbolicLink()) fs.rmSync(full, { recursive: false, force: true });
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function runLog(argv, { dir, env, now, timeoutMs, stdin } = {}) {
  const out = [];
  const err = [];
  const fullArgv = dir ? [...argv, '--dir', dir] : argv;
  const code = await run(fullArgv, {
    env: env ?? { ...process.env, ORC_DATA_DIR: EMPTY_ORC_DATA },
    cwd: dir ?? EMPTY_ORC_DATA,
    now,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    timeoutMs,
    readStdin: () => stdin ?? '',
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const backoffFile = (dir) => path.join(os.tmpdir(), `orc-${readJson(dir, 'story-meta.json').session}.board-backoff`);

function readJson(dir, name) {
  return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
}

// Writes a stub <boardRepo>/local/board.js and a matching <dataDir>/config.json.
function setupStubBoard(t, { url = 'http://localhost:8399', body }) {
  const dataDir = makeTemp(t, 'orc-cfg-');
  const boardRepo = makeTemp(t, 'orc-boardstub-');
  const localDir = path.join(boardRepo, 'local');
  fs.mkdirSync(localDir, { recursive: true });
  const logFile = path.join(boardRepo, 'calls.jsonl');
  if (body !== null) {
    const code = typeof body === 'function' ? body(logFile) : body;
    fs.writeFileSync(path.join(localDir, 'board.js'), code, 'utf8');
  }
  const cfg = { version: 1, board: { url, repo: boardRepo } };
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
  const env = { ...process.env, ORC_DATA_DIR: dataDir };
  return { dataDir, boardRepo, logFile, env };
}

const RECORDING_STUB = (logFile) => `
import fs from 'node:fs';
const input = fs.readFileSync(0, 'utf8');
const entry = {
  argv: process.argv.slice(2),
  port: process.env.ORC_BOARD_PORT,
  body: JSON.parse(input),
};
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n');
process.stdout.write('{"ok":true}\\n');
`;

test('sprint-log start: creates record files, missing dir, ISO times, unique session ids, and refuses overwrites', async (t) => {
  const base = makeTemp(t);
  const dir = path.join(base, 'nested', 'sprint');
  const t0 = new Date(2026, 11, 23, 10, 0, 0);

  const r = await runLog(['start', '--title', 'Booking Form API!', '--minutes', '45', '--branch', 'feat/booking'], { dir, now: () => t0 });
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.err, '');
  assert.match(r.out, /started build sprint "Booking Form API!" \(45 min, session /);

  const events = readJson(dir, 'sprint-events.json');
  const meta = readJson(dir, 'story-meta.json');
  assert.deepStrictEqual(events, []);
  assert.strictEqual(meta.title, 'Booking Form API!');
  assert.strictEqual(meta.kind, 'build');
  assert.strictEqual(meta.clock, 45);
  assert.strictEqual(meta.branch, 'feat/booking');
  assert.strictEqual(Date.parse(meta.deadline) - Date.parse(meta.start), 45 * 60_000);
  assert.strictEqual(checkMeta(meta), null);
  assert.strictEqual(checkEvents(events, []), null);
  assert.match(meta.session, /^2026-12-23-booking-form-api-sprint-[0-9a-f]{4}$/);
  assert.ok(meta.session.length <= 60);

  // Refuses when story-meta.json already exists, leaving files untouched.
  const metaBefore = fs.readFileSync(path.join(dir, 'story-meta.json'), 'utf8');
  const again = await runLog(['start', '--title', 'Other', '--minutes', '30'], { dir, now: () => t0 });
  assert.strictEqual(again.code, 1);
  assert.match(again.err, /already exists/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'story-meta.json'), 'utf8'), metaBefore);

  // Accepts a pre-existing sprint-events.json holding exactly [] (with BOM and newline).
  const dirEmpty = makeTemp(t);
  fs.writeFileSync(path.join(dirEmpty, 'sprint-events.json'), '\ufeff[]\n', 'utf8');
  const r2 = await runLog(['start', '--title', 'Booking Form API!', '--minutes', '45'], { dir: dirEmpty, now: () => t0 });
  assert.strictEqual(r2.code, 0, r2.err);
  const meta2 = readJson(dirEmpty, 'story-meta.json');
  assert.notStrictEqual(meta2.session, meta.session, 'two sprints the same day get distinct session ids');

  // Refuses when sprint-events.json already has content, changing nothing.
  const dirNonEmpty = makeTemp(t);
  const existing = JSON.stringify([{ at: '2026-12-23T10:00:00-05:00', kind: 'milestone', title: 'Prior' }]);
  fs.writeFileSync(path.join(dirNonEmpty, 'sprint-events.json'), existing, 'utf8');
  const r3 = await runLog(['start', '--title', 'New', '--minutes', '45'], { dir: dirNonEmpty });
  assert.strictEqual(r3.code, 1);
  assert.match(r3.err, /not empty \[\]/);
  assert.strictEqual(fs.readFileSync(path.join(dirNonEmpty, 'sprint-events.json'), 'utf8'), existing);
  assert.strictEqual(fs.existsSync(path.join(dirNonEmpty, 'story-meta.json')), false);

  // Session id stays <= 60 chars and valid even for very long or punctuation-only titles.
  const longId = makeSessionId(t0, 'A'.repeat(100) + ' / weird title ???', dir, 'ab12');
  assert.ok(longId.length <= 60, `len=${longId.length}`);
  assert.match(longId, /^[a-z0-9-]+$/);
});

test('sprint-log acs, met, unmet: parses all markdown forms, ignores mid-line mentions, preserves status and warns on removals', async (t) => {
  const dir = makeTemp(t);
  assert.strictEqual((await runLog(['start', '--title', 'AC Test', '--minutes', '45'], { dir })).code, 0);

  const reqFile = path.join(dir, 'REQUIREMENTS.md');
  fs.writeFileSync(reqFile, [
    '# Requirements',
    '',
    'This summary mentions AC-99 in the middle of prose and should be ignored.',
    '- Do not pick up a mention of AC-98 inside a regular bullet.',
    '- AC-100a invalid suffix should be ignored.',
    '- AC-101-extra hyphen word should be ignored.',
    '```',
    '- AC-97: inside a code fence, ignored',
    '```',
    '',
    '## Acceptance criteria',
    '- AC-1: Create an item',
    '* **AC-2.** Reject empty input',
    '1. **AC-3**: Show validation message',
    '- **AC-4** Bold with space only (no punctuation)',
    '- [x] AC-5 - Works offline',
    '- AC-6 | Exports JSON',
    '### AC-7: Heading criterion',
    '| ID | Rule | Notes |',
    '| --- | --- | --- |',
    '| AC-8 | Table row with pipes | extra |',
    '| **AC-9** | Bold table row | |',
    'AC-10 | Bare table row |',
    '| Slice 1 | Delivers AC-1 and AC-2 |',
  ].join('\n'), 'utf8');

  const r = await runLog(['acs', '--from', reqFile], { dir });
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.err, '');
  const meta = readJson(dir, 'story-meta.json');
  assert.deepStrictEqual(meta.acs, [
    { id: 'AC-1', text: 'Create an item', status: 'not met' },
    { id: 'AC-2', text: 'Reject empty input', status: 'not met' },
    { id: 'AC-3', text: 'Show validation message', status: 'not met' },
    { id: 'AC-4', text: 'Bold with space only (no punctuation)', status: 'not met' },
    { id: 'AC-5', text: 'Works offline', status: 'not met' },
    { id: 'AC-6', text: 'Exports JSON', status: 'not met' },
    { id: 'AC-7', text: 'Heading criterion', status: 'not met' },
    { id: 'AC-8', text: 'Table row with pipes', status: 'not met' },
    { id: 'AC-9', text: 'Bold table row', status: 'not met' },
    { id: 'AC-10', text: 'Bare table row', status: 'not met' },
  ]);

  // Mark AC-1 and AC-4 met; unknown id fails naming known ids and changes nothing.
  assert.strictEqual((await runLog(['met', 'AC-1', 'AC-4'], { dir })).code, 0);
  const bad = await runLog(['met', 'AC-2', 'AC-404'], { dir });
  assert.strictEqual(bad.code, 1);
  assert.match(bad.err, /AC-404/);
  assert.match(bad.err, /AC-1, AC-2/);
  assert.strictEqual(readJson(dir, 'story-meta.json').acs.find((a) => a.id === 'AC-2').status, 'not met', 'failed met changed nothing');

  // Re-running acs keeps AC-1 met, takes new text, and keeps removed AC-10 with a warning.
  fs.writeFileSync(reqFile, [
    '- AC-1: Create an item with validation',
    '- AC-4: Bold updated',
    '- AC-11: Brand new criterion',
  ].join('\n'), 'utf8');
  const r2 = await runLog(['acs', '--from', reqFile], { dir });
  assert.strictEqual(r2.code, 0, r2.err);
  assert.match(r2.err, /warning: AC-10 is no longer in .* kept/);
  const updated = readJson(dir, 'story-meta.json').acs;
  assert.deepStrictEqual(updated.find((a) => a.id === 'AC-1'), { id: 'AC-1', text: 'Create an item with validation', status: 'met' });
  assert.deepStrictEqual(updated.find((a) => a.id === 'AC-4'), { id: 'AC-4', text: 'Bold updated', status: 'met' });
  assert.deepStrictEqual(updated.find((a) => a.id === 'AC-11'), { id: 'AC-11', text: 'Brand new criterion', status: 'not met' });
  assert.deepStrictEqual(updated.find((a) => a.id === 'AC-10'), { id: 'AC-10', text: 'Bare table row', status: 'not met' });

  // unmet reverts status back to not met.
  assert.strictEqual((await runLog(['unmet', 'AC-1'], { dir })).code, 0);
  assert.strictEqual(readJson(dir, 'story-meta.json').acs.find((a) => a.id === 'AC-1').status, 'not met');

  // Empty/no-AC file is an error and changes nothing.
  const emptyReq = path.join(dir, 'EMPTY.md');
  fs.writeFileSync(emptyReq, '# Nothing here\nJust prose mentioning AC-1.\n', 'utf8');
  const metaSnap = fs.readFileSync(path.join(dir, 'story-meta.json'), 'utf8');
  const noAc = await runLog(['acs', '--from', emptyReq], { dir });
  assert.strictEqual(noAc.code, 1);
  assert.match(noAc.err, /no AC-<n> requirements found/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'story-meta.json'), 'utf8'), metaSnap);
});

test('sprint-log event, item, tests, core, hidden, finish: full lifecycle, guards and validation', async (t) => {
  const dir = makeTemp(t);
  let tick = 0;
  const clock = () => new Date(2026, 11, 23, 10, tick++, 0);

  assert.strictEqual((await runLog(['start', '--title', 'Widget Service', '--minutes', '60'], { dir, now: clock })).code, 0);

  // hidden before core is refused and changes nothing.
  const earlyHidden = await runLog(['hidden', '3', '5'], { dir, now: clock });
  assert.strictEqual(earlyHidden.code, 1);
  assert.match(earlyHidden.err, /before core complete/);
  assert.strictEqual(readJson(dir, 'story-meta.json').hidden, undefined);

  // item requires --title on first call.
  const noTitle = await runLog(['item', 'slice-1', '--stage', 'Build', '--state', 'active'], { dir, now: clock });
  assert.strictEqual(noTitle.code, 1);
  assert.match(noTitle.err, /requires --title/);

  // Create slice-1 with Build active; verify stages and started timestamp.
  assert.strictEqual((await runLog(['item', 'slice-1', '--title', 'Walking skeleton', '--stage', 'Build', '--state', 'active'], { dir, now: clock })).code, 0);
  let meta = readJson(dir, 'story-meta.json');
  assert.strictEqual(meta.items.length, 1);
  assert.deepStrictEqual(meta.items[0].stages.map((s) => s.label), ['Build', 'Review', 'Commit']);
  assert.strictEqual(meta.items[0].stages[0].state, 'active');
  assert.ok(meta.items[0].stages[0].started, 'active sets started');
  assert.strictEqual(meta.items[0].stages[1].started, undefined);

  // Move Build to done, Review to rework (sets started), then commit + note.
  assert.strictEqual((await runLog(['item', 'slice-1', '--stage', 'Build', '--state', 'done'], { dir, now: clock })).code, 0);
  assert.strictEqual((await runLog(['item', 'slice-1', '--stage', 'Review', '--state', 'rework', '--note', 'one must-fix'], { dir, now: clock })).code, 0);
  assert.strictEqual((await runLog(['item', 'slice-1', '--stage', 'Commit', '--state', 'done', '--commit', 'abc1234'], { dir, now: clock })).code, 0);
  meta = readJson(dir, 'story-meta.json');
  assert.ok(meta.items[0].stages[1].started, 'rework sets started');
  assert.strictEqual(meta.items[0].commit, 'abc1234');
  assert.strictEqual(meta.items[0].note, 'one must-fix');

  // Create slice-2, finish Build, then cut it: Build stays done, Review and Commit become skipped.
  assert.strictEqual((await runLog(['item', 'slice-2', '--title', 'Stretch export', '--stage', 'Build', '--state', 'done'], { dir, now: clock })).code, 0);
  const badCut = await runLog(['item', 'slice-2', '--cut'], { dir, now: clock });
  assert.strictEqual(badCut.code, 1);
  assert.match(badCut.err, /--cut requires --note/);
  assert.strictEqual((await runLog(['item', 'slice-2', '--cut', '--note', 'deferred at T-10 freeze'], { dir, now: clock })).code, 0);
  meta = readJson(dir, 'story-meta.json');
  assert.deepStrictEqual(meta.items[1].stages.map((s) => [s.label, s.state]), [
    ['Build', 'done'],
    ['Review', 'skipped'],
    ['Commit', 'skipped'],
  ]);
  assert.strictEqual(meta.items[1].note, 'deferred at T-10 freeze');

  // Events: correction with all fields + repeatable --ref + --late; correction missing fields warns.
  const evOk = await runLog([
    'event', 'correction', 'Reload dropped items',
    '--detail', 'Kept only in memory',
    '--caught-by', 'the refuter; tests missed it',
    '--fix', 'Persist on write',
    '--guard', 'test_reload_keeps_items',
    '--ref', 'AC-1', '--ref', 'src/store.js',
    '--late',
  ], { dir, now: clock });
  assert.strictEqual(evOk.code, 0, evOk.err);
  assert.strictEqual(evOk.err, '');

  const evWarn = await runLog(['event', 'correction', 'Incomplete catch'], { dir, now: clock });
  assert.strictEqual(evWarn.code, 0);
  assert.match(evWarn.err, /warning: events\[1\] \(correction\) has no caughtBy, fix, guard/);

  // No flag sets a time.
  const badTimeFlag = await runLog(['event', 'milestone', 'Backdated', '--at', '2026-01-01T00:00:00Z'], { dir, now: clock });
  assert.strictEqual(badTimeFlag.code, 1);
  assert.match(badTimeFlag.err, /unknown option --at/);

  // tests: passed > total refused.
  const badTests = await runLog(['tests', '15', '12'], { dir, now: clock });
  assert.strictEqual(badTests.code, 1);
  assert.match(badTests.err, /must not exceed total/);
  assert.strictEqual((await runLog(['tests', '12', '12'], { dir, now: clock })).code, 0);

  // core: sets coreComplete and appends milestone; second call fails.
  assert.strictEqual((await runLog(['core'], { dir, now: clock })).code, 0);
  const coreAgain = await runLog(['core'], { dir, now: clock });
  assert.strictEqual(coreAgain.code, 1);
  assert.match(coreAgain.err, /already complete/);

  // hidden now succeeds after core (and rejects found > total).
  assert.strictEqual((await runLog(['hidden', '6', '5'], { dir, now: clock })).code, 1);
  assert.strictEqual((await runLog(['hidden', '4', '5'], { dir, now: clock })).code, 0);

  // finish marks completed and appends event.
  assert.strictEqual((await runLog(['finish', '--now', 'Demo green, 12/12 tests'], { dir, now: clock })).code, 0);

  meta = readJson(dir, 'story-meta.json');
  const events = readJson(dir, 'sprint-events.json');
  assert.strictEqual(checkMeta(meta), null);
  assert.strictEqual(checkEvents(events, []), null);
  assert.ok(meta.coreComplete);
  assert.ok(meta.completed);
  assert.deepStrictEqual(meta.hidden, { found: 4, total: 5 });
  assert.strictEqual(events.some((e) => e.kind === 'milestone' && e.title === 'Core complete'), true);
  assert.strictEqual(events.at(-1).title, 'Sprint finished: Demo green, 12/12 tests');

  // make-story.mjs still accepts the logger's story-meta.json (with extra keys) and writes a valid page.
  const outHtml = path.join(dir, 'docs', 'story.html');
  const ms = spawnSync(process.execPath, [
    MAKE_STORY,
    '--events', path.join(dir, 'sprint-events.json'),
    '--meta', path.join(dir, 'story-meta.json'),
    '--out', outHtml,
  ], { encoding: 'utf8' });
  assert.strictEqual(ms.status, 0, ms.stderr);
  assert.ok(fs.existsSync(outHtml));
});

test('sprint-log bug-hunt: uses Reproduce, Cause, Fix, Review stages and Bug card kind; make-story accepts empty acs', async (t) => {
  const dir = makeTemp(t);
  const { env, logFile } = setupStubBoard(t, { url: 'http://127.0.0.1:8399/', body: RECORDING_STUB });

  assert.strictEqual((await runLog(['start', '--title', 'Legacy Checkout', '--minutes', '60', '--kind', 'bug-hunt'], { dir, env })).code, 0);
  assert.strictEqual((await runLog(['item', 'BUG-1', '--title', 'Double charge on retry', '--stage', 'Reproduce', '--state', 'active'], { dir, env })).code, 0);
  assert.strictEqual((await runLog(['item', 'BUG-2', '--title', 'Cosmetic alignment', '--cut', '--note', 'parked at 70% mark'], { dir, env })).code, 0);
  assert.strictEqual((await runLog(['finish', '--now', '1 fixed, 1 parked'], { dir, env })).code, 0);

  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const last = calls.at(-1);
  assert.strictEqual(last.port, '8399');
  const sess = last.body.writes[0];
  assert.strictEqual(sess.data.sprint.kind, 'bug-hunt');
  assert.strictEqual(sess.data.sprint.acs, undefined, 'empty acs omitted on board');
  const card1 = last.body.writes.find((w) => w.collection === 'cards' && w.data.task === 'BUG-1');
  assert.strictEqual(card1.id, `${sess.id}-bug-1`);
  assert.strictEqual(card1.data.kind, 'Bug');
  assert.deepStrictEqual(card1.data.stages.map((s) => s.label), ['Reproduce', 'Cause', 'Fix', 'Review']);
  const card2 = last.body.writes.find((w) => w.collection === 'cards' && w.data.task === 'BUG-2');
  assert.deepStrictEqual(card2.data.stages.map((s) => s.state), ['skipped', 'skipped', 'skipped', 'skipped']);

  // make-story.mjs handles bug-hunt record with empty acs.
  const outHtml = path.join(dir, 'story.html');
  const ms = spawnSync(process.execPath, [
    MAKE_STORY,
    '--events', path.join(dir, 'sprint-events.json'),
    '--meta', path.join(dir, 'story-meta.json'),
    '--out', outHtml,
  ], { encoding: 'utf8' });
  assert.strictEqual(ms.status, 0, ms.stderr);
});

test('sprint-log board mirror: no card key on events, no hidden before core, set on start, update with 404 fallback, sync writes no file', async (t) => {
  const dir = makeTemp(t);
  const { env, logFile } = setupStubBoard(t, { url: 'http://localhost:8398', body: RECORDING_STUB });

  assert.strictEqual((await runLog(['start', '--title', 'Contract Check', '--minutes', '45'], { dir, env })).code, 0);
  assert.strictEqual((await runLog(['item', 'slice-1', '--title', 'Core flow', '--stage', 'Build', '--state', 'active'], { dir, env })).code, 0);
  assert.strictEqual((await runLog(['event', 'correction', 'Null crash', '--detail', 'Missing guard', '--caught-by', 'refuter', '--fix', 'Check null', '--guard', 'unit test'], { dir, env })).code, 0);

  // Even if story-meta.json were hand-edited to include hidden before coreComplete, buildBoardBatch never leaks it.
  const tampered = { ...readJson(dir, 'story-meta.json'), hidden: { found: 2, total: 9 } };
  const preCoreBatch = buildBoardBatch(tampered, readJson(dir, 'sprint-events.json'), { sessionOp: 'update', nowIso: '2026-12-23T10:05:00-05:00' });
  assert.strictEqual(preCoreBatch.writes[0].data.sprint.hidden, undefined, 'hidden is never sent before coreComplete');

  // Record core, then hidden.
  assert.strictEqual((await runLog(['core'], { dir, env })).code, 0);
  assert.strictEqual((await runLog(['hidden', '7', '10'], { dir, env })).code, 0);

  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(calls[0].body.writes[0].op, 'set', 'start uses set');
  assert.strictEqual(calls[1].body.writes[0].op, 'update', 'later commands use update');
  assert.strictEqual(calls[0].port, '8398');

  // Every event sent to the board has {at, text} and NEVER a `card` key; no call before core has `hidden`.
  for (const [i, call] of calls.entries()) {
    const sess = call.body.writes[0].data;
    for (const ev of sess.events) {
      assert.strictEqual(Object.hasOwn(ev, 'card'), false, `call ${i}: session event must never have card key`);
      assert.deepStrictEqual(Object.keys(ev).sort(), ['at', 'kind', 'text']);
    }
    if (!sess.sprint.coreComplete) {
      assert.strictEqual(sess.sprint.hidden, undefined, `call ${i}: no hidden before core`);
    }
  }
  const finalSess = calls.at(-1).body.writes[0].data;
  assert.deepStrictEqual(finalSess.sprint.hidden, { found: 7, total: 10 });
  assert.strictEqual(finalSess.sprint.catches.length, 1);
  assert.deepStrictEqual(finalSess.sprint.catches[0], {
    at: finalSess.sprint.catches[0].at,
    title: 'Null crash',
    detail: 'Missing guard',
    caughtBy: 'refuter',
    fix: 'Check null',
    guard: 'unit test',
  });

  // sync changes no file on disk.
  const metaBefore = fs.readFileSync(path.join(dir, 'story-meta.json'), 'utf8');
  const eventsBefore = fs.readFileSync(path.join(dir, 'sprint-events.json'), 'utf8');
  const syncRes = await runLog(['sync'], { dir, env });
  assert.strictEqual(syncRes.code, 0, syncRes.err);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'story-meta.json'), 'utf8'), metaBefore);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'sprint-events.json'), 'utf8'), eventsBefore);

  // Stub that returns 404 on update triggers one fallback retry with op: set.
  const fallbackStub = setupStubBoard(t, {
    url: 'http://localhost:8397',
    body: `
import fs from 'node:fs';
const body = JSON.parse(fs.readFileSync(0, 'utf8'));
const op = body.writes[0].op;
fs.appendFileSync(${JSON.stringify(path.join(dir, 'fallback.log'))}, op + '\\n');
if (op === 'update') { process.stderr.write('POST /api/batch: 404 not found\\n'); process.exit(1); }
process.stdout.write('{"ok":true}\\n');
`,
  });
  const fbRes = await runLog(['sync'], { dir, env: fallbackStub.env });
  assert.strictEqual(fbRes.code, 0, fbRes.err);
  assert.strictEqual(fbRes.err, '');
  assert.deepStrictEqual(fs.readFileSync(path.join(dir, 'fallback.log'), 'utf8').trim().split('\n'), ['update', 'set']);

  // Older hand-written story-meta.json with no session id fails sync with a clear message and changes nothing.
  const legacyDir = makeTemp(t);
  const legacyMeta = JSON.stringify({ title: 'Legacy', clock: 45, start: '2026-12-22T10:00:00-05:00', deadline: '2026-12-22T10:45:00-05:00' });
  fs.writeFileSync(path.join(legacyDir, 'story-meta.json'), legacyMeta, 'utf8');
  fs.writeFileSync(path.join(legacyDir, 'sprint-events.json'), '[]', 'utf8');
  const legRes = await runLog(['sync'], { dir: legacyDir, env });
  assert.strictEqual(legRes.code, 1);
  assert.match(legRes.err, /no valid session id/);
  assert.strictEqual(fs.readFileSync(path.join(legacyDir, 'story-meta.json'), 'utf8'), legacyMeta);
});

test('sprint-log board resilience: failing, missing, unsupported and hanging (with inherited pipe) boards still save and exit 0', async (t) => {
  // 1. Failing board exits 1 -> logger prints one line on stderr, exits 0, record stays saved.
  const dirFail = makeTemp(t);
  const failBoard = setupStubBoard(t, {
    body: `process.stderr.write('ECONNREFUSED\\n'); process.exit(1);`,
  });
  const rFail = await runLog(['start', '--title', 'Fail Board', '--minutes', '30'], { dir: dirFail, env: failBoard.env });
  assert.strictEqual(rFail.code, 0);
  assert.match(rFail.err, /record saved, board not updated \(ECONNREFUSED\)/);
  assert.strictEqual(readJson(dirFail, 'story-meta.json').title, 'Fail Board');

  // 2. Missing board CLI -> one stderr line, exit 0, record stays saved.
  const dirMiss = makeTemp(t);
  const missBoard = setupStubBoard(t, { body: null });
  const rMiss = await runLog(['start', '--title', 'Missing Board', '--minutes', '30'], { dir: dirMiss, env: missBoard.env });
  assert.strictEqual(rMiss.code, 0);
  assert.match(rMiss.err, /board CLI not found/);
  assert.strictEqual(readJson(dirMiss, 'story-meta.json').title, 'Missing Board');

  // 3. Unsupported (non-local) board URL -> one notice line on start only, silent on later commands, exit 0.
  const dirArt = makeTemp(t);
  const artData = makeTemp(t, 'orc-artcfg-');
  fs.writeFileSync(path.join(artData, 'config.json'), JSON.stringify({
    version: 1,
    board: { url: 'https://claude.ai/artifact/demo-123' },
  }), 'utf8');
  const artEnv = { ...process.env, ORC_DATA_DIR: artData };
  const rArt1 = await runLog(['start', '--title', 'Artifact Board', '--minutes', '30'], { dir: dirArt, env: artEnv });
  assert.strictEqual(rArt1.code, 0);
  assert.match(rArt1.err, /not updated by the logger/);
  const rArt2 = await runLog(['event', 'milestone', 'Ping'], { dir: dirArt, env: artEnv });
  assert.strictEqual(rArt2.code, 0);
  assert.strictEqual(rArt2.err, '', 'unsupported board notice only prints on start (and sync)');

  // 4. Hanging board (spawns a short-lived grandchild inheriting stdout/stderr) times out cleanly without waiting on pipe.
  const dirHang = makeTemp(t);
  const hangBoard = setupStubBoard(t, {
    body: `
import { spawn } from 'node:child_process';
spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2500)'], { detached: true, stdio: 'inherit', windowsHide: true }).unref();
setTimeout(() => {}, 30000);
`,
  });
  const t0 = Date.now();
  const rHang = await runLog(['start', '--title', 'Hang Board', '--minutes', '30'], {
    dir: dirHang,
    env: hangBoard.env,
    timeoutMs: 400,
  });
  const elapsed = Date.now() - t0;
  assert.strictEqual(rHang.code, 0);
  assert.match(rHang.err, /timed out/);
  assert.ok(elapsed < 2000, `logger must not wait on inherited pipe (took ${elapsed} ms)`);
  assert.strictEqual(readJson(dirHang, 'story-meta.json').title, 'Hang Board');
  assert.ok(fs.existsSync(backoffFile(dirHang)));
});

test('sprint-log CLI: --help and running through a directory junction', (t) => {
  const help = spawnSync(process.execPath, [SCRIPT, '--help'], {
    encoding: 'utf8',
    env: { ...process.env, ORC_DATA_DIR: EMPTY_ORC_DATA },
  });
  assert.strictEqual(help.status, 0, help.stderr);
  assert.match(help.stdout, /usage: node sprint-log\.mjs/);

  const dir = makeTemp(t);
  const link = path.join(dir, 'linked-sprint');
  try {
    fs.symlinkSync(path.dirname(SCRIPT), link, 'junction');
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    t.skip(`cannot create a directory link here (${e.code})`);
    return;
  }
  const recDir = path.join(dir, 'rec');
  const r = spawnSync(process.execPath, [path.join(link, 'sprint-log.mjs'), 'start', '--title', 'Junction Test', '--minutes', '20', '--dir', recDir], {
    encoding: 'utf8',
    env: { ...process.env, ORC_DATA_DIR: EMPTY_ORC_DATA },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(readJson(recDir, 'story-meta.json').title, 'Junction Test');
});

test('sprint-log parseAcs unit check: handles BOM, CRLF and duplicate warnings', () => {
  const { acs, duplicates } = parseAcs('\ufeff- AC-1: First\r\n- AC-1: Updated\r\n');
  assert.deepStrictEqual(acs, [{ id: 'AC-1', text: 'First' }]);
  assert.deepStrictEqual(duplicates, ['AC-1']);
});

test('sprint-log after finish: every write is refused, sync still works, and a second sprint is pointed to a new folder', async (t) => {
  const dir = makeTemp(t);
  assert.strictEqual((await runLog(['start', '--title', 'First', '--minutes', '45'], { dir })).code, 0);
  assert.strictEqual((await runLog(['item', 'S1', '--title', 'One'], { dir })).code, 0);
  assert.strictEqual((await runLog(['finish'], { dir })).code, 0);
  const before = ['story-meta.json', 'sprint-events.json'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const argv of [['event', 'decision', 'Late'], ['item', 'S2', '--title', 'Two'], ['tests', '1', '1'], ['core'], ['met', 'AC-1'], ['finish']]) {
    const r = await runLog(argv, { dir });
    assert.strictEqual(r.code, 1, argv.join(' '));
    assert.match(r.err, /finished at .*--dir <a new folder>/);
  }
  const again = await runLog(['start', '--title', 'Second', '--minutes', '45'], { dir });
  assert.strictEqual(again.code, 1);
  assert.match(again.err, /earlier sprint; start this one with --dir/);
  assert.deepStrictEqual(['story-meta.json', 'sprint-events.json'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8')), before);
  assert.strictEqual((await runLog(['sync'], { dir })).code, 0);
  assert.strictEqual((await runLog(['start', '--title', 'Second', '--minutes', '45'], { dir: path.join(dir, 'sprints', 'second') })).code, 0);
});

test('sprint-log board status: Planning, In progress between stages, Polishing, Done', () => {
  const status = (extra, states = ['pending', 'pending']) => buildBoardBatch(
    { title: 'T', clock: 45, session: 's', items: [{ id: 'S1', title: 'One', stages: states.map((state, i) => ({ label: `L${i}`, state })) }], ...extra },
    [], { nowIso: '2026-12-23T10:00:00-05:00' },
  ).writes[0].data.status;
  assert.strictEqual(status({}), 'Planning');
  assert.strictEqual(status({}, ['active', 'pending']), 'In progress');
  assert.strictEqual(status({}, ['done', 'pending']), 'In progress', 'nothing active between two stages');
  assert.strictEqual(status({}, ['done', 'done']), 'In progress', 'the last bug is fixed, the sprint is not over');
  assert.strictEqual(status({ coreComplete: '2026-12-23T10:00:00-05:00' }, ['done', 'done']), 'Polishing');
  assert.strictEqual(status({ coreComplete: '2026-12-23T10:00:00-05:00', completed: '2026-12-23T10:30:00-05:00' }), 'Done');
});

test('sprint-log --stdin: text a shell would change arrives as written; bad input saves nothing', async (t) => {
  const dir = makeTemp(t);
  assert.strictEqual((await runLog(['start', '--minutes', '45', '--stdin'], { dir, stdin: '{"title": "The `items` API"}' })).code, 0);
  assert.strictEqual(readJson(dir, 'story-meta.json').title, 'The `items` API');
  const entry = { title: '/api/items returned "500"', detail: 'a `b` $HOME', 'caught-by': 'the refuter', fix: '--help', guard: 'test_x', ref: ['AC-1', '/src/a.js'] };
  const r = await runLog(['event', 'correction', '--stdin'], { dir, stdin: JSON.stringify(entry) });
  assert.strictEqual(r.code, 0, r.err);
  const { at, ...saved } = readJson(dir, 'sprint-events.json')[0];
  assert.ok(at);
  assert.deepStrictEqual(saved, { kind: 'correction', title: entry.title, detail: entry.detail, caughtBy: 'the refuter', fix: '--help', guard: 'test_x', refs: entry.ref });
  for (const [stdin, want] of [['{nope', /not valid JSON/], ['[]', /JSON object/], ['{"title":"x","at":"2026-01-01"}', /"at" is not valid/], ['{"title":"x","dir":"/tmp"}', /"dir" is not valid/], ['{"title":5}', /must be text/], ['{"detail":"x"}', /requires <kind>/]]) {
    const bad = await runLog(['event', 'decision', '--stdin'], { dir, stdin });
    assert.strictEqual(bad.code, 1, stdin);
    assert.match(bad.err, want);
  }
  assert.strictEqual(readJson(dir, 'sprint-events.json').length, 1);
  // An option's value is never read as a request for help.
  assert.strictEqual((await runLog(['event', 'decision', 'x', '--detail', '--help'], { dir })).code, 0);
  assert.strictEqual(readJson(dir, 'sprint-events.json').length, 2);
});

test('sprint-log: commands started together all land; a stale lock is taken over, a held one is refused', async (t) => {
  const dir = makeTemp(t);
  assert.strictEqual((await runLog(['start', '--title', 'Together', '--minutes', '45'], { dir })).code, 0);
  const jobs = [['tests', '3', '3'], ...[1, 2, 3, 4, 5].map((n) => ['event', 'decision', `d${n}`]), ['item', 'S1', '--title', 'One'], ['item', 'S2', '--title', 'Two']];
  const codes = await Promise.all(jobs.map((argv) => new Promise((resolve) => {
    spawn(process.execPath, [SCRIPT, ...argv, '--dir', dir], { stdio: 'ignore', windowsHide: true }).on('exit', resolve);
  })));
  assert.deepStrictEqual(codes, jobs.map(() => 0));
  const meta = readJson(dir, 'story-meta.json');
  assert.deepStrictEqual(meta.tests, { passed: 3, total: 3 });
  assert.strictEqual(meta.items.length, 2);
  assert.strictEqual(readJson(dir, 'sprint-events.json').length, 5);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['sprint-events.json', 'story-meta.json'], 'no lock or temp file left');

  const lock = path.join(dir, '.sprint-log.lock');
  fs.mkdirSync(lock);
  assert.throws(() => withLock(dir, () => 1, 60), /another sprint-log command holds/);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  assert.strictEqual(withLock(dir, () => 1, 60), 1);
});

test('sprint-log: a rename that fails keeps the target and leaves no temp file; a half-saved core adds no second event', async (t) => {
  const dir = makeTemp(t);
  const target = path.join(dir, 'story-meta.json');
  fs.mkdirSync(path.join(target, 'inside'), { recursive: true });
  assert.throws(() => writeJsonAtomic(target, { a: 1 }));
  assert.deepStrictEqual(fs.readdirSync(dir), ['story-meta.json']);
  assert.ok(fs.existsSync(path.join(target, 'inside')));

  const half = makeTemp(t);
  assert.strictEqual((await runLog(['start', '--title', 'Half', '--minutes', '45'], { dir: half })).code, 0);
  const at = '2026-12-23T10:00:00-05:00';
  fs.writeFileSync(path.join(half, 'sprint-events.json'), JSON.stringify([{ at, kind: 'milestone', title: 'Core complete' }]));
  assert.strictEqual((await runLog(['core'], { dir: half })).code, 0);
  assert.strictEqual(readJson(half, 'sprint-events.json').length, 1);
  assert.strictEqual(readJson(half, 'story-meta.json').coreComplete, at);
});

test('sprint-log hung board: one wait, then left alone, but finish and sync still try', async (t) => {
  const dir = makeTemp(t);
  const calls = path.join(makeTemp(t), 'calls.log');
  const hung = setupStubBoard(t, { body: `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(calls)}, 'x'); setTimeout(() => {}, 30000);` });
  const count = () => fs.readFileSync(calls, 'utf8').length;
  const go = (argv) => runLog(argv, { dir, env: hung.env, timeoutMs: 1500 });
  const first = await go(['start', '--title', 'Hung', '--minutes', '45']);
  assert.match(first.err, /not tried again for 2 minutes/);
  for (const argv of [['event', 'decision', 'a'], ['tests', '1', '1']]) assert.strictEqual((await go(argv)).err, '');
  assert.strictEqual(count(), 1, 'no second wait');
  assert.match((await go(['finish'])).err, /run sync once the board is back/);
  assert.strictEqual(count(), 2);
  await go(['sync']);
  assert.strictEqual(count(), 3);
});

test('parseAcs: joins wrapped lines, keeps the first text of a repeated id and names what it could not read', () => {
  const { acs, duplicates, skipped } = parseAcs([
    '- AC-1: Reject an order',
    '  over the limit',
    '  - a nested note',
    '- AC-2: Plain',
    '',
    'Prose after a blank line',
    '- AC-3 has no separator',
    '- AC-1: changed at 10:20, now in scope',
  ].join('\n'));
  assert.deepStrictEqual(acs, [{ id: 'AC-1', text: 'Reject an order over the limit' }, { id: 'AC-2', text: 'Plain' }]);
  assert.deepStrictEqual(duplicates, ['AC-1']);
  assert.deepStrictEqual(skipped, ['AC-3']);
});

test('parseAcs: reads a bold title with its text, joins an unindented wrap, and names every id it could not read', () => {
  const { acs, skipped } = parseAcs([
    '- **AC-1: Limit.** Reject an order over it',
    '- **AC-2 Totals** add up',
    '- **AC-3: Whole line in bold**',
    '- __AC-4: Name__: text',
    '- **AC-5: Wrapped.** first',
    'second',
    '',
    '### AC-6 Heading',
    '**AC-7:** a paragraph',
    '- AC-8, a comma',
    '| AC-9 | |',
    'As AC-10 says, mid-line',
  ].join('\n'));
  assert.deepStrictEqual(acs, [
    { id: 'AC-1', text: 'Limit. Reject an order over it' },
    { id: 'AC-2', text: 'Totals: add up' },
    { id: 'AC-3', text: 'Whole line in bold' },
    { id: 'AC-4', text: 'Name: text' },
    { id: 'AC-5', text: 'Wrapped. first second' },
  ]);
  assert.deepStrictEqual(skipped, ['AC-6', 'AC-7', 'AC-8', 'AC-9']);
});

test('sprint-log board: a board that gives up by itself after a slow failure is left alone too; a quick failure is not', async (t) => {
  for (const [delay, calls] of [[1300, 1], [0, 2]]) {
    const dir = makeTemp(t);
    const board = setupStubBoard(t, { body: (log) => `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(log)}, 'x'); setTimeout(() => { console.error('port in use'); process.exit(1); }, ${delay});` });
    const go = (argv) => runLog(argv, { dir, env: board.env });
    assert.match((await go(['start', '--title', 'Slow', '--minutes', '45'])).err, /port in use/);
    await go(['tests', '1', '1']);
    assert.strictEqual(fs.readFileSync(board.logFile, 'utf8').length, calls, `delay ${delay}`);
  }
});

test('sprint-log board: an older write that lands last is followed by the current record', async (t) => {
  const dir = makeTemp(t);
  const board = setupStubBoard(t, { body: (log) => `
import fs from 'node:fs';
const s = JSON.parse(fs.readFileSync(0, 'utf8')).writes[0].data;
if (s.sprint.tests && s.status !== 'Done') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
fs.appendFileSync(${JSON.stringify(log)}, s.status + '\\n');
` });
  const go = (argv) => runLog(argv, { dir, env: board.env });
  await go(['start', '--title', 'Race', '--minutes', '45']);
  const older = go(['tests', '3', '3']);
  const newer = await go(['finish']);
  assert.strictEqual(newer.err, '');
  assert.strictEqual((await older).err, '');
  assert.deepStrictEqual(fs.readFileSync(board.logFile, 'utf8').trim().split('\n'), ['Planning', 'Done', 'Planning', 'Done']);
});

test('sprint-log finish: replaces only its own half-saved milestone', async (t) => {
  for (const [kind, title, kept] of [['correction', 'Sprint finished page showed 0 tests', 2], ['milestone', 'Sprint finished early on slice 1', 2], ['milestone', 'Sprint finished: first try', 1]]) {
    const dir = makeTemp(t);
    await runLog(['start', '--title', 'F', '--minutes', '45'], { dir });
    assert.strictEqual((await runLog(['event', kind, title], { dir })).code, 0);
    assert.strictEqual((await runLog(['finish'], { dir })).code, 0);
    assert.strictEqual(readJson(dir, 'sprint-events.json').length, kept, title);
  }
});

test('sprint-log --stdin takes true for late and cut; --dir naming a file is refused in words', async (t) => {
  const dir = makeTemp(t);
  await runLog(['start', '--title', 'B', '--minutes', '45'], { dir });
  assert.strictEqual((await runLog(['event', 'decision', '--stdin'], { dir, stdin: '{"title":"x","late":true}' })).code, 0);
  assert.strictEqual(readJson(dir, 'sprint-events.json')[0].late, true);
  await runLog(['item', 'S1', '--title', 'One'], { dir });
  assert.strictEqual((await runLog(['item', 'S1', '--stdin'], { dir, stdin: '{"cut":true,"note":"no time"}' })).code, 0);
  assert.strictEqual(readJson(dir, 'story-meta.json').items[0].stages[0].state, 'skipped');
  assert.match((await runLog(['event', 'decision', '--stdin'], { dir, stdin: '{"title":"x","late":"yes"}' })).err, /must be true or false/);
  assert.match((await runLog(['core'], { dir: path.join(dir, 'story-meta.json') })).err, /is not a folder/);
});

test('sprint-log board: a change report written on the session stays there after sync and after finish', async (t) => {
  const dir = makeTemp(t);
  // Keeps documents the way the board store does: update merges the top-level fields, set replaces the document.
  const board = setupStubBoard(t, { body: (file) => `
import fs from 'node:fs';
const docs = fs.existsSync(${JSON.stringify(file)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(file)}, 'utf8')) : {};
for (const w of JSON.parse(fs.readFileSync(0, 'utf8')).writes) {
  const key = w.collection + '/' + w.id;
  if (w.op === 'update' && !docs[key]) { process.stderr.write('404 not found'); process.exit(1); }
  docs[key] = w.op === 'set' ? w.data : { ...docs[key], ...w.data };
}
fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(docs));
` });
  const go = (argv) => runLog(argv, { dir, env: board.env });
  const docs = () => JSON.parse(fs.readFileSync(board.logFile, 'utf8'));
  await go(['start', '--title', 'Report', '--minutes', '45']);
  const key = `sessions/${readJson(dir, 'story-meta.json').session}`;
  const report = { at: '2026-12-23T18:00:00-05:00', summary: 'One fix.', items: [] };
  const withReport = docs();
  withReport[key].report = report;
  fs.writeFileSync(board.logFile, JSON.stringify(withReport));
  for (const argv of [['sync'], ['finish', '--now', 'Shipped'], ['sync']]) {
    const r = await go(argv);
    assert.strictEqual(r.code, 0, r.err);
    assert.strictEqual(r.err, '');
    assert.deepStrictEqual(docs()[key].report, report, argv[0]);
  }
  assert.strictEqual(docs()[key].status, 'Done', 'the later writes did land');
});
