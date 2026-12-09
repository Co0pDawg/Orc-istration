// Stacked pull request check: finds PRs that merged into a base branch after that base PR had already merged
// (stranded commits), open PRs targeting a merged/closed base PR (must retarget), and open PRs stacked on open PRs.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveExecutable } from './dispatch.mjs';

export const STACKCHECK_USAGE = 'usage: stack-check [--repo-dir <dir>] [--base <branch>] [--json]';
export const PR_LIST_FIELDS = 'number,state,baseRefName,headRefName,mergedAt,closedAt,title';

const COMMAND_TIMEOUT_MS = 60 * 1000;
const childEnv = (env) => ({ ...env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GCM_INTERACTIVE: 'never' });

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

// Picks the base PR whose headRefName matches the child's baseRefName:
// most recently merged, else most recently closed, else open (ties broken by highest PR number).
function pickBasePr(candidates, selfNumber) {
  const others = candidates.filter((c) => c.number !== selfNumber);
  if (!others.length) return null;
  const merged = others.filter((c) => c.state === 'MERGED');
  if (merged.length) {
    return merged.sort((a, b) => timeRank(b.mergedAt) - timeRank(a.mergedAt) || b.number - a.number)[0];
  }
  const closed = others.filter((c) => c.state === 'CLOSED');
  if (closed.length) {
    return closed.sort((a, b) => timeRank(b.closedAt) - timeRank(a.closedAt) || b.number - a.number)[0];
  }
  const open = others.filter((c) => c.state === 'OPEN');
  if (open.length) {
    return open.sort((a, b) => b.number - a.number)[0];
  }
  return null;
}

// Pure check over gh pr list JSON rows. Returns [{kind, pr, base, text}].
export function stackProblems(prs, defaultBranch) {
  if (!Array.isArray(prs) || typeof defaultBranch !== 'string' || !defaultBranch.trim()) return [];
  const valid = prs.filter(isValidPr);
  const byHead = new Map();
  for (const p of valid) {
    let list = byHead.get(p.headRefName);
    if (!list) {
      list = [];
      byHead.set(p.headRefName, list);
    }
    list.push(p);
  }
  const problems = [];
  for (const p of valid) {
    if (p.baseRefName === defaultBranch) continue;
    const candidates = byHead.get(p.baseRefName);
    if (!candidates) continue;
    const base = pickBasePr(candidates, p.number);
    if (!base) continue;
    if (p.state === 'MERGED' && base.state === 'MERGED') {
      const baseMerged = parseIsoTime(base.mergedAt);
      const prMerged = parseIsoTime(p.mergedAt);
      // Already handled: a later pull request from the same head or base branch into the default branch is open, or
      // merged after this one, so the commits are on their way or have landed. Without this a re-landed pull request
      // would fail every later run.
      const relanded = valid.some(
        (q) =>
          q.number !== p.number &&
          q.number !== base.number &&
          q.baseRefName === defaultBranch &&
          (q.headRefName === p.headRefName || q.headRefName === p.baseRefName) &&
          (q.state === 'OPEN' || (q.state === 'MERGED' && parseIsoTime(q.mergedAt) > prMerged)),
      );
      if (Number.isFinite(baseMerged) && Number.isFinite(prMerged) && baseMerged < prMerged && !relanded) {
        problems.push({
          kind: 'stranded',
          pr: p.number,
          base: base.number,
          text: `#${p.number} merged into ${p.baseRefName} after #${base.number} had already merged: its commits did not reach ${defaultBranch}; re-land it with a new pull request from ${p.headRefName} (or from ${p.baseRefName}) into ${defaultBranch}`,
        });
      }
    } else if (p.state === 'OPEN' && (base.state === 'MERGED' || base.state === 'CLOSED')) {
      const stateWord = base.state === 'MERGED' ? 'merged' : 'closed';
      problems.push({
        kind: 'retarget',
        pr: p.number,
        base: base.number,
        text: `#${p.number} targets ${p.baseRefName}, whose pull request #${base.number} is already ${stateWord}: retarget it before merging (gh pr edit ${p.number} --base ${defaultBranch})`,
      });
    } else if (p.state === 'OPEN' && base.state === 'OPEN') {
      problems.push({
        kind: 'stacked',
        pr: p.number,
        base: base.number,
        text: `#${p.number} is stacked on #${base.number}: merge #${base.number} first, then retarget #${p.number} to ${defaultBranch} before merging it`,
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
    return `re-land each STRANDED pull request and retarget each RETARGET pull request to ${defaultBranch} before merging`;
  }
  if (hasStranded) {
    return `re-land each STRANDED pull request into ${defaultBranch} with a new pull request`;
  }
  if (hasRetarget) {
    return `retarget each RETARGET pull request to ${defaultBranch} before merging`;
  }
  if (hasStacked) {
    return `merge each base pull request first, then retarget its stacked pull requests to ${defaultBranch} before merging them`;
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
  let defaultBranch = typeof base === 'string' && base.trim() ? base.trim().replace(/^origin\//, '') : null;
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

  const listRes = exec(['pr', 'list', '--state', 'all', '--limit', '200', '--json', PR_LIST_FIELDS]);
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

  const problems = stackProblems(prs, defaultBranch);
  const failed = problems.some((p) => p.kind === 'stranded' || p.kind === 'retarget');
  return { code: failed ? 1 : 0, defaultBranch, problems };
}
