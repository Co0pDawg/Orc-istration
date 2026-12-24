import { test } from 'node:test';
import { isolateHome } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PR_LIMIT, contractProblems, methodNames, renderReport, run } from '../orchestration/change-report.mjs';

isolateHome();

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO, 'orchestration', 'change-report.mjs');

// No config.json here, so a test that sets up no board can never reach the user's.
const NO_BOARD = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-report-data-'));
process.env.ORC_DATA_DIR = NO_BOARD;
process.on('exit', () => fs.rmSync(NO_BOARD, { recursive: true, force: true }));

function makeTemp(t, prefix = 'orc-report-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// Commits exactly these files (null deletes one), line endings as written, and returns the sha.
function commit(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    if (content === null) fs.rmSync(file);
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'change');
  return git(dir, 'rev-parse', 'HEAD');
}

const lf = (...lines) => `${lines.join('\n')}\n`;
const crlf = (...lines) => `${lines.join('\r\n')}\r\n`;

// A shop with one fix between two commits: a CRLF file, awkward file names, a deleted file and a test.
function shopRepo(t) {
  const dir = makeTemp(t);
  git(dir, 'init', '-q');
  for (const [k, v] of [['core.autocrlf', 'false'], ['commit.gpgsign', 'false'], ['user.name', 'Test'], ['user.email', 'test@example.com']]) git(dir, 'config', k, v);
  const base = commit(dir, {
    'src/cart.js': crlf('export function total(cart) {', '  let sum = 0;', '  for (const line of cart) sum += line.price;', '  return sum;', '}'),
    'src/old.js': lf('export const legacy = true;', 'export const unused = 1;'),
    '.gitattributes': '* -text\n',
  });
  const head = commit(dir, {
    'src/cart.js': crlf('// Prices are per unit.', 'export function total(cart) {', '  let sum = 0;', '  for (const line of cart) sum += line.price * line.qty;', '  return sum;', '}'),
    'src/old.js': null,
    'docs/a b.txt': lf('one', 'two', 'three'),
    '-flag.txt': lf('dash'),
    'no newline.txt': 'only line',
    'tests/cart.test.js': lf("test('total counts the quantity', () => {});"),
  });
  return { dir, base, head };
}

const FIX = {
  title: 'Cart total ignored the quantity',
  ids: ['SHOP-1'],
  risk: 'high',
  why: 'It decides what a customer pays',
  happened: 'total() added each price once, whatever the quantity',
  change: 'total() multiplies each price by its quantity',
  code: [{
    file: 'src/cart.js',
    lines: '2-5',
    method: 'total()',
    before: '  let sum = 0;\n  for (const line of cart) sum += line.price;',
    after: 'export function total(cart) {\n...\n\n  for (const line of cart) sum += line.price * line.qty;\n  return sum;',
  }],
  tests: ['total counts the quantity'],
  open: 'Discounts are not covered',
};

const reportFor = ({ head, base }, item = {}, extra = {}) => ({
  at: '2026-12-23T18:00:00-05:00',
  commit: head,
  base,
  summary: 'Fixes the cart total.',
  items: [{ ...FIX, ...item }],
  ...extra,
});

async function runReport(t, report, args = [], options = {}) {
  const file = path.join(makeTemp(t), 'report.json');
  fs.writeFileSync(file, typeof report === 'string' || Buffer.isBuffer(report) ? report : JSON.stringify(report));
  const out = [];
  const err = [];
  const code = await run([file, ...args], { cwd: NO_BOARD, env: { ...process.env }, ...options, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err };
}

test('change-report contract: each broken field is named with its path, and nothing is printed', async (t) => {
  const ok = reportFor({ head: 'abcdef1', base: '1234567' });
  assert.deepStrictEqual(contractProblems(ok), []);
  const item = (change) => ({ ...ok, items: [ok.items[0], { ...FIX, ...change }] });
  const code = (change) => item({ code: [{ ...FIX.code[0], ...change }] });
  const without = (obj, key) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));
  const cases = [
    [[], 'the report must be a JSON object'],
    [{ ...ok, at: '2026-12-23T18:00:00' }, 'at: must be an ISO time'],
    [without(ok, 'commit'), 'commit: is required here'],
    [without(ok, 'base'), 'base: is required here'],
    [{ ...ok, commit: 'main' }, 'commit: must be a commit sha'],
    [{ ...ok, commit: 5 }, 'commit: must be a commit sha'],
    ...['abc123', 'a'.repeat(41)].flatMap((sha) => ['commit', 'base'].map((key) => [{ ...ok, [key]: sha }, `${key}: must be a commit sha of 7 to 40 hex characters`])),
    [{ ...ok, base: '--all' }, 'base: must be a commit sha'],
    [{ ...ok, summary: ' ' }, 'summary: must be non-empty text'],
    [{ ...ok, checked: 'all' }, 'checked: must be a list of texts'],
    [{ ...ok, notRun: ['x', ''] }, 'notRun[1]: must be non-empty text'],
    [{ ...ok, notrun: ['the load test'] }, 'notrun: is not a key of the contract'],
    [{ ...ok, items: [] }, 'items: must be a list with at least one entry'],
    [{ ...ok, items: [ok.items[0], 'x'] }, 'items[1]: must be an object'],
    ...['title', 'why', 'happened', 'change'].map((key) => [item({ [key]: undefined }), `items[1].${key}: must be non-empty text`]),
    [item({ risk: 'HIGH' }), 'items[1].risk: must be high, medium, low'],
    [item({ ids: 'SHOP-1' }), 'items[1].ids: must be a list of texts'],
    [item({ tests: [3] }), 'items[1].tests[0]: must be non-empty text'],
    [item({ tests: ['a\nb'] }), 'items[1].tests[0]: must be one line'],
    [item({ open: '' }), 'items[1].open: must be non-empty text'],
    [item({ opened: 'x' }), 'items[1].opened: is not a key'],
    [item({ code: [] }), 'items[1].code: must be a list with at least one entry'],
    [item({ code: [null] }), 'items[1].code[0]: must be an object'],
    ...['/etc/x', 'C:/x', 'c:x', 'a\\b', '../x', 'a/../b', './a', 'a//b', 'a/', 'a\nb', '', undefined].map((file) => [code({ file }), 'items[1].code[0].file: must be a path inside the repo']),
    ...['0', '5-2', '1-', 'a', '1–2', 12, undefined].map((lines) => [code({ lines }), 'items[1].code[0].lines: must be a line or a range']),
    [code({ method: 1 }), 'items[1].code[0].method: must be non-empty text'],
    ...['()', '`...`', '42'].map((method) => [code({ method }), 'items[1].code[0].method: must name a method']),
    [code({ after: '...\n \n' }), 'items[1].code[0].after: must hold at least one line of code'],
    [code({ before: 4 }), 'items[1].code[0].before: must hold at least one line of code'],
    [code({ note: 'x' }), 'items[1].code[0].note: is not a key'],
  ];
  for (const [report, want] of cases) {
    const found = contractProblems(JSON.parse(JSON.stringify(report)));
    assert.strictEqual(found.length, 1, `${want}: ${JSON.stringify(found)}`);
    assert.ok(found[0].startsWith(want), `${found[0]} should start with ${want}`);
  }
  for (const sha of ['a'.repeat(7), 'A'.repeat(40)]) assert.deepStrictEqual(contractProblems({ ...ok, commit: sha, base: sha }), []);
  // A name that only looks like a step up is a file name.
  assert.deepStrictEqual(contractProblems(code({ file: 'a..b/..c' })), []);

  const doc = fs.readFileSync(path.join(REPO, 'orchestration', 'change-report.md'), 'utf8');
  assert.deepStrictEqual(contractProblems(JSON.parse(/```json\r?\n([^]*?)```/.exec(doc)[1])), [], 'the example in change-report.md');

  const many = await runReport(t, { ...ok, at: 'now', summary: '', items: [{ ...FIX, risk: 'none' }] });
  assert.strictEqual(many.code, 1);
  assert.strictEqual(many.out, '');
  assert.deepStrictEqual(many.err.map((line) => line.split(':')[0]), ['at', 'summary', 'items[0].risk']);
});

test('change-report git check: a true report passes, for CRLF and LF, short shas, odd names, a deleted file and a subfolder', async (t) => {
  const repo = shopRepo(t);
  const entries = [
    ...FIX.code,
    { file: 'src/cart.js', lines: '1' },
    { file: 'docs/a b.txt', lines: '2-3', after: 'two\nthree' },
    { file: '-flag.txt', lines: '1', after: 'dash' },
    { file: 'no newline.txt', lines: '1', after: 'only line' },
    { file: 'src/old.js', lines: '1-2', method: 'legacy', before: 'export const legacy = true;\r\nexport const unused = 1;' },
    { file: 'src/cart.js', lines: '4-5', method: 'Cart.total(cart)' },
  ];
  const r = await runReport(t, reportFor(repo, { code: entries }), ['--repo', repo.dir]);
  assert.deepStrictEqual(r.err, []);
  assert.strictEqual(r.code, 0);

  // Short shas, --repo left out, and a folder inside the repository.
  const report = reportFor({ head: repo.head.slice(0, 8), base: repo.base.slice(0, 7) }, { code: [{ file: 'src/cart.js', lines: '4-6', after: '  for (const line of cart) sum += line.price * line.qty;\n...\n}' }] });
  const inside = await runReport(t, report, [], { cwd: path.join(repo.dir, 'docs') });
  assert.deepStrictEqual(inside.err, []);

  // The commit is what counts, not the files on disk.
  fs.writeFileSync(path.join(repo.dir, 'src', 'cart.js'), 'changed since\n');
  assert.strictEqual((await runReport(t, reportFor(repo), ['--repo', repo.dir])).code, 0);

  // Windows PowerShell writes UTF-16.
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(JSON.stringify(reportFor(repo)), 'utf16le')]);
  assert.strictEqual((await runReport(t, utf16, ['--repo', repo.dir])).code, 0);
});

test('change-report git check: code, lines, files, tests and commits that are not real are each refused', async (t) => {
  const repo = shopRepo(t);
  const code = (change) => ({ code: [{ ...FIX.code[0], ...change }] });
  const old = { method: undefined, file: 'src/old.js', lines: '1-2', before: 'export const legacy = true;', after: undefined };
  const cases = [
    ['a range past the end', code({ lines: '2-7' }), /^items\[0\]\.code\[0\]\.lines: 2-7 is outside src\/cart\.js, which has 6 lines at commit/],
    ['a range that misses the code', code({ lines: '1-3' }), /^items\[0\]\.code\[0\]\.after: "for \(const line of cart\).*is not in lines 1-3 of src\/cart\.js at commit/],
    ['a changed line', code({ after: '  return total;' }), /\.after: "return total;" is not in lines 2-5/],
    ['lines out of order', code({ after: '  return sum;\n  let sum = 0;' }), /\.after: "let sum = 0;" is not in .*or not in this order/],
    ['one line given twice', code({ after: '  return sum;\n  return sum;' }), /\.after: "return sum;"/],
    ['part of a line', code({ after: 'return' }), /\.after: "return" is not in/],
    ['new code given as before', code({ before: '  for (const line of cart) sum += line.price * line.qty;' }), /\.before: .* is not in src\/cart\.js at base/],
    ['before lines out of order', code({ before: '  return sum;\n  let sum = 0;' }), /\.before: "let sum = 0;"/],
    ['a method that is not there', code({ method: 'Cart.checkout()' }), /^items\[0\]\.code\[0\]\.method: "checkout" is nowhere in src\/cart\.js at commit/],
    ['a method that is only part of a longer word', code({ method: 'tot()' }), /\.method: "tot" is nowhere in src\/cart\.js/],
    ['a method in another case', code({ method: 'Total()' }), /\.method: "Total" is nowhere/],
    ['a method not in the deleted file', code({ ...old, method: 'total()' }), /\.method: "total" is nowhere in src\/old\.js at base/],
    ['before of a file new since base', code({ method: undefined, file: 'docs/a b.txt', lines: '1', before: 'one', after: 'one' }), /\.before: docs\/a b\.txt is not a file at base/],
    ['a file that never existed', code({ file: 'src/gone.js', before: undefined }), /\.file: src\/gone\.js is not a file at commit/],
    ['a folder', code({ file: 'src', before: undefined }), /\.file: src is not a file at commit/],
    ['a deleted file with after', code({ ...old, after: 'export const legacy = true;' }), /\.file: src\/old\.js is not a file at commit .*give "before" only/],
    ['a deleted file with no code', code({ ...old, before: undefined }), /\.file: src\/old\.js is not a file at commit/],
    ['a deleted file, range past its end', code({ ...old, lines: '1-3' }), /\.lines: 1-3 is outside src\/old\.js, which has 2 lines at base/],
    ['a deleted file, code outside the range', code({ ...old, lines: '2' }), /\.before: "export const legacy = true;" is not in line 2 of src\/old\.js at base/],
    ['a test that is not there', { tests: [FIX.tests[0], 'total.*quantity'] }, /^items\[0\]\.tests\[1\]: "total\.\*quantity" is nowhere in commit/],
  ];
  for (const [name, change, want] of cases) {
    const r = await runReport(t, reportFor(repo, change), ['--repo', repo.dir]);
    assert.strictEqual(r.code, 1, name);
    assert.strictEqual(r.out, '', name);
    assert.strictEqual(r.err.length, 1, `${name}: ${r.err.join(' | ')}`);
    assert.match(r.err[0], want, name);
  }

  for (const [name, change, want] of [
    ['one commit against itself', { base: repo.head }, /^base: .* is the same commit as "commit", so nothing changed between them$/],
    ['the two swapped', { base: repo.head, head: repo.base }, /^base: .* comes after commit .*: the two are swapped$/],
    ['a commit on another line of history', { base: git(repo.dir, 'commit-tree', '-m', 'aside', `${repo.base}^{tree}`) }, /^base: .* is not an ancestor of commit /],
  ]) {
    const r = await runReport(t, reportFor({ ...repo, ...change }), ['--repo', repo.dir]);
    assert.strictEqual(r.code, 1, name);
    assert.strictEqual(r.err.length, 1, name);
    assert.match(r.err[0], want, name);
  }

  const wrong = await runReport(t, reportFor({ head: 'deadbeef', base: 'cafecafe' }), ['--repo', repo.dir]);
  assert.strictEqual(wrong.code, 1);
  assert.deepStrictEqual(wrong.err.map((e) => e.split(' ', 2).join(' ')), ['commit: deadbeef', 'base: cafecafe']);
  // A branch whose name looks like a sha does not stand in for the commit.
  git(repo.dir, 'branch', 'deadbeef');
  assert.match((await runReport(t, reportFor({ ...repo, head: 'deadbeef' }), ['--repo', repo.dir])).err[0], /^commit: deadbeef is not a commit/);

  const both = await runReport(t, reportFor(repo, { ...code({ lines: '9' }), tests: ['no such test'] }), ['--repo', repo.dir]);
  assert.strictEqual(both.err.length, 2, 'every problem is listed');
  const plainDir = await runReport(t, reportFor(repo), ['--repo', makeTemp(t)]);
  assert.strictEqual(plainDir.code, 1);
  assert.match(plainDir.err[0], /is not a git repository/);
});

test('change-report git check: the lines shown must be lines that changed', async (t) => {
  const { dir } = shopRepo(t);
  const n = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`);
  const base = commit(dir, {
    'a[1].txt': lf(...n(1, 20)),
    'a1.txt': lf('the file a glob would find'),
    'win.txt': crlf(...n(1, 6)),
    'same.txt': lf('same'),
    'top.txt': lf(...n(1, 4)),
    'end.txt': lf(...n(1, 4)),
    'indent.py': lf('if x:', '  a()', 'b()'),
    'was.txt': lf(...n(1, 9)),
    'calls.js': lf('gone();', 'stays();', 'x'),
    'zero.dat': lf('a\0', 'b'),
    'cr.txt': lf('x', 'two', 'three'),
    'grown.txt': lf('one'),
    'blank.txt': lf('one', 'three'),
    'twice.txt': lf('two', 'a', 'z', 'a', 'one'),
  });
  // Line 5 changed, line 11 deleted (so the gap is between 10 and 11), two lines added after 16 (now 16 and 17).
  const head = commit(dir, {
    'a[1].txt': lf(...n(1, 4), 'changed 5', ...n(6, 10), ...n(12, 16), 'added a', 'added b', ...n(17, 20)),
    'win.txt': crlf(...n(1, 2), 'changed 3', ...n(4, 6)),
    'top.txt': lf(...n(2, 4)),
    'end.txt': lf(...n(1, 3)),
    'indent.py': lf('if x:', '  a()', '  b()'),
    'was.txt': null,
    'now.txt': lf(...n(1, 9)),
    'calls.js': lf('stays();', 'added();', 'x'),
    'zero.dat': lf('a\0', 'c'),
    'cr.txt': lf('x\r@@ -1 +1,999 @@', 'two', 'three'),
    'grown.txt': lf('one', 'two'),
    'blank.txt': lf('one', '', 'three'),
    'twice.txt': lf('two', 'a', 'one', 'two', 'a', 'one'),
    'tests/more.txt': lf("test('-e dash first')", "test('total_counts_all')"),
  });
  const check = (entry, more = {}) => runReport(t, reportFor({ base, head }, { code: [entry], tests: undefined, ...more }), ['--repo', dir]);
  const passes = async (file, lines, more) => assert.deepStrictEqual((await check({ file, lines, ...more })).err, [], `${file}:${lines}`);
  const unchanged = async (file, lines) => {
    const r = await check({ file, lines });
    assert.strictEqual(r.code, 1, `${file}:${lines}`);
    assert.deepStrictEqual(r.err, [`items[0].code[0].lines: line${lines.includes('-') ? 's' : ''} ${lines} of ${file} did not change between ${base} and ${head}`]);
  };
  // A reader's own git settings must not change what counts.
  for (const [k, v] of [['diff.external', 'no-such-program'], ['color.ui', 'always'], ['color.diff', 'always'], ['diff.noprefix', 'true'], ['diff.renames', 'copies'], ['diff.interHunkContext', '50'], ['diff.context', '9'], ['diff.x.textconv', 'no-such-program'], ['diff.x.command', 'no-such-program'], ['diff.algorithm', 'patience']]) git(dir, 'config', k, v);
  fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), '* diff=x\nwin.txt -diff\n');

  for (const lines of ['5', '1-5', '5-7', '10', '11', '9-12', '16', '17-20', '1-21']) await passes('a[1].txt', lines);
  for (const lines of ['1-4', '4', '6-9', '12-15', '18-21']) await unchanged('a[1].txt', lines);
  await passes('win.txt', '3', { before: 'line 3', after: 'changed 3' });
  await unchanged('win.txt', '4-6');
  await passes('top.txt', '1');
  await unchanged('top.txt', '2-3');
  await passes('end.txt', '3');
  await unchanged('end.txt', '1-2');
  // Trimmed, an indentation fix looks the same before and after.
  await passes('indent.py', '3', { before: 'b()', after: 'b()' });
  // A renamed file is new under its new name.
  await passes('now.txt', '7', { after: 'line 7' });
  // A NUL byte makes git call a file binary; a lone CR inside a line is not the start of one.
  await passes('zero.dat', '2');
  await unchanged('zero.dat', '1');
  await passes('cr.txt', '1');
  await unchanged('cr.txt', '3');

  // The code shown must hold a changed line, not only the range; where a change has none on that side, any will do.
  const shows = async (file, lines, code, want) => {
    const r = await check({ file, lines, ...code });
    assert.deepStrictEqual(r.err, want ? [`items[0].code[0].${want}: shows no line that changed between ${base} and ${head}`] : [], `${file}:${lines} ${JSON.stringify(code)}`);
  };
  await shows('a[1].txt', '4-7', { after: 'line 4\n...\nline 7' }, 'after');
  await shows('a[1].txt', '4-7', { after: 'line 4\n...\n  changed 5' });
  await shows('a[1].txt', '1-21', { after: 'line 4\nline 6' }, 'after');
  await shows('a[1].txt', '9-12', { after: 'line 10\nline 12' }); // only deletes there
  await shows('a[1].txt', '9-17', { after: 'line 10\nline 12' }, 'after'); // and here it adds too
  await shows('a[1].txt', '5', { before: 'line 4\nline 6' }, 'before');
  await shows('a[1].txt', '5', { before: 'line 4\nline 5' });
  await shows('a[1].txt', '5', { before: 'line 11' }); // deleted elsewhere in the file
  await shows('grown.txt', '2', { before: 'one', after: 'two' }); // only adds
  await shows('grown.txt', '1-2', { after: 'one' }, 'after');
  await shows('blank.txt', '1-3', { after: 'one\nthree' }); // adds only an empty line, which cannot be shown
  // Lines 3-4 were added; the same text on lines 1 and 6 was there before, and the range cuts off the added copy.
  await shows('twice.txt', '1-3', { after: 'two' }, 'after');
  await shows('twice.txt', '4-6', { after: 'one' }, 'after');
  const same = await check({ file: 'same.txt', lines: '1', before: 'same', after: 'same' });
  assert.deepStrictEqual(same.err, [`items[0].code[0].file: same.txt did not change between ${base} and ${head}`]);

  // Every called name counts, and one that was removed is in the file at base; only "before" says it is old code.
  const method = (name, more) => check({ file: 'calls.js', lines: '1-2', method: name, ...more });
  assert.deepStrictEqual((await method('stays() and added()')).err, []);
  assert.deepStrictEqual((await method('gone()', { before: 'gone();' })).err, []);
  assert.match((await method('gone()')).err.join('\n'), /^items\[0\]\.code\[0\]\.method: "gone" is nowhere in calls\.js at commit \w+$/);
  for (const name of ['madeup() and stays()', 'stays() and madeup()']) assert.match((await method(name)).err.join('\n'), /^\S+\.method: "madeup" is nowhere in calls\.js at commit \w+$/, name);
  assert.match((await method('madeup(), stays()', { before: 'gone();' })).err.join('\n'), /^\S+\.method: "madeup" is nowhere in calls\.js at commit \w+ or at base \w+$/);

  // Test names: whole words, also one that looks like an option.
  const entry = { file: 'now.txt', lines: '1' };
  assert.deepStrictEqual((await check(entry, { tests: ['-e dash first', 'total_counts_all'] })).err, []);
  assert.match((await check(entry, { tests: ['total_counts'] })).err.join('\n'), /^items\[0\]\.tests\[0\]: "total_counts" is nowhere/);

  // A name git would read as a pathspec; Windows cannot check it out, so it is written straight into a tree.
  const blob = git(dir, 'rev-parse', `${head}:same.txt`);
  const tree = execFileSync('git', ['-C', dir, 'mktree'], { input: `100644 blob ${blob}\t:(glob)*.txt\n`, encoding: 'utf8' }).trim();
  const odd = git(dir, 'commit-tree', '-p', head, '-m', 'odd', tree);
  assert.deepStrictEqual((await runReport(t, reportFor({ base: head, head: odd }, { code: [{ file: ':(glob)*.txt', lines: '1', after: 'same' }], tests: undefined }), ['--repo', dir])).err, []);
});

test('change-report git check: neither git settings nor the environment change what is compared, and a cut history is named', async (t) => {
  const { dir, base, head } = shopRepo(t);
  const other = shopRepo(t).dir;
  commit(other, { 'x.txt': 'x' });
  const folder = makeTemp(t);
  const file = (name, code) => {
    const target = path.join(folder, name);
    fs.writeFileSync(target, JSON.stringify(reportFor({ base, head }, { code: [code] })));
    return target;
  };
  const good = file('good.json', FIX.code[0]);
  const bad = file('bad.json', { file: 'src/cart.js', lines: '2-3' });
  const go = (report, repo, env = {}) => spawnSync(process.execPath, [SCRIPT, report, '--repo', repo], { encoding: 'utf8', env: { ...process.env, ORC_DATA_DIR: NO_BOARD, ...env } });
  git(dir, 'config', 'diff.relative', 'true');
  assert.strictEqual(go(good, path.join(dir, 'docs')).stderr, '');
  assert.match(go(good, path.join(dir, 'docs')).stdout, /`tests\/cart\.test\.js`/, 'the list of files is not cut to the folder');

  const gitDir = path.join(other, '.git');
  for (const env of [{ GIT_DIFF_OPTS: '--unified=10' }, { GIT_DIFF_OPTS: '-u10' }, { GIT_LITERAL_PATHSPECS: '1' }, { GIT_GLOB_PATHSPECS: '1' }, { GIT_ICASE_PATHSPECS: '1' }, { GIT_EXTERNAL_DIFF: 'no-such-program' }, { GIT_DIR: gitDir }, { GIT_DIR: gitDir, GIT_WORK_TREE: other }, { GIT_WORK_TREE: other }, { GIT_INDEX_FILE: path.join(folder, 'none') }, { GIT_DIR: path.join(dir, '.git'), GIT_COMMON_DIR: gitDir }]) {
    const name = JSON.stringify(env);
    const g = go(good, dir, env);
    assert.strictEqual(g.status, 0, `${name}: ${g.stderr}`);
    const b = go(bad, dir, env);
    assert.strictEqual(b.status, 1, name);
    assert.match(b.stderr, /lines 2-3 of src\/cart\.js did not change/, name);
  }

  // Both commits are there, but not the history between them.
  const last = commit(dir, { 'late.txt': 'late\n' });
  const shallow = path.join(makeTemp(t), 'clone');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${dir.replace(/\\/g, '/').replace(/^(?!\/)/, '/')}`, shallow], { stdio: 'pipe' });
  git(shallow, 'fetch', '-q', '--depth', '1', 'origin', base);
  const cut = await runReport(t, reportFor({ base, head: last }, { code: [{ file: 'late.txt', lines: '1' }] }), ['--repo', shallow]);
  assert.strictEqual(cut.code, 1);
  assert.match(cut.err.join('\n'), /^base: .* cannot be placed before commit .*: the history of this clone is cut short; run git fetch --unshallow$/);
});

test('change-report lists the changed files no item names, at the end', async (t) => {
  const repo = shopRepo(t);
  git(repo.dir, 'mv', 'docs/a b.txt', 'docs/moved.txt');
  git(repo.dir, 'commit', '-q', '-m', 'move');
  const moved = git(repo.dir, 'rev-parse', 'HEAD');
  const report = (r, code) => reportFor(r, code ? { code } : {}, { notRun: ['the load test'] });
  const chat = await runReport(t, report(repo), ['--repo', repo.dir]);
  assert.deepStrictEqual(chat.err, []);
  assert.ok(chat.out.endsWith('### Not run\n\n- the load test\n\n### Changed but not described\n\n- `-flag.txt`\n- `docs/a b.txt`\n- `no newline.txt`\n- `src/old.js`\n- `tests/cart.test.js`'), chat.out);
  const pr = await runReport(t, report(repo), ['--repo', repo.dir, '--format', 'pr']);
  assert.ok(pr.out.endsWith('### Changed but not described\n\n`-flag.txt`, `docs/a b.txt`, `no newline.txt`, `src/old.js`, `tests/cart.test.js`'), pr.out);

  // A renamed file goes by its new name, and nothing is printed when every file is named.
  const rename = { base: repo.head, head: moved };
  git(repo.dir, 'config', 'diff.renames', 'false');
  const other = commit(repo.dir, { 'src/cart.js': 'export const total = 0;\n' });
  assert.match((await runReport(t, report({ base: repo.head, head: other }, [{ file: 'src/cart.js', lines: '1' }]), ['--repo', repo.dir])).out, /not described\n\n- `docs\/moved\.txt`$/);
  assert.doesNotMatch((await runReport(t, report(rename, [{ file: 'docs/moved.txt', lines: '1' }]), ['--repo', repo.dir])).out, /not described/);

  const files = (count) => Array.from({ length: count }, (_, i) => `f${i + 1}.js`);
  const lines = (format, count) => renderReport(page([item('A', 'high')]), format, files(count)).split('### Changed but not described\n\n')[1];
  assert.strictEqual(lines('chat', 30), files(30).map((f) => `- \`${f}\``).join('\n'));
  assert.strictEqual(lines('chat', 33), `${files(30).map((f) => `- \`${f}\``).join('\n')}\n- and 3 more`);
  assert.strictEqual(lines('pr', 8), files(8).map((f) => `\`${f}\``).join(', '));
  assert.strictEqual(lines('pr', 20), `${files(8).map((f) => `\`${f}\``).join(', ')} and 12 more`);
  // It is kept when the rest is cut, and counts towards the limit.
  const long = page([item('A', 'high', { code: [{ file: 'a', lines: '1', after: 'x'.repeat(3000) }] })]);
  const cut = renderReport(long, 'pr', ['y'.repeat(200)]);
  assert.match(cut, /not described\n\n`y{200}`$/);
  assert.doesNotMatch(cut, /xxx/);
  assert.throws(() => renderReport(page([item('A', 'high')]), 'pr', ['y'.repeat(3200)]), /the limit is 3200/);
});

test('change-report method names: every called one, not a parameter, a type argument or a return type', () => {
  for (const [method, want] of [
    ['save()', 'save'], ['Cart.total()', 'total'], ['Cart#total', 'total'], ['ns::fn<T>(a, b)', 'fn'], ['submit_row', 'submit_row'], ['Cart.total() and save(x)', 'total save'], ['`x`', 'x'],
    ['save(a, make(b))', 'save'], ['fn<Map<K, V>>(cb: (x) => void): Promise<void>', 'fn'], ['def load(self) -> int', 'load'], ['(c *Cart) Total()', 'Total'],
    ['add2()', 'add2'], ['gr\u00f6\u00dfe()', 'gr\u00f6\u00dfe'], ['(save)', 'save'], ['<T>() 7', 'T'], ['() 42', ''],
    ['a?() and b()', 'a b'], ['a!() and b()', 'a b'], ['a::<T>() and b()', 'a b'], ['a[T]() and b()', 'a b'], ['a?.() and b()', 'a b'], ['xs[i()].a() and b()', 'a b'], ['$total()', '$total'], ['$x->save()', 'save'],
  ]) assert.strictEqual(methodNames(method).join(' '), want, method);
});

const item = (title, risk, more = {}) => ({ title, risk, why: `why ${title}`, happened: `happened ${title}`, change: `change ${title}`, code: [{ file: 'src/a.js', lines: '1-2', method: 'save()', before: `old ${title}`, after: `new ${title}` }], ...more });
const page = (items, more = {}) => ({ at: '2026-12-23T18:00:00-05:00', commit: 'abcdef1', base: '1234567', summary: 'Three changes.', items, ...more });

test('change-report chat format: everything, high to low in the order given', () => {
  const text = renderReport(page([
    item('L1', 'low'),
    item('H1', 'high', { ids: ['OPS-1', 'OPS-2'], tests: ['test_one', 'a `b`'], open: 'load is untested' }),
    item('M1', 'medium'),
    item('H2', 'high'),
  ], { commit: 'abcdef1'.padEnd(40, '0'), base: '1234567'.padEnd(40, '0'), checked: ['unit tests: 12 of 12 pass'], notRun: ['the browser test'] }));
  assert.deepStrictEqual(text.match(/^###.*$/gm), ['### 1. H1: HIGH RISK (OPS-1, OPS-2)', '### 2. H2: HIGH RISK', '### 3. M1: MEDIUM RISK', '### 4. L1: LOW RISK', '### Checked', '### Not run']);
  assert.ok(text.startsWith([
    'Three changes.', 'commit abcdef1 compared with 1234567', '### 1. H1: HIGH RISK (OPS-1, OPS-2)', '**Why this risk:** why H1', '**What happened:** happened H1', '**The change:** change H1',
    '`src/a.js:1-2` in `save()`', 'Before:', '```\nold H1\n```', 'After:', '```\nnew H1\n```',
    '**Tests:** `test_one`, `` a `b` ``', '**Still open:** load is untested', '### 2. H2',
  ].join('\n\n')), text);
  assert.ok(text.endsWith('### Checked\n\n- unit tests: 12 of 12 pass\n\n### Not run\n\n- the browser test'), text);
});

test('change-report pr format: compact, then cut in a fixed order to 3200 characters, and refused when it cannot fit', async (t) => {
  const items = (codeSize, changeSize, openSize = 10) => [
    item('Low', 'low', { change: `lowchange ${'c'.repeat(changeSize)}`, open: 'low is open' }),
    item('High', 'high', { code: [{ file: 'src/a.js', lines: '1', before: 'OLDCODE', after: `NEWCODE${'x'.repeat(codeSize)}` }], open: 'o'.repeat(openSize) }),
    item('Mid', 'medium', { code: [{ file: 'src/b.js', lines: '3', after: 'MIDCODE' }], open: 'mid is open' }),
  ];
  const render = (...sizes) => renderReport(page(items(...sizes), { checked: ['the unit tests'], notRun: ['the load test'] }), 'pr');
  const full = render(10, 10);
  assert.ok(full.startsWith('Three changes.\n\ncommit abcdef1 compared with 1234567\n\n### 1.'), full);
  assert.deepStrictEqual(full.match(/^(###|-).*$/gm), [
    '### 1. High: HIGH RISK', '### 2. Mid: MEDIUM RISK',
    '- **3. Low: LOW RISK** lowchange cccccccccc `src/a.js:1-2` in `save()` **Still open:** low is open',
    '### Checked', '- the unit tests', '### Not run', '- the load test',
  ]);
  assert.match(full, /After:\n\n```\nNEWCODEx+\n```/);
  assert.doesNotMatch(full, /OLDCODE|MIDCODE/);
  const removed = renderReport(page([item('Gone', 'high', { code: [{ file: 'src/a.js', lines: '1', before: 'GUARD' }] })]), 'pr');
  assert.match(removed, /Before:\n\n```\nGUARD\n```/, 'a removed guard still shows');

  // What may never go, at every length.
  const kept = (text) => {
    assert.ok(text.length + 1 <= PR_LIMIT, `${text.length}`);
    for (const want of [/### 1\. High: HIGH RISK/, /change High/, /`src\/a\.js:1`/, /\*\*Still open:\*\* o{10}/, /mid is open/, /3\. Low: LOW RISK/, /low is open/, /### Not run\n\n- the load test/]) assert.match(text, want);
  };
  // The newline after the text counts: the last size that keeps the code fills the limit exactly.
  const room = PR_LIMIT - 1 - full.length + 10;
  const exact = render(room, 10);
  assert.strictEqual(exact.length + 1, PR_LIMIT);
  assert.match(exact, /NEWCODE/);
  const noCode = render(room + 1, 10);
  assert.doesNotMatch(noCode, /NEWCODE|After:/);
  assert.match(noCode, /lowchange/);
  const titles = render(10, 3900);
  assert.doesNotMatch(titles, /NEWCODE|lowchange/);
  for (const text of [full, exact, noCode, titles]) kept(text);

  assert.throws(() => render(10, 10, 3900), /pr text is 4\d\d\d characters .* the limit is 3200/);

  // Too long is found before anything is printed or written to the board.
  const repo = shopRepo(t);
  const board = stubBoard(t, RECORDING);
  const r = await runReport(t, reportFor(repo, { open: 'o'.repeat(4000) }), ['--repo', repo.dir, '--format', 'pr', '--session', 's1'], { env: board.env });
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out, '');
  assert.match(r.err[0], /the limit is 3200/);
  assert.ok(!fs.existsSync(board.log));
});

test('change-report text cannot act as markdown or HTML, close an issue or notify anyone', () => {
  const nasty = 'a <img src=x> **b** _c_ [d](e) `f` | ~~g~~ &lt; @octocat (@org/team) x@y.example fixes #12 org/repo#7 https://example.com/issues/3 $h$ 2 > 1';
  const shown = 'a &lt;img src=x> \\*\\*b\\*\\* \\_c\\_ \\[d\\](e) \\`f\\` \\| \\~\\~g\\~\\~ &amp;lt; `@octocat` `(@org/team)` `x@y.example` fixes `#12` `org/repo#7` `https://example.com/issues/3` \\$h\\$ 2 > 1';
  const evil = item(nasty, 'high', { ids: ['#12'], why: nasty, happened: nasty, change: nasty, open: nasty, tests: ['@octocat'], code: [{ file: 'src/@me `x`.js', lines: '1', method: 'f(`@me`)', after: '```\n@octocat <b>\n````\n\u001b[31m\u202e' }] });
  const report = page([evil, { ...evil, risk: 'low' }], { summary: nasty, checked: [nasty], notRun: [nasty] });
  for (const format of ['chat', 'pr']) {
    const text = renderReport(report, format);
    assert.strictEqual(text.split('\n')[0], shown);
    // The fence is longer than any run of backticks in the code, which stays as it is but for control characters.
    assert.ok(text.includes('`````\n```\n@octocat <b>\n````\n?[31m?\n`````'), text);
    assert.ok(text.includes('``src/@me `x`.js:1`` in ``f(`@me`)``'), text);
    // Outside code no mention, issue, link, tag or emphasis is left.
    const prose = text.replace(/^`````$[^]*?^`````$/gm, '').replace(/(?<![\\`])(`+)(?!`)[^]*?[^`]\1(?!`)/g, '').replace(/\\./g, '');
    assert.doesNotMatch(prose, /@|#\d|:\/\/|<|`|_|\[/, prose);
  }

  // At the start of a line or list item, and across lines.
  for (const [text, want] of [['# head', '\\# head'], ['- item', '\\- item'], ['+ item', '\\+ item'], ['> quote', '\\> quote'], ['1. one', '1\\. one'], ['2) two', '2\\) two'], ['---', '\\---'], ['===', '\\==='], ['1.5 times', '1.5 times'], ['one\n\n# two\r\n- three', 'one # two - three']]) {
    const out = renderReport(page([item('T', 'low')], { summary: text, notRun: [text] }));
    assert.strictEqual(out.split('\n\n')[0], want);
    assert.ok(out.endsWith(`\n\n- ${want}`), out);
  }
});

// A <boardRepo>/local/board.js and a config.json that names it.
function stubBoard(t, body, url = 'http://localhost:8399/') {
  const dataDir = makeTemp(t, 'orc-report-cfg-');
  const boardRepo = makeTemp(t, 'orc-report-board-');
  const log = path.join(boardRepo, 'call.json');
  if (body) {
    fs.mkdirSync(path.join(boardRepo, 'local'));
    fs.writeFileSync(path.join(boardRepo, 'local', 'board.js'), body(log));
  }
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ version: 1, board: { url, ...(url.startsWith('http:') ? { repo: boardRepo } : {}) } }));
  return { log, env: { ...process.env, ORC_DATA_DIR: dataDir } };
}

const RECORDING = (log) => `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), port: process.env.ORC_BOARD_PORT, report: JSON.parse(fs.readFileSync(0, 'utf8')) }));
console.log('noise');
`;

test('change-report --session: writes the report with the files no item names, and prints the link; a board problem is one line and exit 0', async (t) => {
  const repo = shopRepo(t);
  const report = reportFor(repo, {}, { notRun: ['caf\u00e9 "quotes" $HOME'] });
  const board = stubBoard(t, RECORDING);
  const args = ['--repo', repo.dir, '--session', '2026-12-23-a+b'];
  const r = await runReport(t, report, args, { env: board.env });
  assert.strictEqual(r.code, 0);
  assert.deepStrictEqual(r.err, ['http://localhost:8399/#report=2026-12-23-a%2Bb']);
  assert.ok(r.out.startsWith('Fixes the cart total.'));
  assert.doesNotMatch(r.out, /noise/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(board.log, 'utf8')), { argv: ['set-field', 'sessions/2026-12-23-a+b', 'report', '--stdin'], port: '8399', report: { ...report, undescribed: ['-flag.txt', 'docs/a b.txt', 'no newline.txt', 'src/old.js', 'tests/cart.test.js'] } });

  // At most 200 of those files, and no key when there are none. A report that brings its own is refused.
  const received = () => JSON.parse(fs.readFileSync(board.log, 'utf8')).report;
  const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`many/${String(i).padStart(3, '0')}.txt`, `${i}\n`]));
  const grown = { ...report, base: repo.head, commit: commit(repo.dir, { ...many, 'one.txt': 'one\n' }), items: [{ ...report.items[0], tests: undefined, code: [{ file: 'one.txt', lines: '1' }] }] };
  assert.strictEqual((await runReport(t, grown, args, { env: board.env })).code, 0);
  assert.deepStrictEqual(received().undescribed, Object.keys(many).slice(0, 200));
  const whole = { ...grown, base: grown.commit, commit: commit(repo.dir, { 'one.txt': 'two\n' }) };
  assert.strictEqual((await runReport(t, whole, args, { env: board.env })).code, 0);
  assert.ok(!('undescribed' in received()));
  fs.rmSync(board.log);
  const taken = await runReport(t, { ...whole, undescribed: [] }, args, { env: board.env });
  assert.deepStrictEqual([taken.code, taken.err], [1, ['undescribed: must not be written by hand, since this check works it out; remove the key']]);
  assert.ok(!fs.existsSync(board.log));

  // A report that fails its check never reaches the board.
  assert.strictEqual((await runReport(t, reportFor(repo, { tests: ['nope'] }), args, { env: board.env })).code, 1);
  assert.ok(!fs.existsSync(board.log));

  const failures = [
    ['the write fails', stubBoard(t, () => "process.stderr.write('sessions/x\\nnot found'); process.exit(1);").env, /\(sessions\/x not found\)/],
    ['the board hangs', stubBoard(t, () => 'setTimeout(() => {}, 30000);').env, /\(timed out after 1\.5s; look at the session before trying again/],
    ['no board.js', stubBoard(t, null).env, /\(board CLI not found/],
    ['a board that is not local', stubBoard(t, null, 'https://claude.ai/artifact/demo-123').env, /is not a local board/],
    ['no config.json', { ...process.env, ORC_DATA_DIR: NO_BOARD }, /\(no board is configured\)/],
  ];
  for (const [name, env, want] of failures) {
    const f = await runReport(t, report, args, { env, timeoutMs: name === 'the board hangs' ? 1500 : undefined });
    assert.strictEqual(f.code, 0, name);
    assert.strictEqual(f.out, r.out, name);
    assert.strictEqual(f.err.length, 1, name);
    assert.match(f.err[0], /^change-report: not written to the board \(/, name);
    assert.match(f.err[0], want, name);
  }

  // The CLI may start a server that keeps its error pipe open: the write is still over when the CLI is.
  const server = stubBoard(t, () => "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { detached: true, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true }).unref(); process.stdin.resume().on('end', () => process.exit(0));");
  const s = await runReport(t, report, args, { env: server.env, timeoutMs: 3000 });
  assert.match(s.err[0], /#report=/);
});

test('change-report command line: help, usage errors, and a long report piped out whole', async (t) => {
  const spawnIt = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, ORC_DATA_DIR: NO_BOARD } });
  const help = spawnIt('--help');
  assert.strictEqual(help.status, 0, help.stderr);
  assert.match(help.stdout, /^usage: node change-report\.mjs/);

  const repo = shopRepo(t);
  const file = path.join(makeTemp(t), 'report.json');
  fs.writeFileSync(file, JSON.stringify(reportFor(repo, {}, { notRun: [`${'long '.repeat(60000)}end`] })));
  const long = spawnIt(file, '--repo', repo.dir);
  assert.strictEqual(long.status, 0, long.stderr);
  assert.ok(long.stdout.includes('long end\n\n### Changed but not described'));
  assert.ok(long.stdout.endsWith('- `tests/cart.test.js`\n'));

  for (const [args, want] of [
    [[], /exactly one report file/],
    [[file, file], /exactly one report file/],
    [[file, '--format', 'html'], /--format must be chat or pr/],
    [[file, '--repo', ''], /--repo needs a folder/],
    [[file, '--session', 'sessions/x'], /--session must be a session id/],
    [[file, '--session', '..'], /--session must be a session id/],
    [[file, '--what'], /--what/],
    [[path.join(NO_BOARD, 'none.json')], /cannot read .*none\.json/],
  ]) {
    const err = [];
    assert.strictEqual(await run(args, { out: () => assert.fail('nothing to print'), err: (s) => err.push(s) }), 1, args.join(' '));
    assert.match(err.join('\n'), want);
  }
  assert.match((await runReport(t, '{nope')).err[0], /cannot read .*report\.json/);
});
