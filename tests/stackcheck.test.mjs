// orc stack-check: pure stackProblems logic and CLI with injected runner / stub gh (never real gh).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { main } from '../tools/orc.mjs';
import { stackProblems, runStackCheck, stackCheckNext, PR_LIST_FIELDS, PR_LIST_LIMIT } from '../tools/lib/stackcheck.mjs';
import { isolateHome } from './helpers.mjs';

isolateHome();

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORC = path.join(REPO, 'tools', 'orc.mjs');
const tempDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `orc-stackcheck-${name}-`));

const pr = (number, state, baseRefName, headRefName, { mergedAt = null, closedAt = null, title = `PR ${number}` } = {}) => ({
  number,
  state,
  baseRefName,
  headRefName,
  mergedAt,
  closedAt,
  title,
});

async function runCli(argv, ioExtra = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => '', ...ioExtra });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('stackProblems: stranded (base merged 11s before child), child merged before base (ok), squash-merged base', () => {
  const prs = [
    // Base merged 11 seconds before child -> child is stranded.
    pr(10, 'MERGED', 'main', 'feat/base-a', { mergedAt: '2026-12-01T10:00:00Z', closedAt: '2026-12-01T10:00:00Z', title: 'Base A' }),
    pr(11, 'MERGED', 'feat/base-a', 'feat/child-a', { mergedAt: '2026-12-01T10:00:11Z', closedAt: '2026-12-01T10:00:11Z', title: 'Child A' }),
    // Child merged BEFORE base merged -> commits landed on base before base merged to main -> not stranded.
    pr(20, 'MERGED', 'main', 'feat/base-b', { mergedAt: '2026-12-01T11:05:00Z', closedAt: '2026-12-01T11:05:00Z', title: 'Base B' }),
    pr(21, 'MERGED', 'feat/base-b', 'feat/child-b', { mergedAt: '2026-12-01T11:00:00Z', closedAt: '2026-12-01T11:00:00Z', title: 'Child B' }),
    // Squash-merged base (GitHub still records state MERGED and mergedAt) with open child -> retarget.
    pr(30, 'MERGED', 'main', 'feat/base-squash', { mergedAt: '2026-12-02T09:00:00Z', closedAt: '2026-12-02T09:00:00Z', title: 'Squash base' }),
    pr(31, 'OPEN', 'feat/base-squash', 'feat/child-squash', { title: 'Child on squash base' }),
  ];

  const got = stackProblems(prs, 'main');
  assert.deepEqual(got, [
    {
      kind: 'stranded',
      pr: 11,
      base: 10,
      text: '#11 merged into feat/base-a after #10 had already merged: its commits did not reach main; re-land it with a new pull request from feat/child-a (or from feat/base-a) into main',
    },
    {
      kind: 'retarget',
      pr: 31,
      base: 30,
      text: '#31 targets feat/base-squash, whose pull request #30 is already merged: retarget it before merging (gh pr edit 31 --base main)',
    },
  ]);
});

test('stackProblems: open on closed base, open on open, base branch with no PR, malformed entries', () => {
  const prs = [
    pr(40, 'CLOSED', 'main', 'feat/closed-base', { closedAt: '2026-12-03T12:00:00Z' }),
    pr(41, 'OPEN', 'feat/closed-base', 'feat/child-closed'),
    pr(50, 'OPEN', 'main', 'feat/open-base'),
    pr(51, 'OPEN', 'feat/open-base', 'feat/child-open'),
    // Base branch has no PR at all -> skipped.
    pr(60, 'OPEN', 'release/v1', 'feat/on-release'),
    // Malformed entries -> skipped without throwing.
    null,
    undefined,
    42,
    'bad',
    [],
    { number: 0, state: 'OPEN', baseRefName: 'feat/open-base', headRefName: 'feat/x' },
    { number: 70, state: 'OPEN', baseRefName: '', headRefName: 'feat/x' },
    { number: 71, state: 'OPEN', baseRefName: 'feat/open-base' },
    { number: 72, baseRefName: 'feat/open-base', headRefName: 'feat/x' },
  ];

  const got = stackProblems(prs, 'main');
  assert.deepEqual(got, [
    {
      kind: 'retarget',
      pr: 41,
      base: 40,
      text: '#41 targets feat/closed-base, whose pull request #40 is already closed: retarget it before merging (gh pr edit 41 --base main)',
    },
    {
      kind: 'stacked',
      pr: 51,
      base: 50,
      text: '#51 is stacked on #50: merge #50 first, then retarget #51 to main before merging it',
    },
  ]);
  assert.deepEqual(stackProblems(null, 'main'), []);
  assert.deepEqual(stackProblems(prs, ''), []);
});

test('stackProblems: multiple PRs from the same head branch prefer most recently merged, else most recently closed, else open', () => {
  const prs = [
    // Two merged PRs and one open PR from the same head -> picks the most recently merged (#102).
    pr(101, 'MERGED', 'main', 'feat/reused', { mergedAt: '2026-12-01T08:00:00Z', closedAt: '2026-12-01T08:00:00Z' }),
    pr(102, 'MERGED', 'main', 'feat/reused', { mergedAt: '2026-12-02T08:00:00Z', closedAt: '2026-12-02T08:00:00Z' }),
    pr(103, 'OPEN', 'release', 'feat/reused'),
    pr(104, 'MERGED', 'feat/reused', 'feat/child-reused', { mergedAt: '2026-12-02T08:00:30Z', closedAt: '2026-12-02T08:00:30Z' }),
    // Two closed PRs and one open PR from the same head: an open child is stacked on the open one (#203), not told
    // to retarget because an earlier PR from that branch closed.
    pr(201, 'CLOSED', 'main', 'feat/closed-reused', { closedAt: '2026-12-01T08:00:00Z' }),
    pr(202, 'CLOSED', 'main', 'feat/closed-reused', { closedAt: '2026-12-04T08:00:00Z' }),
    pr(203, 'OPEN', 'main', 'feat/closed-reused'),
    pr(204, 'OPEN', 'feat/closed-reused', 'feat/child-closed-reused'),
    // Two closed PRs and no open one -> the most recently closed (#302).
    pr(301, 'CLOSED', 'main', 'feat/closed-twice', { closedAt: '2026-12-01T08:00:00Z' }),
    pr(302, 'CLOSED', 'main', 'feat/closed-twice', { closedAt: '2026-12-04T08:00:00Z' }),
    pr(304, 'OPEN', 'feat/closed-twice', 'feat/child-closed-twice'),
  ];

  const got = stackProblems(prs, 'main');
  assert.deepEqual(
    got.map(({ kind, pr: p, base }) => ({ kind, pr: p, base })),
    [
      { kind: 'stranded', pr: 104, base: 102 },
      { kind: 'stacked', pr: 204, base: 203 },
      { kind: 'retarget', pr: 304, base: 302 },
    ],
  );
});

test('stackProblems: a long-lived base is never a stacked base', () => {
  const release = pr(1, 'MERGED', 'main', 'develop', { mergedAt: '2026-12-01T08:00:00Z' });
  const rows = (base) => [
    { ...release, headRefName: base },
    pr(2, 'OPEN', base, 'feat/a'),
    pr(3, 'MERGED', base, 'feat/b', { mergedAt: '2026-12-02T08:00:00Z' }),
  ];
  for (const base of ['develop', 'master', 'release/2.1', 'hotfix/login']) assert.deepEqual(stackProblems(rows(base), 'main'), [], base);
  // The same rows on an ordinary branch are a retarget and a stranded merge.
  assert.deepEqual(stackProblems(rows('feat/base'), 'main').map((p) => p.kind), ['retarget', 'stranded']);
  // A branch the caller names is long-lived too.
  assert.deepEqual(stackProblems(rows('staging'), 'main', ['staging']), []);
  assert.deepEqual(stackProblems(rows('staging'), 'main').map((p) => p.kind), ['retarget', 'stranded']);
});

test('stackProblems: closed base, fork head, null merge time, and where a retarget points', () => {
  // Merged into a branch whose own pull request was closed without merging: stranded, unless re-landed.
  const closedBase = [
    pr(1, 'CLOSED', 'main', 'feat/base', { closedAt: '2026-12-03T08:00:00Z' }),
    pr(2, 'MERGED', 'feat/base', 'feat/child', { mergedAt: '2026-12-02T08:00:00Z' }),
  ];
  const got = stackProblems(closedBase, 'main');
  assert.deepEqual(got.map((p) => p.kind), ['stranded']);
  assert.match(got[0].text, /^#2 merged into feat\/base and #1 was closed without merging: /);
  assert.deepEqual(stackProblems([...closedBase, pr(3, 'OPEN', 'main', 'feat/base')], 'main'), []);
  // A fork's pull request with the same head branch name is not the base.
  const fork = { ...pr(5, 'CLOSED', 'main', 'feat/base', { closedAt: '2026-12-01T08:00:00Z' }), isCrossRepository: true };
  assert.deepEqual(stackProblems([fork, pr(6, 'OPEN', 'feat/base', 'feat/child')], 'main'), []);
  assert.deepEqual(stackProblems([{ ...fork, isCrossRepository: false }, pr(6, 'OPEN', 'feat/base', 'feat/child')], 'main').map((p) => p.kind), ['retarget']);
  // A merged row with no merge time is never called stranded.
  assert.deepEqual(stackProblems([pr(1, 'MERGED', 'main', 'feat/base', { mergedAt: '2026-12-01T08:00:00Z' }), pr(2, 'MERGED', 'feat/base', 'feat/child')], 'main'), []);
  // A retarget names the branch the base pull request went to, which in a deeper stack is not the default branch.
  const deep = [
    pr(1, 'OPEN', 'main', 'feat/a'),
    pr(2, 'MERGED', 'feat/a', 'feat/b', { mergedAt: '2026-12-01T08:00:00Z' }),
    pr(3, 'OPEN', 'feat/b', 'feat/c'),
  ];
  const texts = stackProblems(deep, 'main').map((p) => p.text);
  assert.equal(texts.length, 1);
  assert.match(texts[0], /gh pr edit 3 --base feat\/a\)$/);
  // The same for an open stack two levels deep: #3 goes to the branch #2 targets.
  const openDeep = [pr(1, 'OPEN', 'main', 'feat/a'), pr(2, 'OPEN', 'feat/a', 'feat/b'), pr(3, 'OPEN', 'feat/b', 'feat/c')];
  const stacked = stackProblems(openDeep, 'main');
  assert.deepEqual(stacked.map((p) => [p.kind, p.pr, p.base]), [['stacked', 2, 1], ['stacked', 3, 2]]);
  assert.match(stacked[1].text, /then retarget #3 to feat\/a before merging it$/);
  // An open child on a branch with a merged pull request and a newer open one is stacked on the open one.
  const reopened = [
    pr(1, 'MERGED', 'main', 'feat/base', { mergedAt: '2026-12-01T08:00:00Z' }),
    pr(2, 'OPEN', 'main', 'feat/base'),
    pr(3, 'OPEN', 'feat/base', 'feat/child'),
  ];
  assert.deepEqual(stackProblems(reopened, 'main').map((p) => [p.kind, p.pr, p.base]), [['stacked', 3, 2]]);
  // A merged row with no merge time on a closed base is not called stranded either.
  assert.deepEqual(stackProblems([pr(1, 'CLOSED', 'main', 'feat/base', { closedAt: '2026-12-03T08:00:00Z' }), pr(2, 'MERGED', 'feat/base', 'feat/child')], 'main'), []);
});

test('stackCheckNext: names the step for each outcome', () => {
  const k = (...kinds) => kinds.map((kind) => ({ kind }));
  assert.match(stackCheckNext(k('stranded', 'retarget'), 'main'), /^re-land each STRANDED pull request into main and retarget each RETARGET/);
  assert.match(stackCheckNext(k('stranded', 'stacked'), 'main'), /^re-land each STRANDED pull request into main with a new pull request$/);
  assert.match(stackCheckNext(k('retarget', 'stacked'), 'main'), /^retarget each RETARGET pull request to the branch its line names/);
  assert.match(stackCheckNext(k('stacked'), 'main'), /^merge each base pull request first/);
  assert.equal(stackCheckNext([], 'main'), 'no stacked pull requests need retargeting');
});

test('runStackCheck: missing folder, missing gh, nameless default branch, ORC_PROTECTED_BRANCHES and a full page', async () => {
  const gone = path.join(tempDir('gone'), 'nope');
  assert.deepEqual(runStackCheck({ repoDir: gone }), { code: 2, err: `stack-check: ${gone} does not exist` });
  const noGh = runStackCheck({ repoDir: REPO, env: { ...process.env, ORC_TOOL_BIN_GH: path.join(gone, 'gh.exe') } });
  assert.equal(noGh.code, 2);
  assert.match(noGh.err, /^stack-check: gh is (missing|unusable)/);
  const ok = (stdout) => ({ status: 0, stdout, stderr: '', error: null });
  const nameless = runStackCheck({ repoDir: REPO, runGh: () => ok('{"defaultBranchRef":{}}') });
  assert.deepEqual(nameless, { code: 2, err: 'stack-check: gh repo view printed invalid JSON (missing defaultBranchRef.name)' });
  const rows = [pr(1, 'MERGED', 'main', 'staging', { mergedAt: '2026-12-01T08:00:00Z' }), pr(2, 'OPEN', 'staging', 'feat/a')];
  const list = () => ok(JSON.stringify(rows));
  assert.equal(runStackCheck({ repoDir: REPO, base: 'main', env: {}, runGh: list }).code, 1);
  const named = runStackCheck({ repoDir: REPO, base: 'refs/remotes/origin/main', env: { ORC_PROTECTED_BRANCHES: 'main, staging' }, runGh: list });
  assert.deepEqual([named.code, named.defaultBranch, named.problems, named.truncated], [0, 'main', [], false]);
  // A full page means older pull requests were not read: the run says so.
  const many = Array.from({ length: PR_LIST_LIMIT }, (_, i) => pr(i + 1, 'OPEN', 'main', `feat/n${i}`));
  const full = await runCli(['stack-check', '--base', 'main'], { runGh: () => ok(JSON.stringify(many)) });
  assert.equal(full.code, 0);
  assert.match(full.err, new RegExp(`^WARN stack-check read only the newest ${PR_LIST_LIMIT} pull requests`, 'm'));
  assert.match(full.err, /^next: the list was cut, so this is not a clean result/m);
  const extra = await runCli(['stack-check', 'extra']);
  assert.notEqual(extra.code, 0);
  assert.match(extra.err, /usage: stack-check/);
});

test('stack-check CLI: output, --json, --base, exit codes 0 / 1 / 2 via injected runGh', async () => {
  const seen = [];
  const makeRunner = ({ defaultBranch = 'main', prs = [] }) => (args) => {
    seen.push(args);
    if (args[0] === 'repo' && args[1] === 'view') {
      return { status: 0, stdout: JSON.stringify({ defaultBranchRef: { name: defaultBranch } }), stderr: '', error: null };
    }
    if (args[0] === 'pr' && args[1] === 'list') {
      return { status: 0, stdout: JSON.stringify(prs), stderr: '', error: null };
    }
    return { status: 1, stdout: '', stderr: `unexpected: ${args.join(' ')}`, error: null };
  };

  // No stacked PRs -> exit 0.
  const empty = await runCli(['stack-check'], { runGh: makeRunner({ prs: [pr(1, 'OPEN', 'main', 'feat/a')] }) });
  assert.equal(empty.code, 0, empty.err);
  assert.equal(empty.out, 'stack-check: no stacked pull requests');
  assert.match(empty.err, /^next: /);
  assert.deepEqual(seen[0], ['repo', 'view', '--json', 'defaultBranchRef']);
  assert.deepEqual(seen[1], ['pr', 'list', '--state', 'all', '--limit', String(PR_LIST_LIMIT), '--json', PR_LIST_FIELDS]);

  // Only stacked (open on open) -> exit 0.
  const stackedOnly = await runCli(['stack-check', '--base', 'main'], {
    runGh: makeRunner({ prs: [pr(5, 'OPEN', 'main', 'feat/base'), pr(6, 'OPEN', 'feat/base', 'feat/child')] }),
  });
  assert.equal(stackedOnly.code, 0, stackedOnly.err);
  assert.match(stackedOnly.out, /^STACKED #6 is stacked on #5:/);
  assert.match(stackedOnly.err, /^next: /);

  // --base skips gh repo view.
  seen.length = 0;
  const withBase = await runCli(['stack-check', '--base', 'develop', '--json'], {
    runGh: makeRunner({
      prs: [
        pr(10, 'MERGED', 'develop', 'feat/a', { mergedAt: '2026-12-01T10:00:00Z' }),
        pr(11, 'MERGED', 'feat/a', 'feat/b', { mergedAt: '2026-12-01T10:00:11Z' }),
        pr(12, 'OPEN', 'feat/a', 'feat/c'),
      ],
    }),
  });
  assert.equal(withBase.code, 1);
  assert.equal(seen.length, 1, 'repo view was not called when --base was provided');
  const parsed = JSON.parse(withBase.out);
  assert.deepEqual(parsed.map((x) => [x.kind, x.pr, x.base]), [['stranded', 11, 10], ['retarget', 12, 10]]);
  assert.match(withBase.err, /^next: /);

  // Text form with STRANDED and RETARGET prefixes -> exit 1.
  const textFail = await runCli(['stack-check', '--base', 'main'], {
    runGh: makeRunner({
      prs: [
        pr(10, 'MERGED', 'main', 'feat/a', { mergedAt: '2026-12-01T10:00:00Z' }),
        pr(11, 'MERGED', 'feat/a', 'feat/b', { mergedAt: '2026-12-01T10:00:11Z' }),
        pr(12, 'OPEN', 'feat/a', 'feat/c'),
      ],
    }),
  });
  assert.equal(textFail.code, 1);
  assert.match(textFail.out, /^STRANDED #11 merged into feat\/a after #10/m);
  assert.match(textFail.out, /^RETARGET #12 targets feat\/a, whose pull request #10 is already merged/m);
});

test('stack-check: exit 2 when gh is missing, fails (includes stderr), or prints invalid JSON', async () => {
  // Missing gh (ENOENT).
  const missing = runStackCheck({
    runGh: () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) }),
  });
  assert.equal(missing.code, 2);
  assert.match(missing.err, /gh is missing/);

  // gh repo view failure includes gh stderr.
  const viewFail = await runCli(['stack-check'], {
    runGh: () => ({ status: 1, stdout: '', stderr: 'not a git repository (or any parent)', error: null }),
  });
  assert.equal(viewFail.code, 2);
  assert.equal(viewFail.out, '');
  assert.match(viewFail.err, /gh repo view failed.*not a git repository/);
  assert.doesNotMatch(viewFail.err, /^next:/m);

  // gh pr list failure includes gh stderr.
  const listFail = await runCli(['stack-check', '--base', 'main'], {
    runGh: () => ({ status: 4, stdout: '', stderr: 'gh auth login required', error: null }),
  });
  assert.equal(listFail.code, 2);
  assert.match(listFail.err, /gh pr list failed.*gh auth login required/);

  // Invalid JSON from repo view.
  const badViewJson = await runCli(['stack-check'], {
    runGh: () => ({ status: 0, stdout: 'not-json', stderr: '', error: null }),
  });
  assert.equal(badViewJson.code, 2);
  assert.match(badViewJson.err, /gh repo view printed invalid JSON/);

  // Invalid JSON from pr list.
  const badListJson = await runCli(['stack-check', '--base', 'main'], {
    runGh: () => ({ status: 0, stdout: '{bad', stderr: '', error: null }),
  });
  assert.equal(badListJson.code, 2);
  assert.match(badListJson.err, /gh pr list printed invalid JSON/);

  // Non-array JSON from pr list.
  const nonArray = await runCli(['stack-check', '--base', 'main'], {
    runGh: () => ({ status: 0, stdout: '{"oops":true}', stderr: '', error: null }),
  });
  assert.equal(nonArray.code, 2);
  assert.match(nonArray.err, /gh pr list printed invalid JSON/);
});

test('stack-check CLI runs through ORC_TOOL_BIN_GH stub without real gh', () => {
  const dir = tempDir('stub');
  const stubPath = path.join(dir, 'gh-stub.mjs');
  fs.writeFileSync(
    stubPath,
    `const args = process.argv.slice(2);
if (args[0] === 'repo' && args[1] === 'view') {
  process.stdout.write(JSON.stringify({ defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'list') {
  process.stdout.write(JSON.stringify([
    { number: 1, state: 'MERGED', baseRefName: 'main', headRefName: 'feat/base', mergedAt: '2026-12-01T10:00:00Z', closedAt: '2026-12-01T10:00:00Z', title: 'Base' },
    { number: 2, state: 'MERGED', baseRefName: 'feat/base', headRefName: 'feat/child', mergedAt: '2026-12-01T10:00:11Z', closedAt: '2026-12-01T10:00:11Z', title: 'Child' }
  ]));
  process.exit(0);
}
process.stderr.write('unexpected gh call\\n');
process.exit(1);
`,
  );
  const env = { ...process.env, ORC_TOOL_BIN_GH: stubPath };
  const r = spawnSync(process.execPath, [ORC, 'stack-check', '--repo-dir', dir], { env, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /^STRANDED #2 merged into feat\/base after #1 had already merged:/m);
  assert.match(r.stderr, /^next: /m);
});

test('stackProblems: same-name head and base, equal merge times, and a re-landed pull request are not problems', () => {
  // A fork pull request can have the same head and base branch name: it is not stacked on itself.
  assert.deepEqual(stackProblems([pr(80, 'OPEN', 'feat/self', 'feat/self')], 'main'), []);
  // Stranded needs the base merged strictly earlier.
  const at = '2026-12-02T08:00:00Z';
  assert.deepEqual(
    stackProblems([pr(1, 'MERGED', 'main', 'feat/base', { mergedAt: at }), pr(2, 'MERGED', 'feat/base', 'feat/child', { mergedAt: at })], 'main'),
    [],
  );
  const stranded = [
    pr(10, 'MERGED', 'main', 'feat/base', { mergedAt: '2026-12-02T08:00:00Z' }),
    pr(11, 'MERGED', 'feat/base', 'feat/child', { mergedAt: '2026-12-02T08:00:11Z' }),
  ];
  const kinds = (extra) => stackProblems([...stranded, ...extra], 'main').map((p) => p.kind);
  assert.deepEqual(kinds([]), ['stranded']);
  // Re-landed from the child branch, or from the base branch, after the stranded merge.
  assert.deepEqual(kinds([pr(12, 'MERGED', 'main', 'feat/child', { mergedAt: '2026-12-02T09:00:00Z' })]), []);
  assert.deepEqual(kinds([pr(12, 'MERGED', 'main', 'feat/base', { mergedAt: '2026-12-02T09:00:00Z' })]), []);
  // A re-landing pull request that is still open counts as handled; a closed one, or one merged earlier, does not.
  assert.deepEqual(kinds([pr(12, 'OPEN', 'main', 'feat/child')]), []);
  assert.deepEqual(kinds([pr(12, 'CLOSED', 'main', 'feat/child', { closedAt: '2026-12-02T09:00:00Z' })]), ['stranded']);
  assert.deepEqual(kinds([pr(9, 'MERGED', 'main', 'feat/child', { mergedAt: '2026-12-01T09:00:00Z' })]), ['stranded']);
  // A later merge into another branch is not a re-land.
  assert.deepEqual(kinds([pr(12, 'MERGED', 'release', 'feat/child', { mergedAt: '2026-12-02T09:00:00Z' })]), ['stranded']);
});

test('runStackCheck: --base origin/<branch> names the same branch', () => {
  const rows = [pr(1, 'MERGED', 'main', 'feat/base', { mergedAt: '2026-12-02T08:00:00Z' }), pr(2, 'OPEN', 'feat/base', 'feat/child')];
  const r = runStackCheck({ repoDir: REPO, base: 'origin/main', runGh: () => ({ status: 0, stdout: JSON.stringify(rows), stderr: '', error: null }) });
  assert.equal(r.defaultBranch, 'main');
  assert.deepEqual(r.problems.map((p) => p.kind), ['retarget']);
  assert.equal(r.code, 1);
});
