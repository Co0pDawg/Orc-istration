// orc automerge: opt-in Light-tier auto-merge. Every test uses a temp git repo, a temp ORC_DATA_DIR and a fake gh
// script via ORC_TOOL_BIN_GH; no test touches the real ~/.orc/config.json or runs the real gh.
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
  countMerges,
  baseBranchName,
  evaluateFiles,
  evaluateChecks,
  sanitizeRefuter,
  repoLabel,
  formatLogLine,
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

// Fake gh executable: records every invocation's argv to AUTOMERGE_GH_LOG and responds from AUTOMERGE_GH_SCENARIO.
const GH_STUB = `import fs from 'node:fs';
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.AUTOMERGE_GH_LOG, JSON.stringify(argv) + '\\n');
const sc = JSON.parse(fs.readFileSync(process.env.AUTOMERGE_GH_SCENARIO, 'utf8'));
if (argv[0] === 'pr' && argv[1] === 'view') {
  if (
    argv[3] === '--json' &&
    argv[4] === 'state' &&
    (sc.afterView !== undefined || sc.afterViewExit !== undefined || sc.afterViewRaw !== undefined)
  ) {
    if (sc.afterViewStderr) process.stderr.write(sc.afterViewStderr);
    if (sc.afterViewExit !== undefined && sc.afterViewExit !== 0) process.exit(sc.afterViewExit);
    if (sc.afterViewRaw !== undefined) { process.stdout.write(sc.afterViewRaw); process.exit(0); }
    process.stdout.write(JSON.stringify(sc.afterView) + '\\n');
    process.exit(0);
  }
  if (sc.viewStderr) process.stderr.write(sc.viewStderr);
  if (sc.viewExit !== undefined && sc.viewExit !== 0) process.exit(sc.viewExit);
  if (sc.viewRaw !== undefined) { process.stdout.write(sc.viewRaw); process.exit(0); }
  process.stdout.write(JSON.stringify(sc.view) + '\\n');
  process.exit(0);
}
if (argv[0] === 'pr' && argv[1] === 'ready') {
  if (argv.includes('--undo')) {
    if (sc.undoStderr) process.stderr.write(sc.undoStderr);
    process.exit(sc.undoExit ?? 0);
  }
  if (sc.readyStderr) process.stderr.write(sc.readyStderr);
  process.exit(sc.readyExit ?? 0);
}
if (argv[0] === 'pr' && argv[1] === 'merge') {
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

const VIEW_JSON_FIELDS = 'state,isDraft,headRefOid,baseRefName,statusCheckRollup,files,changedFiles';

// Real file entry shape captured from `gh pr view 81 --json files,changedFiles`.
function ghFile(filePath, { additions = 1, deletions = 0, changeType = 'MODIFIED' } = {}) {
  return { path: filePath, additions, deletions, changeType };
}

// Real draft PR with CI still running (data precondition fixture).
function runningDraftPr(headRefOid) {
  return {
    baseRefName: 'main',
    changedFiles: 1,
    files: [ghFile('docs/notes.md', { additions: 1, deletions: 1 })],
    headRefOid,
    isDraft: true,
    state: 'OPEN',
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
    state: 'OPEN',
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
  const setScenario = (sc) => fs.writeFileSync(ghScenario, JSON.stringify(sc));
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

  const runCli = (extraArgs = [], { env: extraEnv = {} } = {}) => {
    const env = {
      ...process.env,
      ORC_DATA_DIR: data,
      ORC_TOOL_BIN_GH: ghScript,
      AUTOMERGE_GH_LOG: ghLog,
      AUTOMERGE_GH_SCENARIO: ghScenario,
      ...extraEnv,
    };
    const r = spawnSync(process.execPath, [ORC, 'automerge', '--repo-dir', repo, ...extraArgs], {
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 60000,
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  return { root, data, repo, baseSha, headSha, ghScript, ghLog, ghScenario, setScenario, ghCalls, runCli };
}

// ---------- pure helpers ----------

test('pure helpers: countMerges, baseBranchName, evaluateChecks, sanitizeRefuter, repoLabel, formatLogLine', () => {
  assert.strictEqual(countMerges(''), 0);
  assert.strictEqual(countMerges(`${LOG_HEADER}\n`), 0);
  assert.strictEqual(
    countMerges(`${LOG_HEADER}\n2026-12-03T13:00:00-05:00 | o/r | #1 | abc1234 | 1 paths | merge | ok\n\n`),
    1,
  );
  assert.strictEqual(countMerges(`# Log\n| time | repo |\n| --- | --- |\nline1\nline2\n`), 2);

  assert.strictEqual(baseBranchName('origin/main'), 'main');
  assert.strictEqual(baseBranchName('origin/release/1.0'), 'release/1.0');
  assert.strictEqual(baseBranchName('refs/remotes/origin/main'), 'main');
  assert.strictEqual(baseBranchName('refs/heads/develop'), 'develop');
  assert.strictEqual(baseBranchName('upstream/main', ['origin', 'upstream']), 'main');
  assert.strictEqual(baseBranchName('release/1.0', ['origin']), 'release/1.0');
  assert.strictEqual(baseBranchName('main'), 'main');

  assert.strictEqual(evaluateChecks([]).ok, false);
  assert.strictEqual(evaluateChecks([]).reason, 'no CI checks on the PR head');
  assert.strictEqual(evaluateChecks(null).ok, false);
  assert.deepStrictEqual(
    evaluateChecks([
      checkRun('a', { conclusion: 'SUCCESS' }),
      checkRun('b', { conclusion: 'NEUTRAL' }),
      checkRun('c', { conclusion: 'SKIPPED' }),
      { __typename: 'StatusContext', context: 'ci/lint', state: 'SUCCESS' },
    ]),
    { ok: true, passed: 4 },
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
  assert.strictEqual(repoLabel('https://github.com/Co0pDawg/Orc-istration.git', '/tmp/foo'), 'Co0pDawg/Orc-istration');
  assert.strictEqual(repoLabel('git@github.com:Co0pDawg/Orc-istration.git', '/tmp/foo'), 'Co0pDawg/Orc-istration');
  assert.strictEqual(repoLabel('', '/tmp/sample-folder'), 'sample-folder');

  const line = formatLogLine({
    time: '2026-12-03T13:10:00-05:00',
    repoName: 'Co0pDawg/Orc-istration',
    pr: 42,
    headOid: 'f279e48169aca8806175232e57eabb10b2b9c89a',
    pathCount: 2,
    method: 'squash',
    refuter: 'ACCEPT\nmutated | passed',
  });
  assert.strictEqual(
    line,
    '2026-12-03T13:10:00-05:00 | Co0pDawg/Orc-istration | #42 | f279e48 | 2 paths | squash | ACCEPT mutated   passed',
  );
  assert.strictEqual(line.includes('\n'), false);
  assert.strictEqual(line.split(' | ').length, 7);
});

test('evaluateFiles: real Light/non-Light paths, PR #81 shape, truncation, renames, missing/malformed fields', () => {
  // Real Light paths (data precondition).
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

  // Shaped like PR #81 (a rulebook line plus its regenerated golden files; the golden paths here are illustrative):
  // must read as not Light because of core/AGENTS.md.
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

  // Real non-Light paths (data precondition).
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

  // More than 3 non-Light paths truncate with "and N more".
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

  // RENAMED and COPIED hide the old path and are refused.
  assert.deepStrictEqual(
    evaluateFiles({ changedFiles: 1, files: [ghFile('docs/notes.md', { changeType: 'RENAMED' })] }),
    { ok: false, reason: 'renamed or copied on GitHub: docs/notes.md; cannot check its old path' },
  );
  assert.deepStrictEqual(
    evaluateFiles({ changedFiles: 1, files: [ghFile('docs/notes.md', { changeType: 'COPIED' })] }),
    { ok: false, reason: 'renamed or copied on GitHub: docs/notes.md; cannot check its old path' },
  );

  // Missing or unknown changeType refuses.
  assert.strictEqual(
    evaluateFiles({ changedFiles: 1, files: [{ path: 'README.md', additions: 1, deletions: 0 }] }).ok,
    false,
  );
  assert.strictEqual(
    evaluateFiles({ changedFiles: 1, files: [ghFile('README.md', { changeType: 'CHANGED' })] }).ok,
    false,
  );

  // Truncated or mismatched counts, missing/invalid fields.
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

test('off with no config file and off with config that has no autoMerge; gh is not run', () => {
  const noCfg = createFixture({ config: null });
  const r1 = noCfg.runCli(['--pr', '12', '--refuter', 'ACCEPT']);
  assert.strictEqual(r1.code, 1);
  assert.match(r1.out, /^REFUSED: auto-merge is off: no autoMerge in .*config\.json; the PR stays a draft\r?\n$/);
  assert.match(r1.err, /^next: .*draft/m);
  assert.deepStrictEqual(noCfg.ghCalls(), [], 'gh must not run when config file is absent');

  const noKey = createFixture({ config: { version: 1, activeTools: ['claude-code'] } });
  const r2 = noKey.runCli(['--pr', '12', '--refuter', 'ACCEPT']);
  assert.strictEqual(r2.code, 1);
  assert.match(r2.out, /^REFUSED: auto-merge is off: no autoMerge in .*config\.json; the PR stays a draft\r?\n$/);
  assert.match(r2.err, /^next: .*draft/m);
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

test('trial limit reached refuses before gh (custom limit and default limit 10)', () => {
  const f = createFixture({ config: { version: 1, autoMerge: { tier: 'light', limit: 2 } } });
  const logDir = path.join(f.data, 'log');
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, 'automerge.md');
  fs.writeFileSync(
    logFile,
    [
      LOG_HEADER,
      '2026-12-01T10:00:00-05:00 | o/r | #1 | 1111111 | 1 paths | merge | ok',
      '2026-12-02T10:00:00-05:00 | o/r | #2 | 2222222 | 1 paths | merge | ok',
    ].join('\n') + '\n',
  );
  const r = f.runCli(['--pr', '3', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: trial limit reached: 2 of 2 merges logged in .*automerge\.md; review them before raising autoMerge\.limit/);
  assert.deepStrictEqual(f.ghCalls(), []);

  // Default limit 10 when limit is omitted.
  const def = createFixture({ config: { version: 1, autoMerge: { tier: 'light' } } });
  fs.mkdirSync(path.join(def.data, 'log'), { recursive: true });
  const ten = Array.from({ length: 10 }, (_, i) => `2026-12-01T10:00:0${i}-05:00 | o/r | #${i + 1} | 1111111 | 1 paths | merge | ok`);
  fs.writeFileSync(path.join(def.data, 'log', 'automerge.md'), `${LOG_HEADER}\n${ten.join('\n')}\n`);
  const rDef = def.runCli(['--pr', '11', '--refuter', 'ACCEPT']);
  assert.strictEqual(rDef.code, 1);
  assert.match(rDef.out, /^REFUSED: trial limit reached: 10 of 10 merges logged in /);
  assert.deepStrictEqual(def.ghCalls(), []);
});

test('uncommitted changes refuse with count before gh', () => {
  const f = createFixture();
  fs.writeFileSync(path.join(f.repo, 'docs/notes.md'), 'dirty edit\n');
  fs.writeFileSync(path.join(f.repo, 'untracked.txt'), 'untracked\n');
  const r = f.runCli(['--pr', '5', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: 2 uncommitted change\(s\)/);
  assert.deepStrictEqual(f.ghCalls(), []);
});

test('product file (tools/x.mjs), prompt file (core/AGENTS.md), and empty diff refuse before gh', () => {
  const prod = createFixture({ branchFiles: { 'tools/x.mjs': 'export const x = 1;\n' } });
  const r1 = prod.runCli(['--pr', '5', '--refuter', 'ACCEPT']);
  assert.strictEqual(r1.code, 1);
  assert.match(r1.out, /^REFUSED: not tests or docs: tools\/x\.mjs/);
  assert.deepStrictEqual(prod.ghCalls(), []);

  const prompt = createFixture({ branchFiles: { 'core/AGENTS.md': '# prompt edit\n' } });
  const r2 = prompt.runCli(['--pr', '5', '--refuter', 'ACCEPT']);
  assert.strictEqual(r2.code, 1);
  assert.match(r2.out, /^REFUSED: not tests or docs: core\/AGENTS\.md/);
  assert.deepStrictEqual(prompt.ghCalls(), []);

  const empty = createFixture({ branchFiles: {} });
  const r3 = empty.runCli(['--pr', '5', '--refuter', 'ACCEPT']);
  assert.strictEqual(r3.code, 1);
  assert.match(r3.out, /^REFUSED: no changes against origin\/main/);
  assert.deepStrictEqual(empty.ghCalls(), []);
});

// ---------- checks 5..6 (gh pr view + CI) ----------

test('PR state MERGED/CLOSED, wrong base, and mismatched head hash refuse', () => {
  const f = createFixture();

  // Merged PR fixture (real shape: isDraft false, state MERGED, all checks green).
  f.setScenario({ view: passingPr(f.headSha, { isDraft: false, state: 'MERGED' }) });
  const rMerged = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rMerged.code, 1);
  assert.match(rMerged.out, /^REFUSED: PR #9 is MERGED, not OPEN/);

  f.setScenario({ view: passingPr(f.headSha, { isDraft: false, state: 'CLOSED' }) });
  const rClosed = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rClosed.code, 1);
  assert.match(rClosed.out, /^REFUSED: PR #9 is CLOSED, not OPEN/);

  f.setScenario({ view: passingPr(f.headSha, { baseRefName: 'develop' }) });
  const rBase = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rBase.code, 1);
  assert.match(rBase.out, /^REFUSED: PR #9 targets develop, not main/);

  const otherSha = 'f279e48169aca8806175232e57eabb10b2b9c89a';
  f.setScenario({ view: passingPr(otherSha) });
  const rHead = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rHead.code, 1);
  assert.match(
    rHead.out,
    new RegExp(`^REFUSED: PR #9 head ${otherSha.slice(0, 7)} does not match local HEAD ${f.headSha.slice(0, 7)}; the branch must be pushed and checked out`),
  );
});

test('GitHub file-list check runs after the state and head checks and before the CI check', () => {
  const f = createFixture();
  const product = { files: [ghFile('docs/notes.md'), ghFile('tools/guard.mjs')], changedFiles: 2 };

  // Failing CI plus a product file: the file list refuses first.
  f.setScenario({
    view: passingPr(f.headSha, { ...product, statusCheckRollup: [checkRun('node (ubuntu-latest)', { conclusion: 'FAILURE' })] }),
  });
  const rCi = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rCi.code, 1);
  assert.match(rCi.out, /^REFUSED: not tests or docs on GitHub: tools\/guard\.mjs/);

  // Head mismatch plus a product file: the head check refuses first.
  f.setScenario({ view: passingPr('f279e48169aca8806175232e57eabb10b2b9c89a', product) });
  const rHead = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rHead.code, 1);
  assert.match(rHead.out, /^REFUSED: PR #9 head f279e48 does not match local HEAD /);

  // Not OPEN plus a product file: the state check refuses first.
  f.setScenario({ view: passingPr(f.headSha, { ...product, isDraft: false, state: 'CLOSED' }) });
  const rState = f.runCli(['--pr', '9', '--refuter', 'ACCEPT']);
  assert.strictEqual(rState.code, 1);
  assert.match(rState.out, /^REFUSED: PR #9 is CLOSED, not OPEN/);
});

test('CI refusals: empty rollup, IN_PROGRESS with empty conclusion, FAILURE, duplicate check name failure, unknown __typename, StatusContext PENDING', () => {
  const f = createFixture();

  f.setScenario({ view: passingPr(f.headSha, { statusCheckRollup: [] }) });
  let r = f.runCli(['--pr', '10', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: no CI checks on the PR head/);

  // Real draft PR fixture with IN_PROGRESS + conclusion: ""
  f.setScenario({ view: runningDraftPr(f.headSha) });
  r = f.runCli(['--pr', '10', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: CI checks not green: node \(windows-latest\) \(IN_PROGRESS\), worklog \(IN_PROGRESS\)/);

  // FAILURE on a CheckRun
  f.setScenario({ view: passingPr(f.headSha, { statusCheckRollup: [checkRun('node (ubuntu-latest)', { conclusion: 'FAILURE' })] }) });
  r = f.runCli(['--pr', '10', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: CI checks not green: node \(ubuntu-latest\) \(FAILURE\)/);

  // Duplicate check names: first passes, second fails (must NOT de-duplicate by name!)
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

  // Unknown __typename
  f.setScenario({
    view: passingPr(f.headSha, {
      statusCheckRollup: [checkRun('ok'), { __typename: 'DeploymentCheck', name: 'deploy', state: 'SUCCESS' }],
    }),
  });
  r = f.runCli(['--pr', '10', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: CI checks not green: deploy \(unknown check type: DeploymentCheck\)/);

  // StatusContext PENDING
  f.setScenario({
    view: passingPr(f.headSha, {
      statusCheckRollup: [checkRun('ok'), { __typename: 'StatusContext', context: 'ci/check', state: 'PENDING' }],
    }),
  });
  r = f.runCli(['--pr', '10', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: CI checks not green: ci\/check \(PENDING\)/);
});

test('gh non-zero exit and non-JSON stdout refuse cleanly', () => {
  const f = createFixture();

  f.setScenario({ viewExit: 1, viewStderr: 'GraphQL: Could not resolve to a PullRequest\nsecond line\n' });
  const r1 = f.runCli(['--pr', '77', '--refuter', 'ACCEPT']);
  assert.strictEqual(r1.code, 1);
  assert.match(r1.out, /^REFUSED: gh pr view failed: GraphQL: Could not resolve to a PullRequest/);

  f.setScenario({ viewRaw: 'not json at all\n' });
  const r2 = f.runCli(['--pr', '77', '--refuter', 'ACCEPT']);
  assert.strictEqual(r2.code, 1);
  assert.match(r2.out, /^REFUSED: gh pr view returned invalid JSON/);

  const missingGh = path.join(f.root, 'no-such-gh.exe');
  const r3 = f.runCli(['--pr', '77', '--refuter', 'ACCEPT'], { env: { ORC_TOOL_BIN_GH: missingGh } });
  assert.strictEqual(r3.code, 1);
  assert.match(r3.out, /^REFUSED: gh is unusable:/);
});

// ---------- dry run vs --apply ----------

test('dry run on a passing PR runs only gh pr view, writes no log, and prints ELIGIBLE', () => {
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
    ['pr', 'view', '42', '--json', VIEW_JSON_FIELDS],
  ]);
  assert.strictEqual(fs.existsSync(path.join(f.data, 'log', 'automerge.md')), false, 'dry run writes no log');
});

test('GitHub file list check refuses non-Light, prompt, renamed, missing/malformed files and preserves local count on ELIGIBLE', () => {
  // Refuter reproduction: local main has an unpushed tools/guard.mjs commit; branch off main edits only README.md,
  // so `--base main` is Light locally while GitHub's PR file list includes tools/guard.mjs.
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

  // Prompt path in GitHub files (core/AGENTS.md).
  f.setScenario({
    view: passingPr(f.headSha, {
      changedFiles: 2,
      files: [ghFile('CHANGELOG.md'), ghFile('core/AGENTS.md')],
    }),
  });
  let r = f.runCli(['--pr', '81', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: not tests or docs on GitHub: core/AGENTS.md');

  // files missing.
  const noFiles = passingPr(f.headSha);
  delete noFiles.files;
  f.setScenario({ view: noFiles });
  r = f.runCli(['--pr', '83', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: gh pr view returned invalid files');

  // files not an array.
  f.setScenario({ view: passingPr(f.headSha, { files: { path: 'docs/notes.md' } }) });
  r = f.runCli(['--pr', '84', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: gh pr view returned invalid files');

  // Entry with no path.
  f.setScenario({ view: passingPr(f.headSha, { files: [{ additions: 1, deletions: 0, changeType: 'MODIFIED' }] }) });
  r = f.runCli(['--pr', '85', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: gh pr view returned a file entry without a path');

  // changedFiles larger than files.length (gh truncates at 100 files).
  f.setScenario({ view: passingPr(f.headSha, { changedFiles: 105, files: [ghFile('docs/notes.md')] }) });
  r = f.runCli(['--pr', '86', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: GitHub lists 1 of 105 changed files; too large to check');

  // changedFiles missing.
  const noCount = passingPr(f.headSha);
  delete noCount.changedFiles;
  f.setScenario({ view: noCount });
  r = f.runCli(['--pr', '87', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: gh pr view returned invalid changedFiles');

  // RENAMED entry refused.
  f.setScenario({ view: passingPr(f.headSha, { files: [ghFile('docs/notes.md', { changeType: 'RENAMED' })] }) });
  r = f.runCli(['--pr', '88', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.trim(), 'REFUSED: renamed or copied on GitHub: docs/notes.md; cannot check its old path');

  // Missing changeType refused.
  f.setScenario({ view: passingPr(f.headSha, { files: [{ path: 'docs/notes.md', additions: 1, deletions: 0 }] }) });
  r = f.runCli(['--pr', '89', '--refuter', 'ACCEPT']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^REFUSED: unknown changeType on GitHub for docs\/notes\.md \(missing\); cannot check its old path/);

  // ELIGIBLE path count stays the local count (1 local changed path vs 3 Light paths on GitHub).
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

test('--apply on a draft runs pr ready then pr merge with --match-head-commit, logs one line, and a second merge reports 2 of limit', () => {
  const f = createFixture({
    config: { version: 1, autoMerge: { tier: 'light', limit: 3 } },
    branchFiles: { 'docs/notes.md': 'v1\n' },
  });
  const r1 = f.runCli(['--pr', '42', '--refuter', 'ACCEPT\nmutated | killed', '--apply']);
  assert.strictEqual(r1.code, 0, r1.err);
  assert.strictEqual(r1.out.trim(), 'MERGED: PR #42 (1 of 3 trial merges)');
  assert.match(r1.err, /^next: /m);
  assert.deepStrictEqual(f.ghCalls(), [
    ['pr', 'view', '42', '--json', VIEW_JSON_FIELDS],
    ['pr', 'ready', '42'],
    ['pr', 'merge', '42', '--merge', '--match-head-commit', f.headSha],
  ]);
  for (const call of f.ghCalls()) {
    for (const forbidden of ['--admin', '--auto', '--delete-branch']) {
      assert.strictEqual(call.includes(forbidden), false, `must not pass ${forbidden}`);
    }
  }

  const logFile = path.join(f.data, 'log', 'automerge.md');
  assert.strictEqual(fs.existsSync(logFile), true);
  const lines1 = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.strictEqual(lines1.length, 2, 'header plus one merge line');
  assert.strictEqual(lines1[0], LOG_HEADER);
  const parts1 = lines1[1].split(' | ');
  assert.strictEqual(parts1.length, 7);
  assert.match(parts1[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.strictEqual(parts1[1], 'Co0pDawg/Orc-istration');
  assert.strictEqual(parts1[2], '#42');
  assert.strictEqual(parts1[3], f.headSha.slice(0, 7));
  assert.strictEqual(parts1[4], '1 paths');
  assert.strictEqual(parts1[5], 'merge');
  assert.strictEqual(parts1[6], 'ACCEPT mutated   killed');

  // Second merge with --method squash reports 2 of 3 and appends one more line without repeating header,
  // and replaces tab and ESC control characters in --refuter with spaces.
  const r2 = f.runCli(['--pr', '43', '--refuter', 'ACCEPT\tsecond\u001b[32mok', '--method', 'squash', '--apply']);
  assert.strictEqual(r2.code, 0, r2.err);
  assert.strictEqual(r2.out.trim(), 'MERGED: PR #43 (2 of 3 trial merges)');
  const allCalls = f.ghCalls();
  assert.deepStrictEqual(allCalls[allCalls.length - 1], [
    'pr',
    'merge',
    '43',
    '--squash',
    '--match-head-commit',
    f.headSha,
  ]);
  const lines2 = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.strictEqual(lines2.length, 3);
  const parts2 = lines2[2].split(' | ');
  assert.strictEqual(parts2[5], 'squash');
  assert.strictEqual(parts2[6], 'ACCEPT second [32mok');
  assert.strictEqual(lines2[2].includes('\t'), false);
  assert.strictEqual(lines2[2].includes('\u001b'), false);
});

test('--apply on a non-draft PR skips pr ready and falls back to folder name when there is no GitHub origin', () => {
  const f = createFixture({ originUrl: null });
  f.setScenario({ view: passingPr(f.headSha, { isDraft: false }) });
  const r = f.runCli(['--pr', '50', '--refuter', 'ACCEPT', '--method', 'rebase', '--apply']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.out.trim(), 'MERGED: PR #50 (1 of 3 trial merges)');
  assert.deepStrictEqual(f.ghCalls(), [
    ['pr', 'view', '50', '--json', VIEW_JSON_FIELDS],
    ['pr', 'merge', '50', '--rebase', '--match-head-commit', f.headSha],
  ]);
  const logLines = fs.readFileSync(path.join(f.data, 'log', 'automerge.md'), 'utf8').trim().split('\n');
  assert.strictEqual(logLines[1].split(' | ')[1], 'sample-repo');
});

test('failed merge undoes pr ready only when this run marked it ready, and writes no log', () => {
  // Draft PR: ready succeeds, merge fails -> pr ready --undo runs, PR returned to draft, no log.
  const f1 = createFixture();
  f1.setScenario({ view: passingPr(f1.headSha, { isDraft: true }), mergeExit: 1, mergeStderr: 'Pull request is not mergeable\nmore\n' });
  const r1 = f1.runCli(['--pr', '60', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r1.code, 1);
  assert.strictEqual(r1.out.trim(), 'REFUSED: merge failed: Pull request is not mergeable; PR returned to draft');
  assert.deepStrictEqual(f1.ghCalls(), [
    ['pr', 'view', '60', '--json', VIEW_JSON_FIELDS],
    ['pr', 'ready', '60'],
    ['pr', 'merge', '60', '--merge', '--match-head-commit', f1.headSha],
    ['pr', 'view', '60', '--json', 'state'],
    ['pr', 'ready', '60', '--undo'],
  ]);
  assert.strictEqual(fs.existsSync(path.join(f1.data, 'log', 'automerge.md')), false);

  // Draft PR where undo also fails -> reports both failures.
  const f2 = createFixture();
  f2.setScenario({
    view: passingPr(f2.headSha, { isDraft: true }),
    mergeExit: 1,
    mergeStderr: 'head mismatch\n',
    afterView: { state: 'OPEN' },
    undoExit: 1,
    undoStderr: 'rate limited\n',
  });
  const r2 = f2.runCli(['--pr', '61', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r2.code, 1);
  assert.strictEqual(r2.out.trim(), 'REFUSED: merge failed: head mismatch; returning PR to draft also failed: rate limited');

  // Non-draft PR: merge fails and follow-up view says OPEN -> pr ready --undo must NOT run.
  const f3 = createFixture();
  f3.setScenario({
    view: passingPr(f3.headSha, { isDraft: false }),
    mergeExit: 1,
    mergeStderr: 'merge conflict\n',
    afterView: { state: 'OPEN' },
  });
  const r3 = f3.runCli(['--pr', '62', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r3.code, 1);
  assert.strictEqual(r3.out.trim(), 'REFUSED: merge failed: merge conflict');
  assert.deepStrictEqual(f3.ghCalls(), [
    ['pr', 'view', '62', '--json', VIEW_JSON_FIELDS],
    ['pr', 'merge', '62', '--merge', '--match-head-commit', f3.headSha],
    ['pr', 'view', '62', '--json', 'state'],
  ]);
  assert.strictEqual(fs.existsSync(path.join(f3.data, 'log', 'automerge.md')), false);

  // Draft PR where pr ready itself fails -> merge must NOT be attempted.
  const f4 = createFixture();
  f4.setScenario({ view: passingPr(f4.headSha, { isDraft: true }), readyExit: 1, readyStderr: 'forbidden\n' });
  const r4 = f4.runCli(['--pr', '63', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r4.code, 1);
  assert.strictEqual(r4.out.trim(), 'REFUSED: gh pr ready failed: forbidden');
  assert.deepStrictEqual(f4.ghCalls(), [
    ['pr', 'view', '63', '--json', VIEW_JSON_FIELDS],
    ['pr', 'ready', '63'],
  ]);
});

test('merge call exits non-zero: follow-up view MERGED logs and skips --undo; failed/invalid/other view refuses without --undo', () => {
  // Follow-up view reports MERGED -> logs one line, prints MERGED, exits 0, never calls --undo.
  const fMerged = createFixture();
  fMerged.setScenario({
    view: passingPr(fMerged.headSha, { isDraft: true }),
    mergeExit: 1,
    mergeStderr: 'unexpected EOF\n',
    afterView: { state: 'MERGED' },
  });
  const rMerged = fMerged.runCli(['--pr', '64', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rMerged.code, 0, rMerged.err);
  assert.strictEqual(rMerged.out.trim(), 'MERGED: PR #64 (1 of 3 trial merges)');
  assert.deepStrictEqual(fMerged.ghCalls(), [
    ['pr', 'view', '64', '--json', VIEW_JSON_FIELDS],
    ['pr', 'ready', '64'],
    ['pr', 'merge', '64', '--merge', '--match-head-commit', fMerged.headSha],
    ['pr', 'view', '64', '--json', 'state'],
  ]);
  const logLines = fs.readFileSync(path.join(fMerged.data, 'log', 'automerge.md'), 'utf8').trim().split('\n');
  assert.strictEqual(logLines.length, 2, 'header plus one merge line');
  assert.strictEqual(logLines[1].split(' | ')[2], '#64');

  // Follow-up view fails -> refuses with "could not confirm", writes no log, never calls --undo.
  const fFail = createFixture();
  fFail.setScenario({
    view: passingPr(fFail.headSha, { isDraft: true }),
    mergeExit: 1,
    mergeStderr: 'connection reset\n',
    afterViewExit: 1,
    afterViewStderr: 'network down\n',
  });
  const rFail = fFail.runCli(['--pr', '65', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rFail.code, 1);
  assert.strictEqual(rFail.out.trim(), 'REFUSED: merge failed: connection reset; could not confirm the state of PR #65');
  assert.match(rFail.err, /^next: check PR #65 on GitHub.*record it by hand in .*automerge\.md/m);
  assert.deepStrictEqual(fFail.ghCalls(), [
    ['pr', 'view', '65', '--json', VIEW_JSON_FIELDS],
    ['pr', 'ready', '65'],
    ['pr', 'merge', '65', '--merge', '--match-head-commit', fFail.headSha],
    ['pr', 'view', '65', '--json', 'state'],
  ]);
  assert.strictEqual(fs.existsSync(path.join(fFail.data, 'log', 'automerge.md')), false);

  // Follow-up view returns non-JSON -> same "could not confirm" refusal, no log, never calls --undo.
  const fBadJson = createFixture();
  fBadJson.setScenario({
    view: passingPr(fBadJson.headSha, { isDraft: true }),
    mergeExit: 1,
    mergeStderr: 'timeout\n',
    afterViewRaw: 'not json\n',
  });
  const rBadJson = fBadJson.runCli(['--pr', '66', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rBadJson.code, 1);
  assert.strictEqual(rBadJson.out.trim(), 'REFUSED: merge failed: timeout; could not confirm the state of PR #66');
  assert.strictEqual(fBadJson.ghCalls().some((c) => c.includes('--undo')), false);
  assert.strictEqual(fs.existsSync(path.join(fBadJson.data, 'log', 'automerge.md')), false);

  // Follow-up view reports CLOSED (another state) -> same "could not confirm" refusal, no log, never calls --undo.
  const fClosed = createFixture();
  fClosed.setScenario({
    view: passingPr(fClosed.headSha, { isDraft: true }),
    mergeExit: 1,
    mergeStderr: 'already closed\n',
    afterView: { state: 'CLOSED' },
  });
  const rClosed = fClosed.runCli(['--pr', '67', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(rClosed.code, 1);
  assert.strictEqual(rClosed.out.trim(), 'REFUSED: merge failed: already closed; could not confirm the state of PR #67');
  assert.strictEqual(fClosed.ghCalls().some((c) => c.includes('--undo')), false);
  assert.strictEqual(fs.existsSync(path.join(fClosed.data, 'log', 'automerge.md')), false);
});

test('merge succeeded but log write failed prints MERGED ... but not logged and exits 1', () => {
  const f = createFixture();
  // Create a regular file at <orc home>/log so mkdirSync fails after the merge succeeds.
  fs.writeFileSync(path.join(f.data, 'log'), 'blocking file\n');
  const r = f.runCli(['--pr', '70', '--refuter', 'ACCEPT', '--apply']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^MERGED: PR #70, but not logged: /);
  assert.match(r.err, /^next: PR #70 is already merged/m);
});

// ---------- CLI usage & option errors ----------

test('usage errors: unknown --method, bad/missing --pr, missing --refuter, --dry-run, and automerge-only options on other commands', async () => {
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
