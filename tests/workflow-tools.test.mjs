// The commands the workflows run in place of shell snippets: pr-size (workflows/peer-review.md, once
// peer-review-score.sh), text-check (workflows/draft-pr.md), poll (workflows/fix-ci.md) and now (the board's clock).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolateHome, esc } from './helpers.mjs';
import { main, isoNow } from '../tools/orc.mjs';
import { score, tierOf, riskPaths } from '../tools/lib/prsize.mjs';
import { textCheck } from '../tools/lib/textcheck.mjs';
import { pollUntil } from '../tools/lib/poll.mjs';
import { gitTop, resolveCommand, treeHashes } from '../tools/lib/gate.mjs';

// No test in this file can reach the real home folder.
isolateHome();

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `orc-${name}-`));

async function run(argv) {
  const out = [];
  const err = [];
  const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => '' });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function git(dir, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args], { cwd: dir, encoding: 'utf8', shell: false });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

// A repo whose `feat` branch adds product, test, doc, generated, vendored and binary files and renames a file.
function scoredRepo() {
  const dir = tempDir('prsize');
  git(dir, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(dir, 'tools'));
  fs.writeFileSync(path.join(dir, 'tools', 'a.mjs'), lines(30));
  fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-qb', 'feat');
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  put('src/Payment.cs', lines(40));
  put('src/my file.cs', lines(20));
  put('src/Auth.Tests/AuthTests.cs', lines(9));
  put('tests/a.test.mjs', lines(11));
  put('docs/guide.txt', lines(12));
  put('Notes.md', lines(4));
  put('package-lock.json', lines(500));
  put('yarn.lock', lines(40));
  put('web/app.min.js', lines(50));
  put('web/vendor/lib.js', lines(60));
  put('img.bin', Buffer.from([0, 1, 2, 3, 0]));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'feat');
  // main moves on after feat branched: the three-dot range leaves this out, a two-dot diff would count it.
  git(dir, 'checkout', '-q', 'main');
  put('src/MainOnly.cs', lines(30));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'main moves on');
  return dir;
}

// ---------- pr-size ----------

test('pr-size score: the three path classes, binary rows skipped, a quarter of tests and docs capped at 1000', () => {
  const numstat = [
    '10\t2\tsrc/app.js',
    '-\t-\tlogo.png',
    '20\t0\ttests/app.test.js',
    '6\t0\ttest/x.js',
    '4\t4\tsrc/Api.Tests/x.cs',
    '3\t1\tlib/thing_test.go',
    '8\t0\tdocs/setup.txt',
    '2\t2\tREADME.md',
    '5\t0\t{tools => tests}/moved.mjs',
    '',
  ].join('\n');
  assert.deepStrictEqual(score(numstat), { product: 17, tests: 38, docs: 12, score: 29, tier: 'S' });
  // A rename is classed by the first token of its path, the old side, as awk's $3 did.
  assert.strictEqual(score('1\t0\ttests/{a.mjs => b.mjs}\n').tests, 1);
  assert.strictEqual(score('1\t0\t{tools => tests}/x.mjs\n').product, 1);
  assert.strictEqual(score('1\t0\tsrc/a.js => tests/a.js\n').product, 1);
  assert.strictEqual(score('1\t0\tsrc/{a => b}/x.test.js\n').tests, 1, 'the name after the braces counts');
  assert.deepStrictEqual(score(''), { product: 0, tests: 0, docs: 0, score: 0, tier: 'S' });
  assert.strictEqual(score('0\t10000\ttests/big.test.js\n').score, 1000, 'the quarter is capped at 1000');
});

test('pr-size tiers: S up to 100, M up to 400, L up to 1500, else XL', () => {
  for (const [s, tier] of [[0, 'S'], [100, 'S'], [101, 'M'], [400, 'M'], [401, 'L'], [1500, 'L'], [1501, 'XL']]) {
    assert.strictEqual(tierOf(s), tier, String(s));
    assert.strictEqual(score(`${s}\t0\tsrc/x.js\n`).tier, tier, `score ${s}`);
  }
});

test('pr-size risk paths: product paths only, matched case-insensitively', () => {
  const names = 'src/Payment.cs\ntests/payment.test.js\ndocs/payment.md\nsrc/Admin/Users.cs\nsrc/other.cs\n';
  assert.deepStrictEqual(riskPaths(names, 'payment|/admin/'), ['src/Payment.cs', 'src/Admin/Users.cs']);
});

test('pr-size reads a path with non-ASCII letters as it is named', async () => {
  const dir = scoredRepo();
  git(dir, 'checkout', '-qb', 'accents', 'main');
  for (const [rel, n] of [['docs/é.md', 8], ['src/pay/é.js', 3]]) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), 'x\n'.repeat(n));
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'accents');
  const r = await run(['pr-size', '--repo-dir', dir, '--base', 'main', '--head', 'accents', '--sensitive', '^src/pay/']);
  assert.strictEqual(r.out, 'product=3 tests=0 docs=8 score=5 size_tier=S\nrisk: src/pay/é.js', r.err);
});

test('pr-size on a real repo: exclusions, binary, risk lines, an empty diff, a missing ref and a bad regex', async () => {
  const dir = scoredRepo();
  const r = await run(['pr-size', '--repo-dir', dir, '--base', 'main', '--head', 'feat', '--sensitive', 'PAYMENT|my file|auth']);
  assert.strictEqual(r.code, 0, r.err);
  // product: Payment 40 + my file 20 (the lock files, app.min.js and web/vendor/ are excluded, img.bin is binary);
  // tests: Auth.Tests 9 + a.test 11 = 20; docs: guide 12 + Notes 4 = 16; score 60 + floor(36 / 4).
  assert.strictEqual(r.out, ['product=60 tests=20 docs=16 score=69 size_tier=S', 'risk: src/Payment.cs', 'risk: src/my file.cs'].join('\n'));
  const plain = await run(['pr-size', '--repo-dir', dir, '--base', 'main', '--head', 'feat']);
  assert.strictEqual(plain.out, 'product=60 tests=20 docs=16 score=69 size_tier=S', 'no --sensitive, no risk lines');
  const empty = await run(['pr-size', '--repo-dir', dir, '--base', 'feat', '--head', 'feat', '--sensitive', 'x']);
  assert.strictEqual(empty.code, 0);
  assert.strictEqual(empty.out, 'product=0 tests=0 docs=0 score=0 size_tier=S');
  const missing = await run(['pr-size', '--repo-dir', dir, '--base', 'origin/nope', '--head', 'feat']);
  assert.strictEqual(missing.code, 1);
  assert.match(missing.err, /^pr-size: git diff --numstat -M failed: /);
  assert.strictEqual(missing.out, '');
  const bad = await run(['pr-size', '--repo-dir', dir, '--base', 'main', '--head', 'feat', '--sensitive', '(']);
  assert.strictEqual(bad.code, 1);
  assert.match(bad.err, /^pr-size: --sensitive "\(" is not a valid regular expression \(.+\)$/);
  assert.strictEqual(bad.err.split('\n').length, 1, 'one line');
  // A folder that does not exist, or is not a git repository: one line, not a spawn error or git's usage text.
  for (const where of [path.join(tempDir('prsize'), 'gone'), tempDir('prsize-plain')]) {
    const r2 = await run(['pr-size', '--repo-dir', where, '--base', 'main', '--head', 'feat']);
    assert.strictEqual(r2.code, 1);
    assert.strictEqual(r2.err, `pr-size: ${where} is not a git repository`);
    assert.strictEqual(r2.out, '');
  }
  // Any other rev-parse failure shows git's own message, not "is not a git repository".
  const saved = process.env.GIT_CONFIG_PARAMETERS;
  process.env.GIT_CONFIG_PARAMETERS = "'bogus";
  try {
    const broken = await run(['pr-size', '--repo-dir', dir, '--base', 'main', '--head', 'feat']);
    assert.strictEqual(broken.code, 1);
    assert.match(broken.err, new RegExp(`^pr-size: git rev-parse failed in ${esc(dir)}: .*bogus format in GIT_CONFIG_PARAMETERS`, 's'));
    assert.doesNotMatch(broken.err, /is not a git repository/);
  } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
    else process.env.GIT_CONFIG_PARAMETERS = saved;
  }
  // No git on PATH: said so.
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const savedPath = process.env[pathKey];
  process.env[pathKey] = tempDir('nogit');
  try {
    const nogit = await run(['pr-size', '--repo-dir', dir, '--base', 'main', '--head', 'feat']);
    assert.strictEqual(nogit.code, 1);
    assert.strictEqual(nogit.err, 'pr-size: cannot run git (git is not installed or not on PATH)');
  } finally {
    process.env[pathKey] = savedPath;
  }
  assert.strictEqual((await run(['pr-size', '--repo-dir', dir, '--base', 'main'])).code, 1, '--head is required');
  assert.match((await run(['review-tier', '--head', 'x'])).err, /--head applies to pr-size only/);
});

test('workflows/peer-review-score.sh is gone and peer-review.md runs pr-size', () => {
  assert.ok(!fs.existsSync(path.join(REPO, 'workflows', 'peer-review-score.sh')));
  const text = fs.readFileSync(path.join(REPO, 'workflows', 'peer-review.md'), 'utf8');
  assert.match(text, /tools\/orc\.mjs pr-size --base origin\/<target> --head origin\/<source>/);
  assert.doesNotMatch(text, /peer-review-score|Git Bash/);
});

test('workflows/fix-ci.md polls with a timeout and an --until that matches only the top-level status', () => {
  const text = fs.readFileSync(path.join(REPO, 'workflows', 'fix-ci.md'), 'utf8');
  const line = text.split(/\r?\n/).find((l) => l.includes('tools/orc.mjs poll '));
  assert.ok(line, 'the poll line');
  assert.match(line, / --timeout \d+ /);
  const until = new RegExp(/ --until '([^']+)' /.exec(line)[1]);
  // ConvertTo-Json output from PowerShell 7 (one space) and Windows PowerShell 5.1 (two spaces).
  assert.ok(until.test('{\n  "id": 1,\n  "status": "completed",\n  "result": "failed"\n}'));
  assert.ok(until.test('{\n    "id":  1,\n    "status":  "completed",\n    "result":  "failed"\n}'));
  assert.ok(!until.test('{\n  "status": "inProgress",\n  "triggerInfo": { "ci.message": "status: completed" }\n}'), 'free text that says status: completed');
});

// ---------- text-check ----------

test('text-check counts words as wc -w does and bytes as the file length', () => {
  const buf = Buffer.from('one  two\tthree\r\nfour five\n\n  six\n', 'utf8');
  // U+00A0 is not ASCII whitespace, so four five is one word, as in wc -w under the C locale.
  assert.deepStrictEqual(textCheck(buf).out, [`words=5 bytes=${buf.length}`]);
  assert.strictEqual(buf.length, 34, 'U+00A0 is two bytes');
  assert.deepStrictEqual(textCheck(Buffer.from('')).out, ['words=0 bytes=0']);
});

test('text-check --ascii names each line outside printable ASCII; a CRLF file and a tab are not offenders', async () => {
  const dir = tempDir('textcheck');
  const file = path.join(dir, 'pr.md');
  fs.writeFileSync(file, 'Title - plain\r\n\tindented with a tab\r\nA dash — here\r\n"quotes" and “curly”\r\nlast line\r\n');
  const r = await run(['text-check', file, '--ascii']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out, ['words=16 bytes=' + fs.statSync(file).size, 'non-ascii: 3: A dash — here', 'non-ascii: 4: "quotes" and “curly”'].join('\n'));
  assert.strictEqual(r.err, 'text-check: 2 line(s) hold a character outside printable ASCII');
  fs.writeFileSync(file, 'Plain text,\r\n\twith a tab.\r\n');
  const clean = await run(['text-check', file, '--ascii', '--max-words', '5', '--max-bytes', '100']);
  assert.strictEqual(clean.code, 0, clean.err);
  assert.strictEqual(clean.out, 'words=5 bytes=27');
  assert.strictEqual(clean.err, '');
  // Without --ascii a non-ASCII character is not checked.
  fs.writeFileSync(file, 'café\n');
  assert.strictEqual((await run(['text-check', file])).code, 0);
});

test('text-check limits: one stderr line naming what was exceeded', async () => {
  const dir = tempDir('textcheck');
  const file = path.join(dir, 'pr.md');
  fs.writeFileSync(file, 'one two three four\n');
  const words = await run(['text-check', file, '--max-words', '3']);
  assert.strictEqual(words.code, 1);
  assert.strictEqual(words.out, 'words=4 bytes=19');
  assert.strictEqual(words.err, 'text-check: 4 words, over the limit of 3');
  const both = await run(['text-check', file, '--max-words', '3', '--max-bytes', '10']);
  assert.strictEqual(both.err, 'text-check: 4 words, over the limit of 3; 19 bytes, over the limit of 10');
  assert.strictEqual((await run(['text-check', file, '--max-words', '4', '--max-bytes', '19'])).code, 0, 'at the limit passes');
  assert.match((await run(['text-check', file, '--max-words', 'x'])).err, /--max-words needs a whole number, got x/);
  assert.match((await run(['text-check', path.join(dir, 'none.md')])).err, /text-check: no file at /);
  assert.strictEqual((await run(['text-check'])).code, 1);
  assert.match((await run(['pr-size', '--ascii'])).err, /--max-words, --max-bytes and --ascii apply to text-check only/);
});

test('text-check on a pull request description shaped like this repo\'s: counts, and the footer emoji line', async () => {
  const body = 'Fix the poll timeout\n\nSummary:\n- poll prints a failed run\'s stderr\n- fix-ci passes --timeout\n\nBuilt with [Orc-istration](https://github.com/Co0pDawg/Orc-istration) \u{1F9CC} in [Orca ADE](https://github.com/stablyai/orca) \u{1F40B}\n';
  const file = path.join(tempDir('textcheck'), 'pr.md');
  fs.writeFileSync(file, body);
  const r = await run(['text-check', file, '--ascii', '--max-words', '24', '--max-bytes', '222']);
  assert.strictEqual(r.out, 'words=24 bytes=222\nnon-ascii: 7: Built with [Orc-istration](https://github.com/Co0pDawg/Orc-istration) \u{1F9CC} in [Orca ADE](https://github.com/stablyai/orca) \u{1F40B}');
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.err, 'text-check: 1 line(s) hold a character outside printable ASCII');
  const plain = await run(['text-check', file, '--max-words', '24', '--max-bytes', '222']);
  assert.strictEqual(plain.code, 0, plain.err);
  assert.strictEqual(plain.out, 'words=24 bytes=222');
});

// ---------- poll ----------

// A fake clock and command: `results` are the successive runs; sleep advances the clock.
function fakes(results) {
  let t = 0;
  const calls = [];
  return {
    calls,
    now: () => t,
    sleep: async (ms) => {
      calls.push(['sleep', ms]);
      t += ms;
    },
    run: async (argv, limitMs) => {
      calls.push(['run', limitMs]);
      t += 10;
      return results.length > 1 ? results.shift() : results[0];
    },
  };
}

test('poll retries a run that exits non-zero, and stops on the first matching stdout', async () => {
  const f = fakes([
    { code: 1, stdout: '{"status":"completed","result":"failed"}', stderr: 'transient' },
    { code: 0, stdout: '{"status":"inProgress"}\n', stderr: '' },
    { code: 0, stdout: '  {"status":"completed","result":"succeeded"}\n', stderr: '' },
  ]);
  const r = await pollUntil({ argv: ['helper'], everyMs: 300000, until: /"status"\s*:\s*"completed"/, ...f });
  assert.deepStrictEqual(r, { code: 0, out: '{"status":"completed","result":"succeeded"}' });
  assert.deepStrictEqual(f.calls.map((c) => c[0]), ['run', 'sleep', 'run', 'sleep', 'run'], 'a non-zero exit is not final');
  assert.deepStrictEqual(f.calls.filter((c) => c[0] === 'sleep').map((c) => c[1]), [300000, 300000]);
});

test('poll gives up at the timeout with 124, the last output and the last failure', async () => {
  const f = fakes([{ code: 0, stdout: 'queued\n', stderr: '' }, { code: 2, stdout: 'half', stderr: 'HTTP 503' }]);
  const r = await pollUntil({ argv: ['helper'], everyMs: 60000, until: /completed/, timeoutMs: 90000, ...f });
  assert.strictEqual(r.code, 124);
  assert.strictEqual(r.err, 'poll: timed out after 90s; the last run exited 2; last output:\nhalf\nlast stderr: HTTP 503');
  // Runs at 0 and 60s; the second wait is cut to the deadline, and no run starts at or after it.
  assert.deepStrictEqual(f.calls.map((c) => c[0]), ['run', 'sleep', 'run', 'sleep']);
  assert.strictEqual(f.calls[0][1], 90000, 'a run is killed at the deadline');
  assert.strictEqual(f.calls[3][1], 90000 - 60020);
});

test('poll passes a failed run\'s stderr to log once per distinct text, and never a passing run\'s', async () => {
  const f = fakes([
    { code: 1, stdout: '', stderr: 'ORC_ADO_ORG is not set\n' },
    { code: 1, stdout: '', stderr: 'ORC_ADO_ORG is not set\n' },
    { code: 0, stdout: 'queued', stderr: 'a warning on a passing run' },
    { code: 2, stdout: '', stderr: 'HTTP 503' },
    { code: 1, stdout: '', stderr: '' },
    { code: 0, stdout: '"status": "completed"', stderr: '' },
  ]);
  const logged = [];
  const r = await pollUntil({ argv: ['helper'], everyMs: 1000, until: /"status":\s*"completed"/, log: (l) => logged.push(l), ...f });
  assert.strictEqual(r.code, 0);
  assert.deepStrictEqual(logged, ['poll: a run exited 1; its stderr: ORC_ADO_ORG is not set', 'poll: a run exited 2; its stderr: HTTP 503']);
});

test('poll CLI: a helper that fails every run prints its stderr once while waiting', async () => {
  const r = await run(['poll', '--every', '1', '--until', 'x', '--timeout', '2', '--', process.execPath, '-e', 'console.error("missing setting"); process.exit(1)']);
  assert.strictEqual(r.code, 124);
  assert.strictEqual(r.err.split('\n')[0], 'poll: a run exited 1; its stderr: missing setting');
  assert.strictEqual(r.err.split('\n').filter((l) => l.startsWith('poll: a run exited')).length, 1, 'once per distinct text');
  // The last run may still be going at the 2-second deadline on a slow runner and is then killed, with no stderr to
  // show; the line itself is covered without a clock above ("poll timed out after 90s").
  assert.match(r.err, /\n(last stderr: missing setting|\(no stdout\))$/);
  if (r.err.endsWith('(no stdout)')) assert.match(r.err, /the last run was killed at the deadline/);
});

test('poll matches stdout only: the same text on stderr never ends the poll', async () => {
  const f = fakes([{ code: 0, stdout: 'queued\n', stderr: '"status": "completed"\n' }]);
  const r = await pollUntil({ argv: ['helper'], everyMs: 1000, until: /completed/, timeoutMs: 2500, ...f });
  assert.strictEqual(r.code, 124);
  assert.match(r.err, /the last run exited 0 without a match; last output:\nqueued$/);
});

test('poll --timeout kills a command still running at the deadline', async () => {
  const dir = tempDir('poll-hang');
  const pidFile = path.join(dir, 'pid');
  const script = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000)`;
  const t0 = Date.now();
  const r = await run(['poll', '--every', '1', '--until', 'never', '--timeout', '1', '--', process.execPath, '-e', script]);
  const took = Date.now() - t0;
  assert.strictEqual(r.code, 124, r.err);
  assert.match(r.err, /^poll: timed out after 1s; the last run was killed at the deadline; last output:\n\(no stdout\)$/);
  assert.ok(took < 15000, `returned after ${took} ms, well before the command would have ended`);
  // On a loaded runner the command can be killed before it has written its pid: then no process is left to check.
  const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : 0;
  let alive = pid > 0;
  for (const until = Date.now() + 5000; alive && Date.now() < until;) {
    try {
      process.kill(pid, 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
    } catch {
      alive = false;
    }
  }
  assert.strictEqual(alive, false, 'the command is gone');
});

test('poll ends at once when the command cannot start', async () => {
  const f = fakes([{ cannotStart: 'nope not found' }]);
  const r = await pollUntil({ argv: ['nope'], everyMs: 1000, until: /x/, ...f });
  assert.deepStrictEqual(r, { code: 1, err: 'poll: cannot start nope: nope not found' });
  assert.deepStrictEqual(f.calls.map((c) => c[0]), ['run']);
});

test('poll CLI: a first-run match prints stdout; the command after -- is never parsed as orc options', async () => {
  const r = await run(['poll', '--every', '5', '--until', '^ready --help$', '--timeout', '30', '--', process.execPath, '-e', 'console.log(" ready " + process.argv[1])', '--', '--help']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.out, 'ready --help');
  const gone = await run(['poll', '--every', '1', '--until', 'x', '--', path.join(tempDir('poll'), 'no-such-helper')]);
  assert.strictEqual(gone.code, 1);
  assert.match(gone.err, /^poll: cannot start .*no-such-helper: /);
  for (const [argv, re] of [
    [['poll', '--every', '0', '--until', 'x', '--', 'node'], /--every needs a whole number of seconds from 1 to 3600, got 0/],
    [['poll', '--every', '3601', '--until', 'x', '--', 'node'], /--every needs a whole number of seconds from 1 to 3600/],
    [['poll', '--every', '1.5', '--until', 'x', '--', 'node'], /--every needs a whole number/],
    [['poll', '--every', '1', '--until', '(', '--', 'node'], /--until is not a valid regular expression/],
    [['poll', '--every', '1', '--until', 'x'], /^usage: poll /],
    [['poll', '--every', '1', '--until', 'x', '--'], /^usage: poll /],
    [['poll', '--every', '1', '--until', 'x', '--timeout', '0', '--', 'node'], /--timeout needs a whole number of seconds from 1 to 86400/],
    [['status', '--', 'x'], /`--` applies to poll and gate only/],
    [['review-tier', '--every', '1'], /--every applies to poll only/],
    [['review-tier', '--until', 'x'], /--until applies to queue and poll only/],
  ]) {
    const bad = await run(argv);
    assert.strictEqual(bad.code, 1, argv.join(' '));
    assert.match(bad.err, re, argv.join(' '));
  }
});

// ---------- gate ----------

const ISO = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}`;
const HEX = '[0-9a-f]{12}';

// A real repo with a commit, then a tracked edit, a deletion, a CRLF and a binary file changed, and untracked files
// (one binary, one in a subfolder). Repo-local autocrlf=false keeps the raw bytes in the diff.
function gateRepo() {
  const dir = tempDir('gate');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  const put = (rel, data) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), data);
  };
  put('a.txt', 'one\n');
  put('gone.txt', 'bye\n');
  put('crlf.txt', 'x\r\ny\r\n');
  put('bin.dat', Buffer.from([0, 1, 2, 255, 0, 128]));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  put('a.txt', 'one\ntwo\n');
  fs.rmSync(path.join(dir, 'gone.txt'));
  put('crlf.txt', 'x\r\nz\r\n');
  put('bin.dat', Buffer.from([0, 1, 3, 254, 0, 129, 10]));
  put('new.txt', 'new\r\n');
  put('sub/new.bin', Buffer.from([255, 0, 254, 13, 10]));
  return dir;
}

// The two recipes, read from core/roles/builder.md so the test follows the role's own text.
function builderRecipes() {
  const text = fs.readFileSync(path.join(REPO, 'core', 'roles', 'builder.md'), 'utf8');
  const spans = [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const status = spans.find((s) => s.startsWith('git status --porcelain |'));
  const change = spans.find((s) => s.startsWith('{ git diff HEAD --binary;'));
  assert.ok(status && change, 'both recipes in core/roles/builder.md');
  return { status, change };
}

const bashProbe = spawnSync('bash', ['-c', 'git --version'], { encoding: 'utf8', shell: false });
const noBash = bashProbe.status === 0 ? false : `bash cannot run git here (${bashProbe.error?.code ?? `exit ${bashProbe.status}`}), so the recipe cannot be compared`;

test('gate hashes a tree exactly as the builder role\'s bash recipe does', { skip: noBash }, () => {
  const dir = gateRepo();
  const top = gitTop(dir);
  assert.ok(top, 'the temp repo is a work tree');
  const porcelain = git(dir, 'status', '--porcelain');
  for (const want of [' M a.txt', ' D gone.txt', ' M crlf.txt', ' M bin.dat', '?? new.txt', '?? sub/']) assert.ok(porcelain.includes(want), `${want} in ${porcelain}`);
  const recipe = builderRecipes();
  const bash = (line) => {
    const r = spawnSync('bash', ['-c', line], { cwd: top, encoding: 'utf8', shell: false });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  assert.deepStrictEqual(treeHashes(top), { status: bash(recipe.status), change: bash(recipe.change) });
  // A content-only edit of an untracked file leaves the status hash and moves the change hash, in both.
  fs.writeFileSync(path.join(dir, 'new.txt'), 'other\r\n');
  const after = treeHashes(top);
  assert.deepStrictEqual(after, { status: bash(recipe.status), change: bash(recipe.change) });
});

test('gate CLI: PASS on exit 0 with an unchanged tree, the log outside it holding stdout and stderr', async () => {
  const dir = gateRepo();
  const hashes = treeHashes(gitTop(dir));
  const r = await run(['gate', '--dir', dir, '--', process.execPath, '-e', 'console.log("hi " + process.argv[1]); console.error("there")', '--', '--help']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.err, `gate: ${process.execPath} -> ${process.execPath}\nnext: dispatch the refuter with this GATE PASS line under its Known`);
  const m = new RegExp(`^GATE PASS exit 0 in \\d+\\.\\ds at (${ISO}) tree (${HEX}) log (.+)$`).exec(r.out);
  assert.ok(m, r.out);
  assert.ok(Math.abs(Date.parse(m[1]) - Date.now()) < 60000, 'the finish time is now');
  assert.strictEqual(m[2], hashes.change.slice(0, 12));
  const log = m[3];
  assert.strictEqual(path.dirname(log), path.join(os.tmpdir(), 'orc-gate'));
  assert.match(path.basename(log), /^\d{8}T\d{6}Z-\d+\.log$/);
  const text = fs.readFileSync(log, 'utf8');
  assert.match(text, /hi --help/);
  assert.match(text, /there/);
  assert.deepStrictEqual(treeHashes(gitTop(dir)), hashes, 'the gate itself leaves the tree alone');
  fs.rmSync(log);
});

test('gate CLI: a command that cannot start says to fix the gate command, not to send it to the builder', async () => {
  const dir = gateRepo();
  const out = path.join(tempDir('gate-log'), 'run.log');
  const r = await run(['gate', '--dir', dir, '--out', out, '--', 'orc-no-such-command-xyz']);
  assert.notStrictEqual(r.code, 0);
  assert.match(r.out, /^GATE FAIL exit /);
  assert.match(r.err, /^gate: cannot start orc-no-such-command-xyz/m);
  assert.match(r.err, /^next: the gate could not start the command, so the tree was not tested: fix the gate command/m);
  assert.doesNotMatch(r.err, /same builder/);
  // A test whose own output looks like that line is still a failed test, sent to the builder.
  const lookalike = await run(['gate', '--dir', dir, '--out', out, '--', process.execPath, '-e', 'console.log("gate: cannot start foo: boom"); process.exit(1)']);
  assert.match(lookalike.err, /^next: send this output to the same builder, not to a refuter$/m);
});

test('gate CLI: a failing command FAILs with its exit code and the last 20 log lines on stderr', async () => {
  const dir = gateRepo();
  const out = path.join(tempDir('gate-log'), 'nested', 'run.log');
  const script = 'for (let i = 1; i <= 25; i++) console.log("row " + i); process.exit(3)';
  const r = await run(['gate', '--dir', dir, '--out', out, '--', process.execPath, '-e', script]);
  assert.strictEqual(r.code, 3);
  assert.match(r.out, new RegExp(`^GATE FAIL exit 3 in \\d+\\.\\ds at ${ISO} tree ${HEX} log ${esc(out)}$`));
  assert.strictEqual(r.err, [`gate: ${process.execPath} -> ${process.execPath}`, ...Array.from({ length: 20 }, (_, i) => `row ${i + 6}`), 'next: send this output to the same builder, not to a refuter'].join('\n'));
  assert.ok(fs.existsSync(out), 'the --out folder is created');
});

test('gate CLI: a command that exits 0 but changes the tree FAILs with exit 1, also for an untracked file\'s content', async () => {
  const dir = gateRepo();
  const out = path.join(tempDir('gate-log'), 'run.log');
  const touch = await run(['gate', '--dir', dir, '--out', out, '--', process.execPath, '-e', 'require("fs").writeFileSync("probe.tmp", "x")']);
  assert.strictEqual(touch.code, 1, touch.err);
  const m = new RegExp(`^GATE FAIL tree changed during the run \\(status (${HEX})→(${HEX}), change (${HEX})→(${HEX})\\) at ${ISO} log ${esc(out)}$`).exec(touch.out);
  assert.ok(m, touch.out);
  assert.match(touch.err, /^next: the test run itself changed the tree: find what wrote to it/m);
  assert.notStrictEqual(m[1], m[2]);
  assert.notStrictEqual(m[3], m[4]);
  const edit = await run(['gate', '--dir', dir, '--out', out, '--', process.execPath, '-e', 'require("fs").writeFileSync("new.txt", "changed")']);
  assert.strictEqual(edit.code, 1, edit.err);
  const e = new RegExp(`^GATE FAIL tree changed during the run \\(status (${HEX})→(${HEX}), change (${HEX})→(${HEX})\\)`).exec(edit.out);
  assert.ok(e, edit.out);
  assert.strictEqual(e[1], e[2], 'git status is the same');
  assert.notStrictEqual(e[3], e[4], 'the change hash covers untracked content');
  // Staging the tracked edit to a.txt changes only `git status` (" M" to "M "); `git diff HEAD` stays the same.
  const staged = await run(['gate', '--dir', dir, '--out', out, '--', 'git', 'add', 'a.txt']);
  assert.strictEqual(staged.code, 1, staged.err);
  const s = new RegExp(`^GATE FAIL tree changed during the run \\(status (${HEX})→(${HEX}), change (${HEX})→(${HEX})\\)`).exec(staged.out);
  assert.ok(s, staged.out);
  assert.notStrictEqual(s[1], s[2], 'the status hash sees the staging');
  assert.strictEqual(s[3], s[4], 'the change hash does not');
});

test('gate CLI: no PASS when git cannot hash a file of the tree', async () => {
  const dir = gateRepo();
  // git lists an untracked repo as one name and cannot hash it.
  fs.mkdirSync(path.join(dir, 'inner'));
  git(path.join(dir, 'inner'), 'init', '-q');
  git(path.join(dir, 'inner'), 'commit', '-q', '--allow-empty', '-m', 'x');
  const r = await run(['gate', '--dir', dir, '--', process.execPath, '-e', '']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out, '');
  assert.match(r.err, /^gate: git hash-object failed: .*inner/m);
});

test('gate CLI: --timeout kills the command and FAILs with 124', async () => {
  const dir = gateRepo();
  const out = path.join(tempDir('gate-log'), 'run.log');
  const t0 = Date.now();
  const r = await run(['gate', '--dir', dir, '--out', out, '--timeout', '1', '--', process.execPath, '-e', 'setTimeout(() => {}, 30000)']);
  assert.strictEqual(r.code, 124, r.err);
  assert.match(r.out, new RegExp(`^GATE FAIL exit 124 in `));
  assert.match(r.err, /^gate: timed out after 1s; killing the process tree/m);
  assert.match(r.err, /^next: the gate timed out, so it proves nothing about the code and its test process may still hold the tree: prove it is gone/m);
  assert.doesNotMatch(r.err, /^next: send this output to the same builder/m);
  assert.ok(Date.now() - t0 < 15000, 'returned well before the command would have ended');
});

test('gate CLI: --shell runs one line through the platform shell, pipes included', async () => {
  const dir = gateRepo();
  const out = path.join(tempDir('gate-log'), 'run.log');
  const node = `"${process.execPath}"`;
  const pass = await run(['gate', '--dir', dir, '--out', out, '--shell', `${node} -e "console.log('piped')" | ${node} -e "process.stdin.pipe(process.stdout)"`]);
  assert.strictEqual(pass.code, 0, pass.err);
  assert.match(pass.out, /^GATE PASS exit 0 /);
  assert.match(fs.readFileSync(out, 'utf8'), /piped/);
  const fail = await run(['gate', '--dir', dir, '--out', out, '--shell', `${node} -e "process.exit(5)"`]);
  assert.strictEqual(fail.code, 5);
  assert.match(fail.out, /^GATE FAIL exit 5 /);
});

// Folders each holding a file of one name, runnable on this platform; the first prints "one", the second "two".
function twoInterpreters(name) {
  const win = process.platform === 'win32';
  return ['one', 'two'].map((word) => {
    const dir = fs.realpathSync.native(tempDir(`interp-${word}`));
    const file = path.join(dir, win ? `${name}.exe` : name);
    // hostname.exe and whoami.exe stand for two versions of one program.
    if (win) fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', word === 'one' ? 'hostname.exe' : 'whoami.exe'), file);
    else fs.writeFileSync(file, `#!/bin/sh\necho ${word}\n`, { mode: 0o755 });
    return { dir, file };
  });
}

test('gate names the file it runs and warns when PATH holds another of that name', async () => {
  const repo = gateRepo();
  const out = path.join(tempDir('gate-log'), 'run.log');
  const [one, two] = twoInterpreters('orcprobe');
  const saved = process.env.PATH;
  const gate = async (...argv) => (await run(['gate', '--dir', repo, '--out', out, ...argv]));
  try {
    for (const [first, second] of [[one, two], [two, one]]) {
      process.env.PATH = [first.dir, first.dir, second.dir, saved].join(path.delimiter);
      const direct = spawnSync(first.file, { encoding: 'utf8' }).stdout;
      for (const argv of [['--', 'orcprobe'], ['--shell', 'orcprobe && exit 0'], ['--shell', '"orcprobe" && exit 0']]) {
        const r = await gate(...argv);
        assert.strictEqual(r.code, 0, r.err);
        assert.strictEqual(r.err.split('\n')[0].toLowerCase(), `gate: orcprobe -> ${first.file}`.toLowerCase());
        assert.strictEqual(r.err.split('\n')[1].toLowerCase(), `WARN gate: PATH also holds ${second.file}; name the full path if orcprobe should be another one`.toLowerCase());
        assert.strictEqual(fs.readFileSync(out, 'utf8').trim(), direct.trim(), 'the named file is the one that ran');
      }
      // A full path names one file, and a word the shell runs itself is no file.
      assert.doesNotMatch((await gate('--', first.file)).err, /WARN/);
      for (const [line, said] of [['echo orcprobe', 'it starts with "echo", which the shell runs itself or PATH does not hold'], ['X=y orcprobe', 'it starts with "X=y", which the shell runs itself or PATH does not hold'], ['(orcprobe)', 'it starts with no program name']]) {
        const { err } = await gate('--shell', line);
        assert.doesNotMatch(err, /->|WARN/);
        assert.strictEqual(err.split('\n').filter((l) => l === `gate: cannot tell which interpreter this line runs: ${said}`).length, 1, err);
      }
    }
  } finally {
    process.env.PATH = saved;
  }
});

test('resolveCommand follows Windows\' own order: the work folder, .com before .exe, and never a .cmd', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const [one, two] = twoInterpreters('orcprobe');
  const cwd = fs.realpathSync.native(tempDir('interp-cwd'));
  const env = { ...process.env, PATH: `${one.dir};${two.dir}` };
  delete env.NoDefaultCurrentDirectoryInExePath;
  const has = (dir, name, like = two.file) => {
    fs.copyFileSync(like, path.join(dir, name));
    return path.join(dir, name);
  };
  // What Node really starts: its own lookup reads NoDefaultCurrentDirectoryInExePath from the parent process.
  const ran = (name, extra = {}) => spawnSync(process.execPath, ['-e', 'process.stdout.write(require("child_process").spawnSync(process.argv[1], { cwd: process.argv[2] }).stdout ?? "")', name, cwd], { env: { ...env, ...extra }, encoding: 'utf8' }).stdout;
  const direct = (file) => spawnSync(file, { encoding: 'utf8' }).stdout;
  const same = (name, file, extra = {}) => {
    assert.strictEqual(resolveCommand(name, { cwd, env: { ...env, ...extra } }).file?.toLowerCase(), file.toLowerCase());
    assert.strictEqual(ran(name, extra), direct(file), `${name} runs ${file}`);
  };
  same('orcprobe', one.file);
  const com = has(one.dir, 'orcprobe.com');
  same('orcprobe', com);
  const here = has(cwd, 'orcprobe.exe');
  same('orcprobe', here);
  same('orcprobe', com, { NoDefaultCurrentDirectoryInExePath: '1' });
  fs.writeFileSync(path.join(two.dir, 'shimmed.cmd'), '@echo off\r\n');
  assert.deepStrictEqual(resolveCommand('shimmed', { cwd, env }), { file: null, others: [path.join(two.dir, 'shimmed.cmd')] });
  assert.strictEqual(resolveCommand('shimmed', { cwd, env, shell: true }).file?.toLowerCase(), path.join(two.dir, 'shimmed.cmd').toLowerCase());
});

test('gate CLI: usage errors exit 2; outside a work tree or a command that cannot start fail', async () => {
  const dir = gateRepo();
  for (const argv of [
    ['gate'],
    ['gate', '--dir', dir],
    ['gate', '--dir', dir, '--'],
    ['gate', '--dir', dir, '--shell', 'x', '--', 'node'],
    ['gate', 'extra', '--dir', dir, '--', 'node'],
  ]) {
    const bad = await run(argv);
    assert.strictEqual(bad.code, 2, argv.join(' '));
    assert.match(bad.err, /^usage: gate /, argv.join(' '));
    assert.strictEqual(bad.out, '', argv.join(' '));
  }
  const slow = await run(['gate', '--dir', dir, '--timeout', '0', '--', 'node']);
  assert.strictEqual(slow.code, 2);
  assert.match(slow.err, /--timeout needs a whole number of seconds from 1 to 86400, got 0/);
  const inTree = path.join(dir, 'logs', 'gate.log');
  const within = await run(['gate', '--dir', dir, '--out', inTree, '--', process.execPath, '-e', '']);
  assert.strictEqual(within.code, 2);
  assert.match(within.err, /^gate: the log .* is inside the work tree /);
  assert.strictEqual(fs.existsSync(path.join(dir, 'logs')), false, 'nothing written in the tree');
  const plain = tempDir('gate-nogit');
  const outside = await run(['gate', '--dir', plain, '--', process.execPath, '-e', '']);
  assert.strictEqual(outside.code, 1);
  assert.strictEqual(outside.err, `gate: ${plain} is not in a git work tree`);
  const out = path.join(tempDir('gate-log'), 'run.log');
  const gone = await run(['gate', '--dir', dir, '--out', out, '--', path.join(plain, 'no-such-helper')]);
  assert.strictEqual(gone.code, 127);
  assert.match(gone.out, /^GATE FAIL exit 127 /);
  assert.match(gone.err, /^gate: cannot start .*no-such-helper: /);
  assert.match(gone.err, /^next: the gate could not start the command, so the tree was not tested/m);
  if (process.platform !== 'win32') {
    // The shell starts but cannot find the command: exit 127, which may be the gate command or one the tests call.
    const shellGone = await run(['gate', '--dir', dir, '--out', out, '--shell', 'orc-no-such-command-xyz']);
    assert.strictEqual(shellGone.code, 127, shellGone.err);
    assert.match(shellGone.err, /^next: the shell may not have found a command .*: if the log shows the gate command itself missing, fix it/m);
  }
  const other = await run(['review-tier', '--shell', 'x']);
  assert.strictEqual(other.code, 1);
  assert.match(other.err, /--shell applies to gate only/);
});

// ---------- now ----------

test('now prints local time with its UTC offset, to the second', async () => {
  const r = await run(['now']);
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.ok(Math.abs(Date.parse(r.out) - Date.now()) < 5000, 'parses back to now');
  const d = new Date(2026, 10, 25, 9, 5, 7);
  const s = isoNow(d);
  assert.strictEqual(s.slice(0, 19), '2026-11-25T09:05:07');
  assert.strictEqual(Date.parse(s), d.getTime() - d.getMilliseconds(), 'the offset is the local one');
  assert.strictEqual((await run(['now', 'extra'])).code, 1);
});

test('now: the offset sign and half hours, whatever zone this machine is in', () => {
  // getTimezoneOffset is minutes behind UTC: 300 is UTC-5, -330 is UTC+5:30.
  class Zoned extends Date {
    constructor(offset) {
      super(2026, 0, 2, 3, 4, 5);
      this.offset = offset;
    }
    getTimezoneOffset() {
      return this.offset;
    }
  }
  const zone = (offset) => isoNow(new Zoned(offset)).slice(19);
  assert.strictEqual(zone(300), '-05:00');
  assert.strictEqual(zone(-60), '+01:00');
  assert.strictEqual(zone(-330), '+05:30');
  assert.strictEqual(zone(570), '-09:30');
  assert.strictEqual(zone(0), '+00:00');
  assert.strictEqual(isoNow(new Zoned(-330)).slice(0, 19), '2026-01-02T03:04:05');
});
