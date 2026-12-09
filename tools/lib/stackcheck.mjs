// Stacked pull request check: finds PRs that merged into a feature branch whose own PR had already merged or was
// closed (stranded commits), open PRs targeting a merged or closed base PR (must retarget), and open PRs stacked on
// open PRs. A long-lived branch (main, master, develop, release/*) is never a stacked base.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveExecutable } from './dispatch.mjs';
import { baseBranchName } from './automerge.mjs';

export const STACKCHECK_USAGE = 'usage: stack-check [--repo-dir <dir>] [--base <branch>] [--json]';
export const PR_LIST_FIELDS = 'number,state,baseRefName,headRefName,mergedAt,closedAt,isCrossRepository';
// How many pull requests one run reads, newest first. A run that gets this many says so: an older base PR is not seen.
export const PR_LIST_LIMIT = 1000;

const COMMAND_TIMEOUT_MS = 60 * 1000;
const childEnv = (env) => ({ ...env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GCM_INTERACTIVE: 'never' });

// Branches that take pull requests for as long as the repo lives. A pull request into one is not stacked, even though
// the branch is itself the head of release pull requests: retargeting it would point feature work at production.
const LONG_LIVED = ['main', 'master', 'develop'];
const LONG_LIVED_PREFIX = /^(?:release|hotfix)\//;
export function longLivedBranches(env = process.env) {
  const extra = String(env?.ORC_PROTECTED_BRANCHES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return [...LONG_LIVED, ...extra];
}
const isLongLived = (branch, names) => names.includes(branch) || LONG_LIVED_PREFIX.test(branch);

function parseIsoTime(value) {
  if (typeof value !== 'string' || !value.trim()) return NaN;
  return Date.parse(value);
}

function timeRank(value) {
  const t = parseIsoTime(value);
  return Number.isFinite(t) ? t : -Infinity;
}

function isValidPr(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (!Number.isSafeInteger(entry.number) || entry.number <= 0) return false;
  if (typeof entry.state !== 'string' || !entry.state.trim()) return false;
  if (typeof entry.baseRefName !== 'string' || !entry.baseRefName.trim()) return false;
  if (typeof entry.headRefName !== 'string' || !entry.headRefName.trim()) return false;
  return true;
}

const newest = (list, field) => [...list].sort((a, b) => timeRank(b[field]) - timeRank(a[field]) || b.number - a.number)[0];

// Picks the base PR among the PRs whose head is the child's base branch. An open child is stacked on the open PR when
// there is one (a reused or reopened branch), else on the most recently merged, else the most recently closed. A
// merged child is judged against the most recently merged PR, then an open one, then the most recently closed.
function pickBasePr(candidates, child) {
  const others = candidates.filter((c) => c.number !== child.number);
  const merged = others.filter((c) => c.state === 'MERGED');
  const closed = others.filter((c) => c.state === 'CLOSED');
  const open = others.filter((c) => c.state === 'OPEN').sort((a, b) => b.number - a.number)[0];
  const lastMerged = merged.length ? newest(merged, 'mergedAt') : null;
  const lastClosed = closed.length ? newest(closed, 'closedAt') : null;
  return child.state === 'OPEN' ? (open ?? lastMerged ?? lastClosed ?? null) : (lastMerged ?? open ?? lastClosed ?? null);
}

// Pure check over gh pr list JSON rows. Returns [{kind, pr, base, text}]. `longLived` names the branches that are
// never a stacked base, besides the default branch and release/* and hotfix/*.
export function stackProblems(prs, defaultBranch, longLived = LONG_LIVED) {
  if (!Array.isArray(prs) || typeof defaultBranch !== 'string' || !defaultBranch.trim()) return [];
  const valid = prs.filter(isValidPr);
  // A pull request from a fork has its head branch in another repository: its name can match a branch here without
  // being that branch, so it is never a base.
  const byHead = Map.groupBy(valid.filter((p) => p.isCrossRepository !== true), (p) => p.headRefName);
  const problems = [];
  for (const p of valid) {
    if (p.baseRefName === defaultBranch || isLongLived(p.baseRefName, longLived)) continue;
    const base = pickBasePr(byHead.get(p.baseRefName) ?? [], p);
    if (!base) continue;
    if (p.state === 'MERGED' && base.state !== 'OPEN') {
      const baseDone = parseIsoTime(base.state === 'MERGED' ? base.mergedAt : base.closedAt);
      const prMerged = parseIsoTime(p.mergedAt);
      // Already handled: another pull request from the same head or base branch into the default branch is open, or
      // merged after this one, so the commits are on their way or have landed. Without this a re-landed pull request
      // would fail every later run. (A later merged one from the base branch is the base picked above.)
      const relanded = valid.some(
        (q) =>
          q.number !== p.number &&
          q.number !== base.number &&
          q.baseRefName === defaultBranch &&
          (q.headRefName === p.headRefName || q.headRefName === p.baseRefName) &&
          (q.state === 'OPEN' || (q.state === 'MERGED' && parseIsoTime(q.mergedAt) > prMerged)),
      );
      if (relanded || !Number.isFinite(prMerged)) continue;
      // A base that merged earlier took none of this pull request's commits with it. A base closed without merging
      // never takes them anywhere, whichever came first.
      if (base.state === 'MERGED' && !(Number.isFinite(baseDone) && baseDone < prMerged)) continue;
      const why = base.state === 'MERGED' ? `after #${base.number} had already merged` : `and #${base.number} was closed without merging`;
      problems.push({
        kind: 'stranded',
        pr: p.number,
        base: base.number,
        text: `#${p.number} merged into ${p.baseRefName} ${why}: its commits did not reach ${defaultBranch}; re-land it with a new pull request from ${p.headRefName} (or from ${p.baseRefName}) into ${defaultBranch}`,
      });
    } else if (p.state === 'OPEN' && base.state !== 'OPEN') {
      const stateWord = base.state === 'MERGED' ? 'merged' : 'closed';
      // Where the base pull request went (or was meant to go): the next branch down the stack, often the default one.
      problems.push({
        kind: 'retarget',
        pr: p.number,
        base: base.number,
        text: `#${p.number} targets ${p.baseRefName}, whose pull request #${base.number} is already ${stateWord}: retarget it before merging (gh pr edit ${p.number} --base ${base.baseRefName})`,
      });
    } else if (p.state === 'OPEN' && base.state === 'OPEN') {
      problems.push({
        kind: 'stacked',
        pr: p.number,
        base: base.number,
        text: `#${p.number} is stacked on #${base.number}: merge #${base.number} first, then retarget #${p.number} to ${base.baseRefName} before merging it`,
      });
    }
  }
  return problems;
}

export function formatProblem(p) {
  return `${p.kind.toUpperCase()} ${p.text}`;
}

export function stackCheckNext(problems, defaultBranch) {
  const hasStranded = problems.some((p) => p.kind === 'stranded');
  const hasRetarget = problems.some((p) => p.kind === 'retarget');
  const hasStacked = problems.some((p) => p.kind === 'stacked');
  if (hasStranded && hasRetarget) {
    return `re-land each STRANDED pull request into ${defaultBranch} and retarget each RETARGET pull request to the branch its line names before merging`;
  }
  if (hasStranded) {
    return `re-land each STRANDED pull request into ${defaultBranch} with a new pull request`;
  }
  if (hasRetarget) {
    return 'retarget each RETARGET pull request to the branch its line names before merging it';
  }
  if (hasStacked) {
    return 'merge each base pull request first, then retarget its stacked pull requests to the branch their lines name before merging them';
  }
  return 'no stacked pull requests need retargeting';
}

function defaultRunGh(gh, args, { cwd, env }) {
  const r = spawnSync(gh.command, [...gh.pre, ...args], {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env: childEnv(env),
    maxBuffer: 64 * 1024 * 1024,
    timeout: COMMAND_TIMEOUT_MS,
  });
  return {
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: r.error ?? null,
  };
}

function ghFailure(label, res) {
  if (res.error?.code === 'ENOENT') {
    return `stack-check: gh is missing (${res.error.message})`;
  }
  const stderrText = String(res.stderr ?? '').trim();
  const detail = stderrText || res.error?.message || `exit ${res.status ?? 'unknown'}`;
  const exitPart = res.status !== null && res.status !== undefined ? ` (exit ${res.status})` : '';
  return `stack-check: gh ${label} failed${exitPart}: ${detail}`;
}

export function runStackCheck({ repoDir, base = null, env = process.env, runGh = null } = {}) {
  const dir = path.resolve(repoDir ?? process.cwd());
  let exec;
  if (typeof runGh === 'function') {
    exec = (args) => runGh(args, { cwd: dir, env });
  } else {
    if (!fs.existsSync(dir)) {
      return { code: 2, err: `stack-check: ${dir} does not exist` };
    }
    const gh = resolveExecutable('gh', 'gh', env);
    if (gh.missing) {
      return { code: 2, err: 'stack-check: gh is missing (not installed or not on PATH; set ORC_TOOL_BIN_GH to its full path)' };
    }
    if (gh.unusable) {
      return { code: 2, err: `stack-check: gh is unusable: ${gh.unusable}` };
    }
    exec = (args) => defaultRunGh(gh, args, { cwd: dir, env });
  }

  // `--base origin/main`, the form review-tier and automerge take, names the same branch.
  let defaultBranch = typeof base === 'string' && base.trim() ? baseBranchName(base) : null;
  if (!defaultBranch) {
    const viewRes = exec(['repo', 'view', '--json', 'defaultBranchRef']);
    if (viewRes.error || viewRes.status !== 0) {
      return { code: 2, err: ghFailure('repo view', viewRes) };
    }
    let parsed;
    try {
      parsed = JSON.parse(viewRes.stdout);
    } catch {
      return { code: 2, err: 'stack-check: gh repo view printed invalid JSON' };
    }
    const name = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.defaultBranchRef?.name : null;
    if (typeof name !== 'string' || !name.trim()) {
      return { code: 2, err: 'stack-check: gh repo view printed invalid JSON (missing defaultBranchRef.name)' };
    }
    defaultBranch = name.trim();
  }

  const listRes = exec(['pr', 'list', '--state', 'all', '--limit', String(PR_LIST_LIMIT), '--json', PR_LIST_FIELDS]);
  if (listRes.error || listRes.status !== 0) {
    return { code: 2, err: ghFailure('pr list', listRes) };
  }
  let prs;
  try {
    prs = JSON.parse(listRes.stdout);
  } catch {
    return { code: 2, err: 'stack-check: gh pr list printed invalid JSON' };
  }
  if (!Array.isArray(prs)) {
    return { code: 2, err: 'stack-check: gh pr list printed invalid JSON (expected an array)' };
  }

  const problems = stackProblems(prs, defaultBranch, longLivedBranches(env));
  const failed = problems.some((p) => p.kind === 'stranded' || p.kind === 'retarget');
  return { code: failed ? 1 : 0, defaultBranch, problems, truncated: prs.length >= PR_LIST_LIMIT };
}
