// orc automerge: opt-in Light-tier auto-merge. Every test uses a temp git repo, a temp ORC_DATA_DIR,
// ORC_AUTOMERGE_SETTLE_MS=0 and a fake gh script via ORC_TOOL_BIN_GH (except the empty-PATH missing-gh test);
// no test touches the real ~/.orc/config.json or runs the real gh.
import { test } from 'node:test';
import { isolateHome } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { main } from '../tools/orc.mjs';
import {
  LOG_HEADER,
  PR_VIEW_FIELDS,
  countMerges,
  baseBranchName,
  parsePrUrlRepo,
  parseSettleMs,
  evaluateFiles,
  evaluateMergeability,
  evaluateChecks,
  sanitizeRefuter,
  repoLabel,
  formatLogLine,
  runAutomerge,
} from '../tools/lib/automerge.mjs';

// No test in this file can reach the real home folder.
isolateHome();

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORC = path.join(REPO, 'tools', 'orc.mjs');
const tempDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `orc-am-${name}-`));
const CLEANUP = [];
process.on('exit', () => {
  for (const d of CLEANUP) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on exit.
    }
  }
});
function mkTemp(name) {
  const d = tempDir(name);
  CLEANUP.push(d);
  return d;
}

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

// Fake gh executable: records every invocation's argv to AUTOMERGE_GH_LOG and answers the four distinct
// view calls (first full view, ready-failure view, second full view, final state view) independently from
// AUTOMERGE_GH_SCENARIO. Also supports side-effect hooks to inspect lock/log state or inject mid-run faults.
const GH_STUB = `import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const logPath = process.env.AUTOMERGE_GH_LOG;
const prevCalls = fs.existsSync(logPath)
  ? fs.readFileSync(logPath, 'utf8').trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l))
  : [];
fs.appendFileSync(logPath, JSON.stringify(argv) + '\\n');
const sc = JSON.parse(fs.readFileSync(process.env.AUTOMERGE_GH_SCENARIO, 'utf8'));

function runHook(hook) {
  if (!hook) return;
  if (hook.snapshot) {
    const logFile = path.join(process.env.ORC_DATA_DIR, 'log', 'automerge.md');
    const lockFile = path.join(process.env.ORC_DATA_DIR, 'log', 'automerge.lock');
    const snap = {
      argv,
      lockExists: fs.existsSync(lockFile),
      lockText: fs.existsSync(lockFile) ? fs.readFileSync(lockFile, 'utf8') : null,
      logExists: fs.existsSync(logFile),
      logText: fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : null,
    };
    fs.appendFileSync(hook.snapshot, JSON.stringify(snap) + '\\n');
  }
  if (hook.appendRow) {
    const logFile = path.join(process.env.ORC_DATA_DIR, 'log', 'automerge.md');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, hook.appendRow);
  }
  if (hook.corruptGitConfig) {
    fs.writeFileSync(path.join(process.cwd(), '.git', 'config'), '[remote "origin"\\n');
  }
  if (hook.breakGitHead) {
    fs.writeFileSync(path.join(process.cwd(), '.git', 'HEAD'), 'ref: refs/heads/no-such-branch\\n');
  }
  if (hook.replaceLogWithDir) {
    const logFile = path.join(process.env.ORC_DATA_DIR, 'log', 'automerge.md');
    fs.rmSync(logFile, { recursive: true, force: true });
    fs.mkdirSync(logFile, { recursive: true });
    fs.writeFileSync(path.join(logFile, 'blocker.txt'), 'blocks rename\\n');
  }
}

function respondJson(obj, exitCode, stderr, raw) {
  if (stderr) process.stderr.write(stderr);
  if (exitCode !== undefined && exitCode !== 0) process.exit(exitCode);
  if (raw !== undefined) {
    process.stdout.write(raw);
    process.exit(0);
  }
  process.stdout.write(JSON.stringify(obj) + '\\n');
  process.exit(0);
}

if (argv[0] === 'pr' && argv[1] === 'view') {
  const fields = argv[3] === '--json' ? argv[4] : '';
  if (fields === 'state,isDraft') {
    runHook(sc.onReadyView);
    respondJson(
      sc.readyView !== undefined ? sc.readyView : { state: 'OPEN', isDraft: true },
      sc.readyViewExit,
      sc.readyViewStderr,
      sc.readyViewRaw,
    );
  }
  if (fields === 'state,headRefOid') {
    runHook(sc.onFinalView);
    const defaultFinal = {
      state: sc.mergeExit && sc.mergeExit !== 0 ? 'OPEN' : 'MERGED',
      headRefOid: sc.view?.headRefOid ?? '',
    };
    respondJson(
      sc.finalView !== undefined ? sc.finalView : defaultFinal,
      sc.finalViewExit,
      sc.finalViewStderr,
      sc.finalViewRaw,
    );
  }
  // Full view: distinguish 1st full view from 2nd full view.
  const priorFullViews = prevCalls.filter(
    (c) => c[0] === 'pr' && c[1] === 'view' && c[3] === '--json' && c[4] !== 'state,isDraft' && c[4] !== 'state,headRefOid',
  ).length;
  if (priorFullViews === 0) {
    runHook(sc.onFirstView);
    respondJson(sc.view, sc.viewExit, sc.viewStderr, sc.viewRaw);
  }
  runHook(sc.onSecondView);
  const defaultSecond = sc.view ? { ...sc.view, isDraft: false } : sc.view;
  respondJson(
    sc.secondView !== undefined ? sc.secondView : defaultSecond,
    sc.secondViewExit,
    sc.secondViewStderr,
    sc.secondViewRaw,
  );
}
if (argv[0] === 'pr' && argv[1] === 'ready') {
  if (argv.includes('--undo')) {
    runHook(sc.onUndo);
    if (sc.undoStderr) process.stderr.write(sc.undoStderr);
    process.exit(sc.undoExit ?? 0);
  }
  runHook(sc.onReady);
  if (sc.readyStderr) process.stderr.write(sc.readyStderr);
  process.exit(sc.readyExit ?? 0);
}
if (argv[0] === 'pr' && argv[1] === 'merge') {
  runHook(sc.onMerge);
  if (sc.mergeStderr) process.stderr.write(sc.mergeStderr);
  process.exit(sc.mergeExit ?? 0);
}
process.stderr.write('fake gh: unexpected call ' + argv.join(' ') + '\\n');
process.exit(2);
`;

// Real CheckRun shape captured from `gh pr view --json ... statusCheckRollup`, including duplicate check names
// (one run for push, one for pull_request).
function checkRun(name, { status = 'COMPLETED', conclusion = 'SUCCESS', workflowName = 'test', id = 1 } = {}) {
  return {
    __typename: 'CheckRun',
    completedAt: status === 'COMPLETED' ? '2026-12-03T18:05:07Z' : '0001-01-01T00:00:00Z',
    conclusion,
    detailsUrl: `https://example.invalid/${id}`,
    name,
    startedAt: '2026-12-03T18:04:08Z',
    status,
    workflowName,
  };
}

function passingRollup() {
  return [
    checkRun('node (ubuntu-latest)', { id: 1 }),
    checkRun('node (ubuntu-latest)', { id: 2 }),
    checkRun('node (windows-latest)', { id: 3 }),
    checkRun('node (windows-latest)', { id: 4 }),
    checkRun('worklog', { id: 5 }),
    checkRun('worklog', { id: 6 }),
  ];
}

// Real file entry shape captured from `gh pr view 81 --json files,changedFiles`.
function ghFile(filePath, { additions = 1, deletions = 0, changeType = 'MODIFIED' } = {}) {
  return { path: filePath, additions, deletions, changeType };
}

// Real open draft PR fixture with CI still running (data precondition shape captured 2026-12-03).
function runningDraftPr(headRefOid) {
  return {
    baseRefName: 'main',
    changedFiles: 1,
    files: [ghFile('CHANGELOG.md', { additions: 1, deletions: 0, changeType: 'MODIFIED' })],
    headRefOid,
    isDraft: true,
    mergeable: 'MERGEABLE',
    reviewDecision: '',
    state: 'OPEN',
    url: 'https://github.com/Co0pDawg/Orc-istration/pull/81',
    statusCheckRollup: [
      checkRun('node (ubuntu-latest)', { status: 'COMPLETED', conclusion: 'SUCCESS', id: 1 }),
      checkRun('node (windows-latest)', { status: 'IN_PROGRESS', conclusion: '', id: 2 }),
      checkRun('worklog', { status: 'IN_PROGRESS', conclusion: '', id: 3 }),
    ],
  };
}

function passingPr(headRefOid, overrides = {}) {
  return {
    baseRefName: 'main',
    changedFiles: 1,
    files: [ghFile('docs/notes.md')],
    headRefOid,
    isDraft: true,
    mergeable: 'MERGEABLE',
    reviewDecision: '',
    state: 'OPEN',
    url: 'https://github.com/Co0pDawg/Orc-istration/pull/81',
    statusCheckRollup: passingRollup(),
    ...overrides,
  };
}

function createFixture({
  config = { version: 1, autoMerge: { tier: 'light', limit: 3 } },
  branchFiles = { 'docs/notes.md': 'updated docs\n' },
  originUrl = 'https://github.com/Co0pDawg/Orc-istration.git',
  scenario = null,
} = {}) {
  const root = mkTemp('case');
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  if (config !== null) {
    fs.writeFileSync(path.join(data, 'config.json'), typeof config === 'string' ? config : JSON.stringify(config));
  }
  const repo = path.join(root, 'sample-repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n');
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs/notes.md'), 'seed docs\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  if (originUrl) {
    git(repo, 'remote', 'add', 'origin', originUrl);
  }
  // Create refs/remotes/origin/main at the base commit so default `--base origin/main` works without network.
  const baseSha = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'update-ref', 'refs/remotes/origin/main', baseSha);
  git(repo, 'switch', '-q', '-c', 'feat/docs');

  if (branchFiles && Object.keys(branchFiles).length) {
    for (const [rel, content] of Object.entries(branchFiles)) {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'branch change');
  }
  const headSha = git(repo, 'rev-parse', 'HEAD').trim();

  const ghScript = path.join(root, 'fake-gh.mjs');
  const ghLog = path.join(root, 'gh-calls.jsonl');
  const ghScenario = path.join(root, 'gh-scenario.json');
  fs.writeFileSync(ghScript, GH_STUB);
  const defaultFiles = Object.keys(branchFiles ?? {}).map((p) => ghFile(p));
  const setScenario = (sc) => {
    if (fs.existsSync(ghLog)) fs.unlinkSync(ghLog);
    fs.writeFileSync(ghScenario, JSON.stringify(sc));
  };
  setScenario(
    scenario ?? {
      view: passingPr(headSha, defaultFiles.length ? { files: defaultFiles, changedFiles: defaultFiles.length } : {}),
    },
  );

  const ghCalls = () =>
    fs.existsSync(ghLog)
      ? fs
          .readFileSync(ghLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];

  const runCli = (extraArgs = [], { env: extraEnv = {}, unsetEnv = [], repoDir = repo } = {}) => {
    const env = {
      ...process.env,
      ORC_DATA_DIR: data,
      ORC_TOOL_BIN_GH: ghScript,
      ORC_AUTOMERGE_SETTLE_MS: '0',
      AUTOMERGE_GH_LOG: ghLog,
      AUTOMERGE_GH_SCENARIO: ghScenario,
      ...extraEnv,
    };
    for (const k of unsetEnv) delete env[k];
    const args = [ORC, 'automerge'];
    if (repoDir !== null) args.push('--repo-dir', repoDir);
    args.push(...extraArgs);
    const r = spawnSync(process.execPath, args, {
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 60000,
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  const lockFile = path.join(data, 'log', 'automerge.lock');
  const logFile = path.join(data, 'log', 'automerge.md');
  return { root, data, repo, baseSha, headSha, ghScript, ghLog, ghScenario, lockFile, logFile, setScenario, ghCalls, runCli };
}

// ---------- pure helpers ----------

test('pure helpers: countMerges, baseBranchName, parsePrUrlRepo, parseSettleMs, evaluateChecks, sanitizeRefuter, repoLabel, formatLogLine', () => {
  assert.strictEqual(countMerges(''), 0);
  assert.strictEqual(countMerges(`${LOG_HEADER}\n`), 0);
  assert.strictEqual(
    countMerges(
      `${LOG_HEADER}\n2026-12-03T13:00:00-05:00 | o/r | #1 | abc1234 | 1 paths | merge | merged | ok\n2026-12-03T13:01:00-05:00 | o/r | #2 | def5678 | 1 paths | merge | pending | ok\n\n`,
    ),
    2,
  );
  assert.strictEqual(countMerges(`# Log\n| time | repo |\n| --- | --- |\nline1\nline2\n`), 2);

  assert.strictEqual(baseBranchName('origin/main'), 'main');
  assert.strictEqual(baseBranchName('origin/release/1.0'), 'release/1.0');
  assert.strictEqual(baseBranchName('refs/remotes/origin/main'), 'main');
  assert.strictEqual(baseBranchName('refs/heads/develop'), 'develop');
  assert.strictEqual(baseBranchName('upstream/main', ['origin', 'upstream']), 'main');
  assert.strictEqual(baseBranchName('release/1.0', ['origin']), 'release/1.0');
  assert.strictEqual(baseBranchName('main'), 'main');

  assert.strictEqual(parsePrUrlRepo('https://github.com/Co0pDawg/Orc-istration/pull/81'), 'Co0pDawg/Orc-istration');
  assert.strictEqual(parsePrUrlRepo('https://ghe.example.com/org-a/repo.b/pull/12/files'), 'org-a/repo.b');
  assert.strictEqual(parsePrUrlRepo('http://github.com/o/r/pull/1'), null);
  assert.strictEqual(parsePrUrlRepo('not-a-url'), null);
  assert.strictEqual(parsePrUrlRepo(null), null);

  assert.strictEqual(parseSettleMs({}), 10000);
  assert.strictEqual(parseSettleMs({ ORC_AUTOMERGE_SETTLE_MS: '0' }), 0);
  assert.strictEqual(parseSettleMs({ ORC_AUTOMERGE_SETTLE_MS: '60000' }), 60000);
  assert.ok(Number.isNaN(parseSettleMs({ ORC_AUTOMERGE_SETTLE_MS: '' })));
  assert.ok(Number.isNaN(parseSettleMs({ ORC_AUTOMERGE_SETTLE_MS: '-1' })));
  assert.ok(Number.isNaN(parseSettleMs({ ORC_AUTOMERGE_SETTLE_MS: '60001' })));
  assert.ok(Number.isNaN(parseSettleMs({ ORC_AUTOMERGE_SETTLE_MS: '1.5' })));
  assert.ok(Number.isNaN(parseSettleMs({ ORC_AUTOMERGE_SETTLE_MS: 'abc' })));

  assert.strictEqual(evaluateChecks([]).ok, false);
  assert.strictEqual(evaluateChecks([]).reason, 'no CI checks on the PR head');
  assert.strictEqual(evaluateChecks(null).ok, false);
  // All SKIPPED / NEUTRAL refuses.
  assert.deepStrictEqual(
    evaluateChecks([
      checkRun('a', { conclusion: 'SKIPPED' }),
      checkRun('b', { conclusion: 'NEUTRAL' }),
    ]),
    { ok: false, reason: 'no check succeeded (all skipped or neutral)', total: 2, failed: 0 },
  );
  // At least one CheckRun SUCCESS or StatusContext SUCCESS alongside SKIPPED/NEUTRAL passes.
  assert.deepStrictEqual(
    evaluateChecks([
      checkRun('a', { conclusion: 'SUCCESS' }),
      checkRun('b', { conclusion: 'NEUTRAL' }),
      checkRun('c', { conclusion: 'SKIPPED' }),
      { __typename: 'StatusContext', context: 'ci/lint', state: 'SUCCESS' },
    ]),
    { ok: true, passed: 4 },
  );
  assert.deepStrictEqual(
    evaluateChecks([
      checkRun('a', { conclusion: 'SKIPPED' }),
      { __typename: 'StatusContext', context: 'ci/lint', state: 'SUCCESS' },
    ]),
    { ok: true, passed: 2 },
  );
  const fourBad = evaluateChecks([
    checkRun('c1', { conclusion: 'FAILURE' }),
    checkRun('c2', { status: 'QUEUED', conclusion: '' }),
    { __typename: 'StatusContext', context: 'c3', state: 'ERROR' },
    { __typename: 'Mystery', name: 'c4' },
  ]);
  assert.strictEqual(fourBad.ok, false);
  assert.match(fourBad.reason, /c1 \(FAILURE\), c2 \(QUEUED\), c3 \(ERROR\) and 1 more/);

  assert.strictEqual(sanitizeRefuter('ACCEPT\nmutation | ok\r\ndone'), 'ACCEPT mutation   ok done');
  assert.strictEqual(sanitizeRefuter('ACCEPT\twith\u001b[31mcolor'), 'ACCEPT with [31mcolor');
  assert.strictEqual(sanitizeRefuter(' | \t\r\n '), '');
  assert.strictEqual(repoLabel('https://github.com/Co0pDawg/Orc-istration.git', '/tmp/foo'), 'Co0pDawg/Orc-istration');
  assert.strictEqual(repoLabel('git@github.com:Co0pDawg/Orc-istration.git', '/tmp/foo'), 'Co0pDawg/Orc-istration');
  assert.strictEqual(
    repoLabel('https://github.com/other/remote.git', '/tmp/foo', 'https://github.com/pr-owner/pr-repo/pull/5'),
    'pr-owner/pr-repo',
  );
  assert.strictEqual(repoLabel('', '/tmp/sample-folder'), 'sample-folder');

  const line = formatLogLine({
    time: '2026-12-03T13:10:00-05:00',
    repoName: 'Co0pDawg/Orc-istration',
    pr: 42,
    headOid: 'f279e48169aca8806175232e57eabb10b2b9c89a',
    pathCount: 2,
    method: 'squash',
    status: 'pending',
    refuter: 'ACCEPT\nmutated | passed',
  });
  assert.strictEqual(
    line,
    '2026-12-03T13:10:00-05:00 | Co0pDawg/Orc-istration | #42 | f279e48 | 2 paths | squash | pending | ACCEPT mutated   passed',
  );
  assert.strictEqual(line.includes('\n'), false);
  assert.strictEqual(line.split(' | ').length, 8);
});

test('evaluateMergeability: MERGEABLE + empty/null/APPROVED pass; UNKNOWN, CONFLICTING, REVIEW_REQUIRED, CHANGES_REQUESTED, missing refuse', () => {
  assert.deepStrictEqual(evaluateMergeability({ mergeable: 'MERGEABLE', reviewDecision: '' }), { ok: true });
  assert.deepStrictEqual(evaluateMergeability({ mergeable: 'MERGEABLE', reviewDecision: null }), { ok: true });
  assert.deepStrictEqual(evaluateMergeability({ mergeable: 'MERGEABLE', reviewDecision: 'APPROVED' }), { ok: true });

  assert.deepStrictEqual(evaluateMergeability({ mergeable: 'UNKNOWN', reviewDecision: '' }), {
    ok: false,
    reason: 'mergeability not computed yet; run again',
  });
  assert.deepStrictEqual(evaluateMergeability({ mergeable: 'CONFLICTING', reviewDecision: '' }), {
    ok: false,
    reason: 'PR is not mergeable (CONFLICTING)',
  });
  assert.deepStrictEqual(evaluateMergeability({ reviewDecision: '' }), {
    ok: false,
    reason: 'PR is not mergeable (missing)',
  });
  assert.deepStrictEqual(evaluateMergeability({ mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED' }), {
    ok: false,
    reason: 'PR review decision blocks merge (REVIEW_REQUIRED)',
  });
  assert.deepStrictEqual(evaluateMergeability({ mergeable: 'MERGEABLE', reviewDecision: 'CHANGES_REQUESTED' }), {
    ok: false,
    reason: 'PR review decision blocks merge (CHANGES_REQUESTED)',
  });
  assert.deepStrictEqual(evaluateMergeability({ mergeable: 'MERGEABLE' }), {
    ok: false,
    reason: 'PR review decision blocks merge (missing)',
  });
});

test('evaluateFiles: real Light/non-Light paths, PR #81 shape, duplicates, truncation, renames, missing/malformed fields', () => {
  assert.deepStrictEqual(
    evaluateFiles({
      changedFiles: 4,
      files: [
        ghFile('README.md', { changeType: 'MODIFIED' }),
        ghFile('docs/cli.md', { changeType: 'ADDED' }),
        ghFile('tests/orc.test.mjs', { changeType: 'DELETED' }),
        ghFile('CHANGELOG.md', { changeType: 'MODIFIED' }),
      ],
    }),
    { ok: true, count: 4 },
  );

  // Duplicate path in GitHub file list refuses.
  assert.deepStrictEqual(
    evaluateFiles({
      changedFiles: 2,
      files: [ghFile('docs/notes.md'), ghFile('docs/notes.md')],
    }),
    { ok: false, reason: 'duplicate path in GitHub file list: docs/notes.md' },
  );

  // Shaped like PR #81: must read as not Light because of core/AGENTS.md.
  const pr81 = {
    changedFiles: 9,
    files: [
      ghFile('CHANGELOG.md', { additions: 1, deletions: 0, changeType: 'MODIFIED' }),
      ghFile('core/AGENTS.md', { additions: 1, deletions: 1, changeType: 'MODIFIED' }),
      ghFile('tests/golden/antigravity/.gemini/AGENTS.md', { additions: 1, deletions: 1, changeType: 'MODIFIED' }),
      ghFile('tests/golden/claude-code/.claude/CLAUDE.md', { additions: 1, deletions: 1, changeType: 'MODIFIED' }),
      ghFile('tests/golden/claude-code/.claude/AGENTS.md', { additions: 1, deletions: 1, changeType: 'MODIFIED' }),
      ghFile('tests/golden/codex/.codex/AGENTS.md', { additions: 1, deletions: 1, changeType: 'MODIFIED' }),
      ghFile('tests/golden/cursor/.cursor/rules/orc.mdc', { additions: 1, deletions: 1, changeType: 'MODIFIED' }),
      ghFile('tests/golden/gemini-cli/.gemini/GEMINI.md', { additions: 1, deletions: 1, changeType: 'MODIFIED' }),
      ghFile('tests/golden/github-copilot/.github/copilot-instructions.md', { additions: 1, deletions: 1, changeType: 'MODIFIED' }),
    ],
  };
  const r81 = evaluateFiles(pr81);
  assert.strictEqual(r81.ok, false);
  assert.match(r81.reason, /^not tests or docs on GitHub: core\/AGENTS\.md/);

  for (const nonLight of [
    '.github/workflows/test.yml',
    'package.json',
    'tools/guard.mjs',
    'core/AGENTS.md',
    'orchestration/wrap-up.md',
    'models.json',
  ]) {
    const r = evaluateFiles({ changedFiles: 1, files: [ghFile(nonLight)] });
    assert.strictEqual(r.ok, false, nonLight);
    assert.strictEqual(r.reason, `not tests or docs on GitHub: ${nonLight}`);
  }

  const fiveNonLight = evaluateFiles({
    changedFiles: 5,
    files: [
      ghFile('.github/workflows/test.yml'),
      ghFile('package.json'),
      ghFile('tools/guard.mjs'),
      ghFile('core/AGENTS.md'),
      ghFile('models.json'),
    ],
  });
  assert.strictEqual(fiveNonLight.ok, false);
  assert.strictEqual(
    fiveNonLight.reason,
    'not tests or docs on GitHub: .github/workflows/test.yml, package.json, tools/guard.mjs and 2 more',
  );

  assert.deepStrictEqual(
    evaluateFiles({ changedFiles: 1, files: [ghFile('docs/notes.md', { changeType: 'RENAMED' })] }),
    { ok: false, reason: 'renamed or copied on GitHub: docs/notes.md; cannot check its old path' },
  );
  assert.deepStrictEqual(
    evaluateFiles({ changedFiles: 1, files: [ghFile('docs/notes.md', { changeType: 'COPIED' })] }),
    { ok: false, reason: 'renamed or copied on GitHub: docs/notes.md; cannot check its old path' },
  );
  assert.strictEqual(evaluateFiles({ changedFiles: 1, files: [{ path: 'README.md', additions: 1, deletions: 0 }] }).ok, false);
  assert.strictEqual(evaluateFiles({ changedFiles: 1, files: [ghFile('README.md', { changeType: 'CHANGED' })] }).ok, false);
  assert.deepStrictEqual(
    evaluateFiles({ changedFiles: 120, files: [ghFile('README.md')] }),
    { ok: false, reason: 'GitHub lists 1 of 120 changed files; too large to check' },
  );
  assert.strictEqual(evaluateFiles({ changedFiles: 1, files: [ghFile('README.md'), ghFile('docs/cli.md')] }).ok, false);
  assert.strictEqual(evaluateFiles({ changedFiles: 0, files: [] }).ok, false);
  assert.strictEqual(evaluateFiles({ changedFiles: 1.5, files: [ghFile('README.md')] }).ok, false);
  assert.strictEqual(evaluateFiles({ changedFiles: '1', files: [ghFile('README.md')] }).ok, false);
  assert.strictEqual(evaluateFiles({ files: [ghFile('README.md')] }).ok, false);
  assert.strictEqual(evaluateFiles({ changedFiles: 1 }).ok, false);
  assert.strictEqual(evaluateFiles({ changedFiles: 1, files: 'README.md' }).ok, false);
  assert.strictEqual(evaluateFiles({ changedFiles: 1, files: [null] }).ok, false);
  assert.strictEqual(evaluateFiles({ changedFiles: 1, files: [{ changeType: 'MODIFIED' }] }).ok, false);
  assert.strictEqual(evaluateFiles({ changedFiles: 1, files: [ghFile('   ')] }).ok, false);
});

// ---------- checks 1..4 (before gh) ----------

test('off with no config file and off with config that has no autoMerge; gh is not run and output never says stays a draft', () => {
  const noCfg = createFixture({ config: null });
  const r1 = noCfg.runCli(['--pr', '12', '--refuter', 'ACCEPT']);
  assert.strictEqual(r1.code, 1);
  assert.match(r1.out, /^REFUSED: auto-merge is off: no autoMerge in .*config\.json\r?\n$/);
  assert.strictEqual(r1.out.includes('stays a draft'), false);
  assert.match(r1.err, /^next: PR #12 was not changed by this run/m);
  assert.deepStrictEqual(noCfg.ghCalls(), [], 'gh must not run when config file is absent');

  const noKey = createFixture({ config: { version: 1, activeTools: ['claude-code'] } });
  const r2 = noKey.runCli(['--pr', '12', '--refuter', 'ACCEPT']);
  assert.strictEqual(r2.code, 1);
  assert.match(r2.out, /^REFUSED: auto-merge is off: no autoMerge in .*config\.json\r?\n$/);
  assert.strictEqual(r2.out.includes('stays a draft'), false);
  assert.match(r2.err, /^next: PR #12 was not changed by this run/m);
  assert.deepStrictEqual(noKey.ghCalls(), [], 'gh must not run when autoMerge is absent');
});

test('invalid config.json fails like other commands (not REFUSED)', () => {
  const f = createFixture({ config: { version: 1, autoMerge: { tier: 'full' } } });
  const r = f.runCli(['--pr', '12', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out, '');
  assert.match(r.err, /autoMerge\.tier: must be "light"/);
  assert.deepStrictEqual(f.ghCalls(), []);
});

test('trial limit reached refuses before gh (custom limit, pending rows counted, default limit 10, log read errors)', () => {
  const f = createFixture({ config: { version: 1, autoMerge: { tier: 'light', limit: 2 } } });
  fs.mkdirSync(path.dirname(f.logFile), { recursive: true });
  fs.writeFileSync(
    f.logFile,
    [
      LOG_HEADER,
      '2026-12-01T10:00:00-05:00 | o/r | #1 | 1111111 | 1 paths | merge | merged | ok',
      '2026-12-02T10:00:00-05:00 | o/r | #2 | 2222222 | 1 paths | merge | pending | ok',
    ].join('\n') + '\n',
  );
  const r = f.runCli(['--pr', '3', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: trial limit reached: 2 of 2 merges logged in .*automerge\.md; review them before raising autoMerge\.limit/);
  assert.match(r.err, /^next: PR #3 was not changed by this run/m);
  assert.deepStrictEqual(f.ghCalls(), []);

  // Default limit 10 when limit is omitted.
  const def = createFixture({ config: { version: 1, autoMerge: { tier: 'light' } } });
  fs.mkdirSync(path.dirname(def.logFile), { recursive: true });
  const ten = Array.from({ length: 10 }, (_, i) => `2026-12-01T10:00:0${i}-05:00 | o/r | #${i + 1} | 1111111 | 1 paths | merge | merged | ok`);
  fs.writeFileSync(def.logFile, `${LOG_HEADER}\n${ten.join('\n')}\n`);
  const rDef = def.runCli(['--pr', '11', '--refuter', 'ACCEPT']);
  assert.strictEqual(rDef.code, 1);
  assert.match(rDef.out, /^REFUSED: trial limit reached: 10 of 10 merges logged in /);
  assert.deepStrictEqual(def.ghCalls(), []);

  // Log path is a directory -> read error refuses before gh.
  const dirLog = createFixture();
  fs.mkdirSync(dirLog.logFile, { recursive: true });
  const rDir = dirLog.runCli(['--pr', '12', '--refuter', 'ACCEPT']);
  assert.strictEqual(rDir.code, 1);
  assert.match(rDir.out, /^REFUSED: cannot read auto-merge log /);
  assert.deepStrictEqual(dirLog.ghCalls(), []);

  // Parent log folder is a regular file -> refuses before gh (both dry run and --apply).
  const fileParent = createFixture();
  fs.writeFileSync(path.join(fileParent.data, 'log'), 'blocking file\n');
  const rParent = fileParent.runCli(['--pr', '13', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rParent.code, 1);
  assert.match(rParent.out, /^REFUSED: cannot read auto-merge log /);
  assert.deepStrictEqual(fileParent.ghCalls(), []);
});

test('missing --repo-dir, uncommitted changes, bad --base, product/prompt files and empty diff refuse before gh', () => {
  const fMissing = createFixture();
  const nonexistent = path.join(fMissing.root, 'no-such-repo');
  const rMissing = fMissing.runCli(['--pr', '5', '--refuter', 'ACCEPT'], { repoDir: nonexistent });
  assert.strictEqual(rMissing.code, 1);
  assert.match(rMissing.out, /does not exist/);
  assert.deepStrictEqual(fMissing.ghCalls(), []);

  const fDirty = createFixture();
  fs.writeFileSync(path.join(fDirty.repo, 'docs/notes.md'), 'dirty edit\n');
  fs.writeFileSync(path.join(fDirty.repo, 'untracked.txt'), 'untracked\n');
  const rDirty = fDirty.runCli(['--pr', '5', '--refuter', 'ACCEPT']);
  assert.strictEqual(rDirty.code, 1);
  assert.match(rDirty.out, /^REFUSED: 2 uncommitted change\(s\)/);
  assert.deepStrictEqual(fDirty.ghCalls(), []);

  const fBadBase = createFixture();
  const rBadBase = fBadBase.runCli(['--pr', '5', '--base', 'origin/nope', '--refuter', 'ACCEPT']);
  assert.strictEqual(rBadBase.code, 1);
  assert.match(rBadBase.out, /^REFUSED: git diff origin\/nope\.\.\.HEAD failed:/);
  assert.deepStrictEqual(fBadBase.ghCalls(), []);

  const prod = createFixture({ branchFiles: { 'tools/x.mjs': 'export const x = 1;\n' } });
  const rProd = prod.runCli(['--pr', '5', '--refuter', 'ACCEPT']);
  assert.strictEqual(rProd.code, 1);
  assert.match(rProd.out, /^REFUSED: not tests or docs: tools\/x\.mjs/);
  assert.deepStrictEqual(prod.ghCalls(), []);

  const prompt = createFixture({ branchFiles: { 'core/AGENTS.md': '# prompt edit\n' } });
  const rPrompt = prompt.runCli(['--pr', '5', '--refuter', 'ACCEPT']);
  assert.strictEqual(rPrompt.code, 1);
  assert.match(rPrompt.out, /^REFUSED: not tests or docs: core\/AGENTS\.md/);
  assert.deepStrictEqual(prompt.ghCalls(), []);

  const empty = createFixture({ branchFiles: {} });
  const rEmpty = empty.runCli(['--pr', '5', '--refuter', 'ACCEPT']);
  assert.strictEqual(rEmpty.code, 1);
  assert.match(rEmpty.out, /^REFUSED: no changes against origin\/main/);
  assert.deepStrictEqual(empty.ghCalls(), []);
});

// ---------- checks 5..7 (gh pr view, base/head, GitHub files, mergeability, CI) ----------

test('PR state MERGED/CLOSED, wrong base, git remote failure, git rev-parse HEAD failure, and mismatched head hash refuse', () => {
  const f = createFixture();

  f.setScenario({ view: passingPr(f.headSha, { isDraft: false, state: 'MERGED' }) });
  const rMerged = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rMerged.code, 1);
  assert.match(rMerged.out, /^REFUSED: PR #9 is MERGED, not OPEN/);
  assert.match(rMerged.err, /^next: PR #9 was not changed by this run/m);

  f.setScenario({ view: passingPr(f.headSha, { isDraft: false, state: 'CLOSED' }) });
  const rClosed = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rClosed.code, 1);
  assert.match(rClosed.out, /^REFUSED: PR #9 is CLOSED, not OPEN/);
  assert.match(rClosed.err, /^next: PR #9 was not changed by this run/m);

  // Open draft PR refused on wrong base -> next says stays a draft.
  f.setScenario({ view: passingPr(f.headSha, { baseRefName: 'develop', isDraft: true }) });
  const rBase = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rBase.code, 1);
  assert.match(rBase.out, /^REFUSED: PR #9 targets develop, not main/);
  assert.match(rBase.err, /^next: PR #9 stays a draft for the owner/m);

  // Open non-draft PR refused on wrong base -> next does NOT say stays a draft.
  f.setScenario({ view: passingPr(f.headSha, { baseRefName: 'develop', isDraft: false }) });
  const rBaseReady = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rBaseReady.code, 1);
  assert.match(rBaseReady.err, /^next: PR #9 was not changed by this run/m);

  const otherSha = 'f279e48169aca8806175232e57eabb10b2b9c89a';
  f.setScenario({ view: passingPr(otherSha) });
  const rHead = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rHead.code, 1);
  assert.match(
    rHead.out,
    new RegExp(`^REFUSED: PR #9 head ${otherSha.slice(0, 7)} does not match local HEAD ${f.headSha.slice(0, 7)}; the branch must be pushed and checked out`),
  );

  // git remote failing after gh pr view -> REFUSED.
  const fBadRemote = createFixture();
  fBadRemote.setScenario({ view: passingPr(fBadRemote.headSha), onFirstView: { corruptGitConfig: true } });
  const rBadRemote = fBadRemote.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rBadRemote.code, 1);
  assert.match(rBadRemote.out, /^REFUSED: git remote failed:/);

  // git rev-parse HEAD failing after gh pr view -> REFUSED.
  const fBadHead = createFixture();
  fBadHead.setScenario({ view: passingPr(fBadHead.headSha), onFirstView: { breakGitHead: true } });
  const rBadHead = fBadHead.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rBadHead.code, 1);
  assert.match(rBadHead.out, /^REFUSED: git rev-parse HEAD failed:/);
});

test('check ordering after 1..4: state OPEN -> base -> head -> GitHub file list -> mergeability -> CI', () => {
  const f = createFixture();
  const product = { files: [ghFile('docs/notes.md'), ghFile('tools/guard.mjs')], changedFiles: 2 };

  // Product file + CONFLICTING + failing CI -> file list refuses before mergeability and CI.
  f.setScenario({
    view: passingPr(f.headSha, {
      ...product,
      mergeable: 'CONFLICTING',
      statusCheckRollup: [checkRun('node (ubuntu-latest)', { conclusion: 'FAILURE' })],
    }),
  });
  let r = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: not tests or docs on GitHub: tools\/guard\.mjs/);

  // Mergeability failure + failing CI -> mergeability refuses before CI.
  f.setScenario({
    view: passingPr(f.headSha, {
      mergeable: 'UNKNOWN',
      statusCheckRollup: [checkRun('node (ubuntu-latest)', { conclusion: 'FAILURE' })],
    }),
  });
  r = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: mergeability not computed yet; run again');

  f.setScenario({ view: passingPr(f.headSha, { mergeable: 'CONFLICTING' }) });
  r = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: PR is not mergeable (CONFLICTING)');

  f.setScenario({ view: passingPr(f.headSha, { reviewDecision: 'REVIEW_REQUIRED' }) });
  r = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: PR review decision blocks merge (REVIEW_REQUIRED)');

  // Duplicate path in GitHub file list refuses.
  f.setScenario({
    view: passingPr(f.headSha, {
      files: [ghFile('docs/notes.md'), ghFile('docs/notes.md')],
      changedFiles: 2,
    }),
  });
  r = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: duplicate path in GitHub file list: docs/notes.md');

  // Head mismatch + product file -> head check refuses first.
  f.setScenario({ view: passingPr('f279e48169aca8806175232e57eabb10b2b9c89a', product) });
  r = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: PR #9 head f279e48 does not match local HEAD /);

  // Not OPEN + product file -> state check refuses first.
  f.setScenario({ view: passingPr(f.headSha, { ...product, isDraft: false, state: 'CLOSED' }) });
  r = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: PR #9 is CLOSED, not OPEN/);
});

test('CI refusals: empty rollup, all-SKIPPED/NEUTRAL, IN_PROGRESS with empty conclusion, FAILURE, duplicate check name failure, unknown __typename, StatusContext PENDING', () => {
  const f = createFixture();

  f.setScenario({ view: passingPr(f.headSha, { statusCheckRollup: [] }) });
  let r = f.runCli(['--pr', '10', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: no CI checks on the PR head/);

  // All SKIPPED / NEUTRAL rollup refuses.
  f.setScenario({
    view: passingPr(f.headSha, {
      statusCheckRollup: [
        checkRun('node (ubuntu-latest)', { conclusion: 'SKIPPED', id: 1 }),
        checkRun('worklog', { conclusion: 'NEUTRAL', id: 2 }),
      ],
    }),
  });
  r = f.runCli(['--pr', '10', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: no check succeeded (all skipped or neutral)');

  // Real draft PR fixture with IN_PROGRESS + conclusion: ""
  f.setScenario({ view: runningDraftPr(f.headSha) });
  r = f.runCli(['--pr', '10', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: CI checks not green: node \(windows-latest\) \(IN_PROGRESS\), worklog \(IN_PROGRESS\)/);
  assert.match(r.err, /^next: PR #10 stays a draft for the owner/m);

  f.setScenario({ view: passingPr(f.headSha, { statusCheckRollup: [checkRun('node (ubuntu-latest)', { conclusion: 'FAILURE' })] }) });
  r = f.runCli(['--pr', '10', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: CI checks not green: node \(ubuntu-latest\) \(FAILURE\)/);

  // Duplicate check names: first passes, second fails.
  f.setScenario({
    view: passingPr(f.headSha, {
      statusCheckRollup: [
        checkRun('node (ubuntu-latest)', { conclusion: 'SUCCESS', id: 1 }),
        checkRun('node (ubuntu-latest)', { conclusion: 'FAILURE', id: 2 }),
      ],
    }),
  });
  r = f.runCli(['--pr', '10', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: CI checks not green: node \(ubuntu-latest\) \(FAILURE\)/);

  f.setScenario({
    view: passingPr(f.headSha, {
      statusCheckRollup: [checkRun('ok'), { __typename: 'DeploymentCheck', name: 'deploy', state: 'SUCCESS' }],
    }),
  });
  r = f.runCli(['--pr', '10', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: CI checks not green: deploy \(unknown check type: DeploymentCheck\)/);

  f.setScenario({
    view: passingPr(f.headSha, {
      statusCheckRollup: [checkRun('ok'), { __typename: 'StatusContext', context: 'ci/check', state: 'PENDING' }],
    }),
  });
  r = f.runCli(['--pr', '10', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: CI checks not green: ci\/check \(PENDING\)/);
});

test('gh non-zero exit, non-JSON stdout, missing override (unusable), and gh not found on empty PATH refuse cleanly', async () => {
  const f = createFixture();

  f.setScenario({ viewExit: 1, viewStderr: 'GraphQL: Could not resolve to a PullRequest\nsecond line\n' });
  const r1 = f.runCli(['--pr', '77', '--refuter', 'ACCEPT']);
  assert.strictEqual(r1.code, 1);
  assert.match(r1.out, /^REFUSED: gh pr view failed: GraphQL: Could not resolve to a PullRequest/);
  assert.match(r1.err, /^next: PR #77 was not changed by this run/m);

  f.setScenario({ viewRaw: 'not json at all\n' });
  const r2 = f.runCli(['--pr', '77', '--refuter', 'ACCEPT']);
  assert.strictEqual(r2.code, 1);
  assert.match(r2.out, /^REFUSED: gh pr view returned invalid JSON/);

  // Missing ORC_TOOL_BIN_GH override file reads as unusable.
  const missingGh = path.join(f.root, 'no-such-gh.exe');
  const r3 = f.runCli(['--pr', '77', '--refuter', 'ACCEPT'], { env: { ORC_TOOL_BIN_GH: missingGh } });
  assert.strictEqual(r3.code, 1);
  assert.match(r3.out, /^REFUSED: gh is unusable:/);

  // Empty PATH and no override -> gh not found.
  const r4 = await runAutomerge({
    pr: 77,
    refuter: 'ACCEPT',
    repoDir: f.repo,
    cfg: { file: path.join(f.data, 'config.json'), config: { version: 1, autoMerge: { tier: 'light', limit: 3 } } },
    env: { ORC_DATA_DIR: f.data, PATH: '', Path: '', ORC_AUTOMERGE_SETTLE_MS: '0' },
  });
  assert.strictEqual(r4.code, 1);
  assert.strictEqual(r4.line, 'REFUSED: gh is not installed or not on PATH (set ORC_TOOL_BIN_GH to its full path)');
  assert.strictEqual(r4.next, 'PR #77 was not changed by this run');
});

// ---------- dry run vs --apply ----------

test('dry run on a passing PR runs only gh pr view, takes no lock, writes no log, and prints ELIGIBLE', () => {
  const f = createFixture({
    branchFiles: { 'docs/notes.md': 'updated\n', 'tests/new.test.mjs': 'export {};\n' },
  });
  const r = f.runCli(['--pr', '42', '--refuter', 'verdict without magic word']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(
    r.out.trim(),
    'ELIGIBLE: PR #42 (2 changed paths, all tests or docs; 6 checks passed); rerun with --apply to mark it ready and merge',
  );
  assert.match(r.err, /^next: rerun with --apply/m);
  assert.deepStrictEqual(f.ghCalls(), [
    ['pr', 'view', '42', '--json', PR_VIEW_FIELDS],
  ]);
  assert.strictEqual(fs.existsSync(f.logFile), false, 'dry run writes no log');
  assert.strictEqual(fs.existsSync(f.lockFile), false, 'dry run takes no lock');
  assert.strictEqual(fs.existsSync(path.join(f.data, 'log')), false, 'dry run creates no log folder');
});

test('GitHub file list check refuses non-Light, prompt, renamed, missing/malformed files and preserves local count on ELIGIBLE', () => {
  const repro = createFixture({ branchFiles: {} });
  git(repro.repo, 'switch', '-q', 'main');
  fs.mkdirSync(path.join(repro.repo, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(repro.repo, 'tools', 'guard.mjs'), '// unpushed product change\n');
  git(repro.repo, 'add', '-A');
  git(repro.repo, 'commit', '-q', '-m', 'unpushed product on local main');
  git(repro.repo, 'switch', '-q', '-c', 'feat/readme-only');
  fs.writeFileSync(path.join(repro.repo, 'README.md'), 'docs change only\n');
  git(repro.repo, 'add', '-A');
  git(repro.repo, 'commit', '-q', '-m', 'docs only');
  const reproHead = git(repro.repo, 'rev-parse', 'HEAD').trim();
  repro.setScenario({
    view: passingPr(reproHead, {
      baseRefName: 'main',
      changedFiles: 2,
      files: [ghFile('tools/guard.mjs', { changeType: 'ADDED' }), ghFile('README.md')],
    }),
  });
  const rRepro = repro.runCli(['--pr', '82', '--base', 'main', '--refuter', 'ACCEPT']);
  assert.strictEqual(rRepro.code, 1);
  assert.strictEqual(rRepro.out.trim(), 'REFUSED: not tests or docs on GitHub: tools/guard.mjs');

  const f = createFixture();
  f.setScenario({
    view: passingPr(f.headSha, {
      changedFiles: 2,
      files: [ghFile('CHANGELOG.md'), ghFile('core/AGENTS.md')],
    }),
  });
  let r = f.runCli(['--pr', '81', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: not tests or docs on GitHub: core/AGENTS.md');

  const noFiles = passingPr(f.headSha);
  delete noFiles.files;
  f.setScenario({ view: noFiles });
  r = f.runCli(['--pr', '83', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: gh pr view returned invalid files');

  f.setScenario({ view: passingPr(f.headSha, { files: { path: 'docs/notes.md' } }) });
  r = f.runCli(['--pr', '84', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: gh pr view returned invalid files');

  f.setScenario({ view: passingPr(f.headSha, { files: [{ additions: 1, deletions: 0, changeType: 'MODIFIED' }] }) });
  r = f.runCli(['--pr', '85', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: gh pr view returned a file entry without a path');

  f.setScenario({ view: passingPr(f.headSha, { changedFiles: 105, files: [ghFile('docs/notes.md')] }) });
  r = f.runCli(['--pr', '86', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: GitHub lists 1 of 105 changed files; too large to check');

  const noCount = passingPr(f.headSha);
  delete noCount.changedFiles;
  f.setScenario({ view: noCount });
  r = f.runCli(['--pr', '87', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: gh pr view returned invalid changedFiles');

  f.setScenario({ view: passingPr(f.headSha, { files: [ghFile('docs/notes.md', { changeType: 'RENAMED' })] }) });
  r = f.runCli(['--pr', '88', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: renamed or copied on GitHub: docs/notes.md; cannot check its old path');

  f.setScenario({ view: passingPr(f.headSha, { files: [{ path: 'docs/notes.md', additions: 1, deletions: 0 }] }) });
  r = f.runCli(['--pr', '89', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: unknown changeType on GitHub for docs\/notes\.md \(missing\); cannot check its old path/);

  // ELIGIBLE preserves local count (1 local vs 3 on GitHub).
  f.setScenario({
    view: passingPr(f.headSha, {
      changedFiles: 3,
      files: [ghFile('docs/notes.md'), ghFile('README.md'), ghFile('CHANGELOG.md')],
    }),
  });
  r = f.runCli(['--pr', '90', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(
    r.out.trim(),
    'ELIGIBLE: PR #90 (1 changed paths, all tests or docs; 6 checks passed); rerun with --apply to mark it ready and merge',
  );
});

test('--apply reserves pending row under lock before gh writes, re-checks after pr ready, confirms merge, logs GitHub repo and file count, and releases lock', () => {
  const f = createFixture({
    config: { version: 1, autoMerge: { tier: 'light', limit: 3 } },
    branchFiles: { 'docs/notes.md': 'v1\n' },
  });
  const snapFile = path.join(f.root, 'snapshots.jsonl');
  // PR URL differs from origin and GitHub file count (3) differs from local count (1): log must use PR URL & GitHub count.
  f.setScenario({
    view: passingPr(f.headSha, {
      url: 'https://github.com/UpstreamOrg/TargetRepo/pull/42',
      changedFiles: 3,
      files: [ghFile('docs/notes.md'), ghFile('README.md'), ghFile('CHANGELOG.md')],
    }),
    onReady: { snapshot: snapFile },
    onMerge: { snapshot: snapFile },
  });
  const r1 = f.runCli(['--pr', '42', '--refuter', 'ACCEPT\nmutated | killed', '--apply']);
  assert.strictEqual(r1.code, 0, r1.err);
  assert.strictEqual(r1.out.trim(), 'MERGED: PR #42 (1 of 3 trial merges)');
  assert.match(r1.err, /^next: /m);
  assert.deepStrictEqual(f.ghCalls(), [
    ['pr', 'view', '42', '--json', PR_VIEW_FIELDS],
    ['pr', 'ready', '42'],
    ['pr', 'view', '42', '--json', PR_VIEW_FIELDS],
    ['pr', 'merge', '42', '--merge', '--match-head-commit', f.headSha],
    ['pr', 'view', '42', '--json', 'state,headRefOid'],
  ]);
  for (const call of f.ghCalls()) {
    for (const forbidden of ['--admin', '--auto', '--delete-branch']) {
      assert.strictEqual(call.includes(forbidden), false, `must not pass ${forbidden}`);
    }
  }

  // Verify lock was held AND pending row was already written BEFORE pr ready and pr merge ran.
  const snaps = fs.readFileSync(snapFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(snaps.length, 2);
  for (const snap of snaps) {
    assert.strictEqual(snap.lockExists, true, 'lock must be held during GitHub write');
    assert.strictEqual(snap.logExists, true, 'pending log row must exist before GitHub write');
    assert.match(snap.logText, / \| UpstreamOrg\/TargetRepo \| #42 \| .* \| 3 paths \| merge \| pending \| ACCEPT mutated   killed/);
  }
  assert.strictEqual(fs.existsSync(f.lockFile), false, 'lock must be released after completion');

  const lines1 = fs.readFileSync(f.logFile, 'utf8').trim().split('\n');
  assert.strictEqual(lines1.length, 2, 'header plus one merge line');
  assert.strictEqual(lines1[0], LOG_HEADER);
  const parts1 = lines1[1].split(' | ');
  assert.strictEqual(parts1.length, 8);
  assert.match(parts1[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.strictEqual(parts1[1], 'UpstreamOrg/TargetRepo');
  assert.strictEqual(parts1[2], '#42');
  assert.strictEqual(parts1[3], f.headSha.slice(0, 7));
  assert.strictEqual(parts1[4], '3 paths');
  assert.strictEqual(parts1[5], 'merge');
  assert.strictEqual(parts1[6], 'merged');
  assert.strictEqual(parts1[7], 'ACCEPT mutated   killed');

  // Second merge with --method squash reports 2 of 3 and sanitises tab/ESC.
  f.setScenario({ view: passingPr(f.headSha) });
  const r2 = f.runCli(['--pr', '43', '--refuter', 'ACCEPT\tsecond\u001b[32mok', '--method', 'squash', '--apply']);
  assert.strictEqual(r2.code, 0, r2.err);
  assert.strictEqual(r2.out.trim(), 'MERGED: PR #43 (2 of 3 trial merges)');
  const lines2 = fs.readFileSync(f.logFile, 'utf8').trim().split('\n');
  assert.strictEqual(lines2.length, 3);
  const parts2 = lines2[2].split(' | ');
  assert.strictEqual(parts2[5], 'squash');
  assert.strictEqual(parts2[6], 'merged');
  assert.strictEqual(parts2[7], 'ACCEPT second [32mok');
  assert.strictEqual(lines2[2].includes('\t'), false);
  assert.strictEqual(lines2[2].includes('\u001b'), false);
  assert.strictEqual(fs.existsSync(f.lockFile), false);
});

test('--apply handles limit - 1 reaching exact limit, and seeded log without trailing newline', () => {
  const f = createFixture({ config: { version: 1, autoMerge: { tier: 'light', limit: 3 } } });
  fs.mkdirSync(path.dirname(f.logFile), { recursive: true });
  // Seed 2 rows (limit - 1) with NO trailing newline.
  fs.writeFileSync(
    f.logFile,
    [
      LOG_HEADER,
      '2026-12-01T10:00:00-05:00 | o/r | #1 | 1111111 | 1 paths | merge | merged | ok1',
      '2026-12-02T10:00:00-05:00 | o/r | #2 | 2222222 | 1 paths | merge | merged | ok2',
    ].join('\n'),
  );
  const r = f.runCli(['--pr', '3', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.out.trim(), 'MERGED: PR #3 (3 of 3 trial merges)');
  const lines = fs.readFileSync(f.logFile, 'utf8').trim().split('\n');
  assert.strictEqual(lines.length, 4, 'header plus 3 separate rows');
  assert.strictEqual(lines[2].endsWith('ok2'), true);
  assert.strictEqual(lines[3].split(' | ')[2], '#3');
  assert.strictEqual(lines[3].split(' | ')[6], 'merged');
  assert.strictEqual(countMerges(fs.readFileSync(f.logFile, 'utf8')), 3);
});

test('--apply on a non-draft PR skips pr ready and falls back to origin then folder name when PR url is absent', () => {
  const f = createFixture({ originUrl: null });
  f.setScenario({ view: passingPr(f.headSha, { isDraft: false, url: '' }) });
  const r = f.runCli(['--pr', '50', '--refuter', 'ACCEPT', '--method', 'rebase', '--apply']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.out.trim(), 'MERGED: PR #50 (1 of 3 trial merges)');
  assert.deepStrictEqual(f.ghCalls(), [
    ['pr', 'view', '50', '--json', PR_VIEW_FIELDS],
    ['pr', 'view', '50', '--json', PR_VIEW_FIELDS],
    ['pr', 'merge', '50', '--rebase', '--match-head-commit', f.headSha],
    ['pr', 'view', '50', '--json', 'state,headRefOid'],
  ]);
  const logLines = fs.readFileSync(f.logFile, 'utf8').trim().split('\n');
  assert.strictEqual(logLines[1].split(' | ')[1], 'sample-repo');
});

test('locking: stale lock refuses before GitHub writes and stays on disk; lock released on refusal and thrown error', async () => {
  const f = createFixture();
  fs.mkdirSync(path.dirname(f.lockFile), { recursive: true });
  fs.writeFileSync(f.lockFile, JSON.stringify({ pid: 99999, time: '2026-12-03T12:00:00-05:00' }) + '\n');
  const rLocked = f.runCli(['--pr', '55', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rLocked.code, 1);
  assert.strictEqual(
    rLocked.out.trim(),
    `REFUSED: another automerge run holds ${f.lockFile} (pid 99999, since 2026-12-03T12:00:00-05:00); if none is running, delete it`,
  );
  assert.deepStrictEqual(f.ghCalls(), [['pr', 'view', '55', '--json', PR_VIEW_FIELDS]]);
  assert.strictEqual(fs.existsSync(f.lockFile), true, 'stale lock must not be deleted by refusing run');

  // Remove stale lock, then verify lock is released after an inside---apply refusal.
  fs.unlinkSync(f.lockFile);
  f.setScenario({
    view: passingPr(f.headSha, { isDraft: true }),
    mergeExit: 1,
    mergeStderr: 'blocked\n',
    finalView: { state: 'OPEN', headRefOid: f.headSha },
  });
  const rRefused = f.runCli(['--pr', '56', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rRefused.code, 1);
  assert.strictEqual(fs.existsSync(f.lockFile), false, 'lock must be released after refusal inside --apply');

  // Lock is released even when an unexpected error is thrown inside --apply (try/finally).
  const fThrow = createFixture();
  await assert.rejects(
    runAutomerge({
      pr: 57,
      refuter: 'ACCEPT',
      repoDir: fThrow.repo,
      apply: true,
      settleMs: 5,
      cfg: { file: path.join(fThrow.data, 'config.json'), config: { version: 1, autoMerge: { tier: 'light', limit: 3 } } },
      env: {
        ...process.env,
        ORC_DATA_DIR: fThrow.data,
        ORC_TOOL_BIN_GH: fThrow.ghScript,
        AUTOMERGE_GH_LOG: fThrow.ghLog,
        AUTOMERGE_GH_SCENARIO: fThrow.ghScenario,
      },
      sleep: async () => {
        throw new Error('boom during settle');
      },
    }),
    /boom during settle/,
  );
  assert.strictEqual(fs.existsSync(fThrow.lockFile), false, 'lock must be released on thrown error');
});

test('gh pr ready failure: checks state,isDraft, runs --undo only when open and not draft, keeps pending row unless confirmed open draft', () => {
  // 1. Follow-up shows OPEN & isDraft: true -> no --undo, removes pending row, next says stays a draft.
  const fStillDraft = createFixture();
  fStillDraft.setScenario({
    view: passingPr(fStillDraft.headSha, { isDraft: true }),
    readyExit: 1,
    readyStderr: 'forbidden\n',
    readyView: { state: 'OPEN', isDraft: true },
  });
  const r1 = fStillDraft.runCli(['--pr', '63', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r1.code, 1);
  assert.strictEqual(r1.out.trim(), 'REFUSED: gh pr ready failed: forbidden; PR is still a draft');
  assert.match(r1.err, /^next: PR #63 stays a draft for the owner/m);
  assert.deepStrictEqual(fStillDraft.ghCalls(), [
    ['pr', 'view', '63', '--json', PR_VIEW_FIELDS],
    ['pr', 'ready', '63'],
    ['pr', 'view', '63', '--json', 'state,isDraft'],
  ]);
  assert.strictEqual(countMerges(fs.readFileSync(fStillDraft.logFile, 'utf8')), 0);
  assert.strictEqual(fs.existsSync(fStillDraft.lockFile), false);

  // 2. Follow-up shows OPEN & isDraft: false -> runs --undo; undo succeeds -> removes pending row, next says stays a draft.
  const fUndone = createFixture();
  fUndone.setScenario({
    view: passingPr(fUndone.headSha, { isDraft: true }),
    readyExit: 1,
    readyStderr: 'client timeout\n',
    readyView: { state: 'OPEN', isDraft: false },
  });
  const r2 = fUndone.runCli(['--pr', '64', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r2.code, 1);
  assert.strictEqual(r2.out.trim(), 'REFUSED: gh pr ready failed: client timeout; PR had become ready and was returned to draft');
  assert.match(r2.err, /^next: PR #64 stays a draft for the owner/m);
  assert.deepStrictEqual(fUndone.ghCalls(), [
    ['pr', 'view', '64', '--json', PR_VIEW_FIELDS],
    ['pr', 'ready', '64'],
    ['pr', 'view', '64', '--json', 'state,isDraft'],
    ['pr', 'ready', '64', '--undo'],
  ]);
  assert.strictEqual(countMerges(fs.readFileSync(fUndone.logFile, 'utf8')), 0);

  // 3. Follow-up shows OPEN & isDraft: false, and --undo fails -> keeps pending row, next tells user to check & update/delete.
  const fUndoFail = createFixture({ config: { version: 1, autoMerge: { tier: 'light', limit: 1 } } });
  fUndoFail.setScenario({
    view: passingPr(fUndoFail.headSha, { isDraft: true }),
    readyExit: 1,
    readyStderr: 'client timeout\n',
    readyView: { state: 'OPEN', isDraft: false },
    undoExit: 1,
    undoStderr: 'rate limited\n',
  });
  const r3 = fUndoFail.runCli(['--pr', '65', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r3.code, 1);
  assert.match(r3.out, /^REFUSED: gh pr ready failed: client timeout; PR became ready and returning it to draft failed: rate limited; pending row kept in /);
  assert.match(r3.err, /^next: .*check PR #65 on GitHub.*set the pending row in .*automerge\.md to merged or delete it/m);
  assert.strictEqual(countMerges(fs.readFileSync(fUndoFail.logFile, 'utf8')), 1);
  // Kept pending row counts toward the limit on the next run!
  const rNext = fUndoFail.runCli(['--pr', '66', '--refuter', 'ACCEPT']);
  assert.strictEqual(rNext.code, 1);
  assert.match(rNext.out, /^REFUSED: trial limit reached: 1 of 1 merges logged/);

  // 4. Follow-up shows MERGED -> never runs --undo, keeps pending row.
  const fReadyMerged = createFixture();
  fReadyMerged.setScenario({
    view: passingPr(fReadyMerged.headSha, { isDraft: true }),
    readyExit: 1,
    readyStderr: 'lost response\n',
    readyView: { state: 'MERGED', isDraft: false },
  });
  const r4 = fReadyMerged.runCli(['--pr', '67', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r4.code, 1);
  assert.match(r4.out, /^REFUSED: gh pr ready failed: lost response; PR #67 is now MERGED; pending row kept in /);
  assert.strictEqual(fReadyMerged.ghCalls().some((c) => c.includes('--undo')), false);
  assert.strictEqual(countMerges(fs.readFileSync(fReadyMerged.logFile, 'utf8')), 1);

  // 5. Follow-up fails -> never runs --undo, keeps pending row.
  const fReadyViewFail = createFixture();
  fReadyViewFail.setScenario({
    view: passingPr(fReadyViewFail.headSha, { isDraft: true }),
    readyExit: 1,
    readyStderr: 'lost response\n',
    readyViewExit: 1,
    readyViewStderr: 'network down\n',
  });
  const r5 = fReadyViewFail.runCli(['--pr', '68', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r5.code, 1);
  assert.match(r5.out, /^REFUSED: gh pr ready failed: lost response; could not confirm draft state \(network down\); pending row kept in /);
  assert.strictEqual(fReadyViewFail.ghCalls().some((c) => c.includes('--undo')), false);
  assert.strictEqual(countMerges(fs.readFileSync(fReadyViewFail.logFile, 'utf8')), 1);
});

test('the count is taken again under the lock: a row added after the first read refuses before any GitHub write', () => {
  const f = createFixture({ config: { version: 1, autoMerge: { tier: 'light', limit: 3 } } });
  fs.mkdirSync(path.dirname(f.logFile), { recursive: true });
  fs.writeFileSync(
    f.logFile,
    [
      LOG_HEADER,
      '2026-12-01T10:00:00-05:00 | o/r | #1 | 1111111 | 1 paths | merge | merged | ok1',
      '2026-12-02T10:00:00-05:00 | o/r | #2 | 2222222 | 1 paths | merge | merged | ok2',
    ].join('\n') + '\n',
  );
  // Another run takes the last slot between this run's first read (2 of 3) and its lock.
  f.setScenario({
    view: passingPr(f.headSha, { isDraft: true }),
    onFirstView: { appendRow: '2026-12-03T10:00:00-05:00 | o/r | #9 | 9999999 | 1 paths | merge | pending | other run\n' },
  });
  const r = f.runCli(['--pr', '3', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: trial limit reached: 3 of 3 merges logged in .*automerge\.md/);
  assert.deepStrictEqual(f.ghCalls(), [['pr', 'view', '3', '--json', PR_VIEW_FIELDS]], 'no pr ready or pr merge');
  assert.strictEqual(countMerges(fs.readFileSync(f.logFile, 'utf8')), 3, 'no row added by this run');
  assert.strictEqual(fs.existsSync(f.lockFile), false, 'lock released');
});

test('second view fails and the undo fails too: the pending row is kept and the output says so', () => {
  const f = createFixture();
  f.setScenario({
    view: passingPr(f.headSha, { isDraft: true }),
    secondViewExit: 1,
    secondViewStderr: 'network down\n',
    undoExit: 1,
    undoStderr: 'undo refused\n',
  });
  const r = f.runCli(['--pr', '72', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r.code, 1);
  assert.match(
    r.out,
    /^REFUSED: after marking ready: gh pr view failed: network down; returning PR to draft also failed: undo refused; pending row kept in .*automerge\.md/,
  );
  assert.match(r.err, /^next: returning PR #72 to draft failed; check PR #72 on GitHub/m);
  assert.doesNotMatch(r.out + r.err, /stays a draft/);
  assert.strictEqual(countMerges(fs.readFileSync(f.logFile, 'utf8')), 1, 'pending row kept');
  assert.strictEqual(fs.existsSync(f.lockFile), false, 'lock released');
});

test('a PR that was ready and is a draft at the second view is reported as changed outside this run', () => {
  const f = createFixture();
  f.setScenario({
    view: passingPr(f.headSha, { isDraft: false }),
    secondView: passingPr(f.headSha, { isDraft: true }),
  });
  const r = f.runCli(['--pr', '74', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: on re-check: PR #74 was ready and is now a draft (changed outside this run)');
  assert.doesNotMatch(r.out, /stays ready|still a draft/);
  assert.match(r.err, /^next: PR #74 was not changed by this run/m);
  assert.strictEqual(f.ghCalls().some((c) => c[1] === 'ready' || c[1] === 'merge'), false, 'no GitHub write');
  assert.strictEqual(countMerges(fs.readFileSync(f.logFile, 'utf8')), 0, 'pending row removed');
});

test('a merge call that exited 0 is never described as a failed merge', () => {
  // Exit 0, then CLOSED: the row is removed.
  const fClosed = createFixture();
  fClosed.setScenario({
    view: passingPr(fClosed.headSha, { isDraft: true }),
    finalView: { state: 'CLOSED', headRefOid: fClosed.headSha },
  });
  const rClosed = fClosed.runCli(['--pr', '75', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rClosed.code, 1);
  assert.strictEqual(rClosed.out.trim(), 'REFUSED: gh pr merge exited 0; PR #75 is CLOSED');
  assert.strictEqual(countMerges(fs.readFileSync(fClosed.logFile, 'utf8')), 0);

  // Exit 0, then the state read fails: the row is kept.
  const fErr = createFixture();
  fErr.setScenario({
    view: passingPr(fErr.headSha, { isDraft: true }),
    finalViewExit: 1,
    finalViewStderr: 'network down\n',
  });
  const rErr = fErr.runCli(['--pr', '76', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rErr.code, 1);
  assert.strictEqual(rErr.out.trim(), 'REFUSED: gh pr merge exited 0; could not confirm the state of PR #76: network down');
  assert.strictEqual(countMerges(fs.readFileSync(fErr.logFile, 'utf8')), 1);

  // Exit 0, then invalid JSON: the row is kept.
  const fJson = createFixture();
  fJson.setScenario({
    view: passingPr(fJson.headSha, { isDraft: true }),
    finalViewRaw: 'not json\n',
  });
  const rJson = fJson.runCli(['--pr', '77', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rJson.code, 1);
  assert.strictEqual(
    rJson.out.trim(),
    'REFUSED: gh pr merge exited 0; could not confirm the state of PR #77: gh pr view returned invalid JSON',
  );
  assert.strictEqual(countMerges(fs.readFileSync(fJson.logFile, 'utf8')), 1);
  for (const r of [rClosed, rErr, rJson]) assert.doesNotMatch(r.out, /merge failed/);
});

test('second full view after pr ready: differing CI, base, files, or isDraft still true undoes and refuses; MERGED skips undo', () => {
  const cases = [
    [
      'CI now IN_PROGRESS',
      (sha) => passingPr(sha, { isDraft: false, statusCheckRollup: [checkRun('ready-gate', { status: 'IN_PROGRESS', conclusion: '' })] }),
      /REFUSED: after marking ready: CI checks not green: ready-gate \(IN_PROGRESS\); PR returned to draft/,
    ],
    [
      'base changed',
      (sha) => passingPr(sha, { isDraft: false, baseRefName: 'develop' }),
      /REFUSED: after marking ready: PR #71 targets develop, not main \(from --base origin\/main\); PR returned to draft/,
    ],
    [
      'product file added',
      (sha) => passingPr(sha, { isDraft: false, changedFiles: 2, files: [ghFile('docs/notes.md'), ghFile('tools/guard.mjs')] }),
      /REFUSED: after marking ready: not tests or docs on GitHub: tools\/guard\.mjs; PR returned to draft/,
    ],
    [
      'isDraft still true',
      (sha) => passingPr(sha, { isDraft: true }),
      /REFUSED: after marking ready: PR #71 is still a draft; PR returned to draft/,
    ],
  ];

  for (const [label, makeSecond, pattern] of cases) {
    const f = createFixture();
    f.setScenario({
      view: passingPr(f.headSha, { isDraft: true }),
      secondView: makeSecond(f.headSha),
    });
    const r = f.runCli(['--pr', '71', '--refuter', 'ACCEPT', '--apply']);
    assert.strictEqual(r.code, 1, label);
    assert.match(r.out, pattern, label);
    assert.match(r.err, /^next: PR #71 stays a draft for the owner/m, label);
    assert.deepStrictEqual(
      f.ghCalls(),
      [
        ['pr', 'view', '71', '--json', PR_VIEW_FIELDS],
        ['pr', 'ready', '71'],
        ['pr', 'view', '71', '--json', PR_VIEW_FIELDS],
        ['pr', 'ready', '71', '--undo'],
      ],
      label,
    );
    assert.strictEqual(countMerges(fs.readFileSync(f.logFile, 'utf8')), 0, `${label}: pending row removed`);
    assert.strictEqual(fs.existsSync(f.lockFile), false, `${label}: lock released`);
  }

  // Second view shows MERGED -> never runs --undo, keeps pending row.
  const fMerged2 = createFixture();
  fMerged2.setScenario({
    view: passingPr(fMerged2.headSha, { isDraft: true }),
    secondView: passingPr(fMerged2.headSha, { isDraft: false, state: 'MERGED' }),
  });
  const rMerged2 = fMerged2.runCli(['--pr', '72', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rMerged2.code, 1);
  assert.match(rMerged2.out, /^REFUSED: after marking ready: PR #72 is MERGED, not OPEN; pending row kept in /);
  assert.strictEqual(fMerged2.ghCalls().some((c) => c.includes('--undo')), false);
  assert.strictEqual(countMerges(fs.readFileSync(fMerged2.logFile, 'utf8')), 1);

  // Non-draft PR failing second view -> no --undo, removes pending row, next says not changed.
  const fReady2 = createFixture();
  fReady2.setScenario({
    view: passingPr(fReady2.headSha, { isDraft: false }),
    secondView: passingPr(fReady2.headSha, { isDraft: false, mergeable: 'CONFLICTING' }),
  });
  const rReady2 = fReady2.runCli(['--pr', '73', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rReady2.code, 1);
  assert.strictEqual(rReady2.out.trim(), 'REFUSED: on re-check: PR is not mergeable (CONFLICTING); PR was already ready and stays ready');
  assert.match(rReady2.err, /^next: PR #73 was not changed by this run/m);
  assert.strictEqual(fReady2.ghCalls().some((c) => c.includes('--undo')), false);
  assert.strictEqual(countMerges(fs.readFileSync(fReady2.logFile, 'utf8')), 0);
});

test('post-merge confirmation: OPEN after failed merge (draft/undo, undo-fail, non-draft), OPEN after exit 0, MERGED same/other head, CLOSED, and read failures', () => {
  // 1. Draft PR: merge fails, final view OPEN -> --undo succeeds, pending row removed, stays a draft.
  const f1 = createFixture();
  f1.setScenario({
    view: passingPr(f1.headSha, { isDraft: true }),
    mergeExit: 1,
    mergeStderr: 'Pull request is not mergeable\nmore\n',
    finalView: { state: 'OPEN', headRefOid: f1.headSha },
  });
  const r1 = f1.runCli(['--pr', '60', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r1.code, 1);
  assert.strictEqual(r1.out.trim(), 'REFUSED: merge failed: Pull request is not mergeable; PR returned to draft');
  assert.match(r1.err, /^next: PR #60 stays a draft for the owner/m);
  assert.deepStrictEqual(f1.ghCalls(), [
    ['pr', 'view', '60', '--json', PR_VIEW_FIELDS],
    ['pr', 'ready', '60'],
    ['pr', 'view', '60', '--json', PR_VIEW_FIELDS],
    ['pr', 'merge', '60', '--merge', '--match-head-commit', f1.headSha],
    ['pr', 'view', '60', '--json', 'state,headRefOid'],
    ['pr', 'ready', '60', '--undo'],
  ]);
  assert.strictEqual(countMerges(fs.readFileSync(f1.logFile, 'utf8')), 0);

  // 2. Draft PR: merge fails, final view OPEN, --undo also fails -> keeps pending row, reports both failures.
  const f2 = createFixture();
  f2.setScenario({
    view: passingPr(f2.headSha, { isDraft: true }),
    mergeExit: 1,
    mergeStderr: 'head mismatch\n',
    finalView: { state: 'OPEN', headRefOid: f2.headSha },
    undoExit: 1,
    undoStderr: 'rate limited\n',
  });
  const r2 = f2.runCli(['--pr', '61', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r2.code, 1);
  assert.strictEqual(r2.out.trim(), 'REFUSED: merge failed: head mismatch; returning PR to draft also failed: rate limited');
  assert.match(r2.err, /^next: returning PR #61 to draft failed; check PR #61 on GitHub.*automerge\.md/m);
  assert.strictEqual(countMerges(fs.readFileSync(f2.logFile, 'utf8')), 1);

  // 3. Non-draft PR: merge fails, final view OPEN -> no --undo, pending row removed, "PR was already ready and stays ready".
  const f3 = createFixture();
  f3.setScenario({
    view: passingPr(f3.headSha, { isDraft: false }),
    mergeExit: 1,
    mergeStderr: 'merge conflict\n',
    finalView: { state: 'OPEN', headRefOid: f3.headSha },
  });
  const r3 = f3.runCli(['--pr', '62', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r3.code, 1);
  assert.strictEqual(r3.out.trim(), 'REFUSED: merge failed: merge conflict; PR was already ready and stays ready');
  assert.match(r3.err, /^next: PR #62 was not changed by this run/m);
  assert.strictEqual(f3.ghCalls().some((c) => c.includes('--undo')), false);
  assert.strictEqual(countMerges(fs.readFileSync(f3.logFile, 'utf8')), 0);

  // 4. Merge exits 0, final view OPEN (queued / auto-merge enabled) -> keeps pending row, no --undo, REFUSED.
  const fQueued = createFixture();
  fQueued.setScenario({
    view: passingPr(fQueued.headSha, { isDraft: true }),
    mergeExit: 0,
    finalView: { state: 'OPEN', headRefOid: fQueued.headSha },
  });
  const rQueued = fQueued.runCli(['--pr', '63', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rQueued.code, 1);
  assert.strictEqual(
    rQueued.out.trim(),
    `REFUSED: gh accepted the merge but PR #63 is still open (queued, or auto-merge enabled); it is counted as pending in ${fQueued.logFile}`,
  );
  assert.match(rQueued.err, /^next: check PR #63 on GitHub and then set the pending row in .*automerge\.md to merged or delete it/m);
  assert.strictEqual(fQueued.ghCalls().some((c) => c.includes('--undo')), false);
  assert.strictEqual(countMerges(fs.readFileSync(fQueued.logFile, 'utf8')), 1);
  assert.match(fs.readFileSync(fQueued.logFile, 'utf8'), / \| pending \| /);

  // 5. Merge exits non-zero, final view MERGED with same head -> rewrites pending to merged, prints MERGED, exit 0, no --undo.
  const fMerged = createFixture();
  fMerged.setScenario({
    view: passingPr(fMerged.headSha, { isDraft: true }),
    mergeExit: 1,
    mergeStderr: 'unexpected EOF\n',
    finalView: { state: 'MERGED', headRefOid: fMerged.headSha },
  });
  const rMerged = fMerged.runCli(['--pr', '64', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rMerged.code, 0, rMerged.err);
  assert.strictEqual(rMerged.out.trim(), 'MERGED: PR #64 (1 of 3 trial merges)');
  assert.strictEqual(fMerged.ghCalls().some((c) => c.includes('--undo')), false);
  const mergedLines = fs.readFileSync(fMerged.logFile, 'utf8').trim().split('\n');
  assert.strictEqual(mergedLines.length, 2);
  assert.strictEqual(mergedLines[1].split(' | ')[6], 'merged');

  // 6. Final view MERGED with ANOTHER head -> removes pending row, no --undo, REFUSED not counted.
  const otherHead = 'abcdef0123456789abcdef0123456789abcdef01';
  const fOtherHead = createFixture();
  fOtherHead.setScenario({
    view: passingPr(fOtherHead.headSha, { isDraft: true }),
    mergeExit: 1,
    mergeStderr: 'head mismatch\n',
    finalView: { state: 'MERGED', headRefOid: otherHead },
  });
  const rOtherHead = fOtherHead.runCli(['--pr', '65', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rOtherHead.code, 1);
  assert.strictEqual(
    rOtherHead.out.trim(),
    `REFUSED: PR #65 was merged at ${otherHead.slice(0, 7)}, not the commit this run checked (${fOtherHead.headSha.slice(0, 7)}); not counted`,
  );
  assert.strictEqual(fOtherHead.ghCalls().some((c) => c.includes('--undo')), false);
  assert.strictEqual(countMerges(fs.readFileSync(fOtherHead.logFile, 'utf8')), 0);

  // 7. Final view CLOSED -> removes pending row, no --undo, REFUSED naming CLOSED.
  const fClosed = createFixture();
  fClosed.setScenario({
    view: passingPr(fClosed.headSha, { isDraft: true }),
    mergeExit: 1,
    mergeStderr: 'already closed\n',
    finalView: { state: 'CLOSED', headRefOid: fClosed.headSha },
  });
  const rClosed = fClosed.runCli(['--pr', '66', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rClosed.code, 1);
  assert.strictEqual(rClosed.out.trim(), 'REFUSED: merge failed: already closed; PR #66 is CLOSED');
  assert.strictEqual(fClosed.ghCalls().some((c) => c.includes('--undo')), false);
  assert.strictEqual(countMerges(fs.readFileSync(fClosed.logFile, 'utf8')), 0);

  // 8. Final view fails (exit 1) -> keeps pending row, no --undo, names the read's own failure.
  const fFinalErr = createFixture();
  fFinalErr.setScenario({
    view: passingPr(fFinalErr.headSha, { isDraft: true }),
    mergeExit: 1,
    mergeStderr: 'connection reset\n',
    finalViewExit: 1,
    finalViewStderr: 'network down\n',
  });
  const rFinalErr = fFinalErr.runCli(['--pr', '67', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rFinalErr.code, 1);
  assert.strictEqual(
    rFinalErr.out.trim(),
    'REFUSED: merge failed: connection reset; could not confirm the state of PR #67: network down',
  );
  assert.match(rFinalErr.err, /^next: check PR #67 on GitHub and then set the pending row in .*automerge\.md to merged or delete it/m);
  assert.strictEqual(fFinalErr.ghCalls().some((c) => c.includes('--undo')), false);
  assert.strictEqual(countMerges(fs.readFileSync(fFinalErr.logFile, 'utf8')), 1);

  // 9. Final view invalid JSON -> keeps pending row, no --undo, names invalid JSON.
  const fBadJson = createFixture();
  fBadJson.setScenario({
    view: passingPr(fBadJson.headSha, { isDraft: true }),
    mergeExit: 1,
    mergeStderr: 'timeout\n',
    finalViewRaw: 'not json\n',
  });
  const rBadJson = fBadJson.runCli(['--pr', '68', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rBadJson.code, 1);
  assert.strictEqual(
    rBadJson.out.trim(),
    'REFUSED: merge failed: timeout; could not confirm the state of PR #68: gh pr view returned invalid JSON',
  );
  assert.strictEqual(fBadJson.ghCalls().some((c) => c.includes('--undo')), false);
  assert.strictEqual(countMerges(fs.readFileSync(fBadJson.logFile, 'utf8')), 1);
});

test('merge confirmed but rewriting pending row to merged fails prints MERGED ... still pending and exits 1', () => {
  const f = createFixture();
  f.setScenario({
    view: passingPr(f.headSha, { isDraft: true }),
    onFinalView: { replaceLogWithDir: true },
  });
  const r = f.runCli(['--pr', '70', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^MERGED: PR #70, but its log row is still pending: /);
  assert.match(r.err, /^next: PR #70 is already merged; update its pending row in .*automerge\.md to merged/m);
  assert.strictEqual(fs.existsSync(f.lockFile), false, 'lock released even when log rewrite fails');
});

// ---------- CLI usage & option errors ----------

test('usage errors: empty/whitespace/pipe/tab --refuter, extra positional, bad ORC_AUTOMERGE_SETTLE_MS, bad --method/--pr, --dry-run, and automerge-only options', async () => {
  // Subprocess checks proving no gh call is made for empty/sanitised-empty --refuter, extra positional, and bad settle ms.
  const f = createFixture();
  for (const [args, extraEnv, pattern] of [
    [['--pr', '1', '--refuter', ''], {}, /--refuter needs a value/],
    [['--pr', '1', '--refuter', '   '], {}, /--refuter needs a value/],
    [['--pr', '1', '--refuter', '|'], {}, /automerge: --refuter must not be empty/],
    [['--pr', '1', '--refuter', ' | \u0007 | '], {}, /automerge: --refuter must not be empty/],
    [['--pr', '1', '--refuter', '\t\r\n'], {}, /--refuter needs a value/],
    [['--pr', '1', '--refuter', 'ACCEPT', 'extra-arg'], {}, /usage: automerge/],
    [['--pr', '1', '--refuter', 'ACCEPT'], { ORC_AUTOMERGE_SETTLE_MS: '-1' }, /ORC_AUTOMERGE_SETTLE_MS must be a whole number/],
    [['--pr', '1', '--refuter', 'ACCEPT'], { ORC_AUTOMERGE_SETTLE_MS: '60001' }, /ORC_AUTOMERGE_SETTLE_MS must be a whole number/],
    [['--pr', '1', '--refuter', 'ACCEPT'], { ORC_AUTOMERGE_SETTLE_MS: 'abc' }, /ORC_AUTOMERGE_SETTLE_MS must be a whole number/],
    [['--pr', '1', '--refuter', 'ACCEPT'], { ORC_AUTOMERGE_SETTLE_MS: '' }, /ORC_AUTOMERGE_SETTLE_MS must be a whole number/],
  ]) {
    const r = f.runCli(args, { env: extraEnv });
    assert.strictEqual(r.code, 1, JSON.stringify({ args, extraEnv }));
    assert.strictEqual(r.out, '', JSON.stringify({ args, extraEnv }));
    assert.match(r.err, pattern, JSON.stringify({ args, extraEnv }));
    assert.deepStrictEqual(f.ghCalls(), [], `no gh call for ${JSON.stringify({ args, extraEnv })}`);
  }

  const runInProc = async (argv) => {
    const out = [];
    const err = [];
    const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => '' });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  for (const [argv, pattern] of [
    [['automerge', '--pr', '1', '--refuter', 'x', '--method', 'fast-forward'], /--method must be merge, squash, rebase, got fast-forward/],
    [['automerge', '--pr', '0', '--refuter', 'x'], /--pr must be a positive integer/],
    [['automerge', '--pr', 'abc', '--refuter', 'x'], /--pr must be a positive integer/],
    [['automerge', '--pr', '1'], /usage: automerge/],
    [['automerge', '--refuter', 'x'], /usage: automerge/],
    [['automerge', '--pr', '1', '--refuter', 'x', '--dry-run'], /automerge takes no --dry-run/],
    [['review-tier', '--pr', '1'], /--pr apply to automerge only/],
    [['review-tier', '--method', 'squash'], /--method apply to automerge only/],
    [['review-tier', '--refuter', 'x'], /--refuter apply to automerge only/],
  ]) {
    const r = await runInProc(argv);
    assert.strictEqual(r.code, 1, argv.join(' '));
    assert.strictEqual(r.out, '', argv.join(' '));
    assert.match(r.err, pattern, argv.join(' '));
  }
});
