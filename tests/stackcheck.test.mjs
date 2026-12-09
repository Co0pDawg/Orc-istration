// orc stack-check: pure stackProblems logic and CLI with injected runner / stub gh (never real gh).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { main } from '../tools/orc.mjs';
import { stackProblems, runStackCheck, PR_LIST_FIELDS } from '../tools/lib/stackcheck.mjs';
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
    // Two closed PRs and one open PR from the same head (none merged) -> picks the most recently closed (#202).
    pr(201, 'CLOSED', 'main', 'feat/closed-reused', { closedAt: '2026-12-01T08:00:00Z' }),
    pr(202, 'CLOSED', 'main', 'feat/closed-reused', { closedAt: '2026-12-04T08:00:00Z' }),
    pr(203, 'OPEN', 'main', 'feat/closed-reused'),
    pr(204, 'OPEN', 'feat/closed-reused', 'feat/child-closed-reused'),
  ];

  const got = stackProblems(prs, 'main');
  assert.deepEqual(
    got.map(({ kind, pr: p, base }) => ({ kind, pr: p, base })),
    [
      { kind: 'stranded', pr: 104, base: 102 },
      { kind: 'retarget', pr: 204, base: 202 },
    ],
  );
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
  assert.deepEqual(seen[1], ['pr', 'list', '--state', 'all', '--limit', '200', '--json', PR_LIST_FIELDS]);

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
