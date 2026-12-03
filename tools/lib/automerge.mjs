// Opt-in auto-merge for Light-tier (tests and docs only) pull requests within the owner's trial limit.
// Off by default: enabled only by `autoMerge` in ~/.orc/config.json. Fails closed on every check and logs every merge.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { orcHome } from './config.mjs';
import { resolveExecutable } from './dispatch.mjs';
import { parseGithubRemote } from './queue.mjs';
import { reviewTier, uncommitted, changedPaths, isLightPath } from './reviewtier.mjs';

export const AUTOMERGE_USAGE =
  'usage: automerge --pr <n> --refuter "<text>" [--base <ref>] [--repo-dir <dir>] [--method merge|squash|rebase] [--apply]';
export const DEFAULT_LIMIT = 10;
export const METHODS = ['merge', 'squash', 'rebase'];
export const LOG_HEADER = 'time | repo | pr | commit | paths | method | refuter';

const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const ALLOWED_CHANGE_TYPES = new Set(['ADDED', 'MODIFIED', 'DELETED']);
const SHA_RE = /^[0-9a-f]{40,64}$/i;
const COMMAND_TIMEOUT_MS = 60 * 1000;

export const logFilePath = (env = process.env) => path.join(orcHome(env), 'log', 'automerge.md');

const firstLine = (text) =>
  String(text ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean) ?? '';

// Counts the merge lines recorded in automerge.md (ignoring blank lines, the header and markdown headings/separators).
export function countMerges(text) {
  const lines = String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  let count = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line === LOG_HEADER || /^\|?\s*time\s*\|/i.test(line)) continue;
    if (line.startsWith('#')) continue;
    if (/^\|?[\s:-]+\|[\s|:-]*$/.test(line)) continue;
    count++;
  }
  return count;
}

// Extracts the branch name from a git base ref (e.g. `origin/main` -> `main`, `refs/remotes/origin/main` -> `main`).
export function baseBranchName(base, remotes = ['origin']) {
  const raw = String(base ?? '').trim();
  if (raw.startsWith('refs/remotes/')) {
    const rest = raw.slice('refs/remotes/'.length);
    const slash = rest.indexOf('/');
    return slash >= 0 ? rest.slice(slash + 1) : rest;
  }
  if (raw.startsWith('refs/heads/')) return raw.slice('refs/heads/'.length);
  const sorted = [...new Set([...remotes, 'origin'])].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const r of sorted) {
    if (raw.startsWith(`${r}/`)) return raw.slice(r.length + 1);
  }
  return raw;
}

// Evaluates GitHub's files and changedFiles fields. Fails closed on missing or malformed entries,
// truncated or mismatched counts, renamed/copied/missing/unknown changeType, and any non-Light path.
export function evaluateFiles(prData) {
  if (!prData || typeof prData !== 'object' || Array.isArray(prData)) {
    return { ok: false, reason: 'gh pr view returned invalid files' };
  }
  const files = Object.hasOwn(prData, 'files') ? prData.files : undefined;
  if (!Array.isArray(files)) {
    return { ok: false, reason: 'gh pr view returned invalid files' };
  }
  const changedFiles = Object.hasOwn(prData, 'changedFiles') ? prData.changedFiles : undefined;
  if (typeof changedFiles !== 'number' || !Number.isSafeInteger(changedFiles) || changedFiles < 1) {
    return { ok: false, reason: 'gh pr view returned invalid changedFiles' };
  }
  if (files.length !== changedFiles) {
    return {
      ok: false,
      reason:
        files.length < changedFiles
          ? `GitHub lists ${files.length} of ${changedFiles} changed files; too large to check`
          : `GitHub lists ${files.length} of ${changedFiles} changed files; count does not match`,
    };
  }
  const deciding = [];
  for (const entry of files) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: 'gh pr view returned invalid file entry' };
    }
    const filePath = Object.hasOwn(entry, 'path') ? entry.path : undefined;
    if (typeof filePath !== 'string' || !filePath.trim()) {
      return { ok: false, reason: 'gh pr view returned a file entry without a path' };
    }
    const changeType = Object.hasOwn(entry, 'changeType') ? entry.changeType : undefined;
    if (changeType === 'RENAMED' || changeType === 'COPIED') {
      return { ok: false, reason: `renamed or copied on GitHub: ${filePath}; cannot check its old path` };
    }
    if (typeof changeType !== 'string' || !ALLOWED_CHANGE_TYPES.has(changeType)) {
      const kind = typeof changeType === 'string' && changeType ? changeType : 'missing';
      return {
        ok: false,
        reason: `unknown changeType on GitHub for ${filePath} (${kind}); cannot check its old path`,
      };
    }
    if (!isLightPath(filePath)) {
      deciding.push(filePath);
    }
  }
  if (deciding.length) {
    const more = deciding.length > 3 ? ` and ${deciding.length - 3} more` : '';
    return {
      ok: false,
      reason: `not tests or docs on GitHub: ${deciding.slice(0, 3).join(', ')}${more}`,
      total: files.length,
      failed: deciding.length,
    };
  }
  return { ok: true, count: files.length };
}

// Evaluates GitHub's statusCheckRollup array. Fails closed on empty rollups, unknown check types, unknown statuses,
// conclusions or states, and never de-duplicates entries that share a name.
export function evaluateChecks(rollup) {
  if (!Array.isArray(rollup)) return { ok: false, reason: 'gh pr view returned invalid statusCheckRollup' };
  if (!rollup.length) return { ok: false, reason: 'no CI checks on the PR head' };
  const failing = [];
  for (const entry of rollup) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      failing.push('<invalid check> (not an object)');
      continue;
    }
    const type = Object.hasOwn(entry, '__typename') ? entry.__typename : undefined;
    if (type === 'CheckRun') {
      const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : '<unnamed CheckRun>';
      const status = typeof entry.status === 'string' ? entry.status : '';
      const conclusion = typeof entry.conclusion === 'string' ? entry.conclusion : '';
      if (status === 'COMPLETED' && PASSING_CONCLUSIONS.has(conclusion)) continue;
      if (status !== 'COMPLETED') {
        const detail = status ? (conclusion ? `${status}/${conclusion}` : status) : 'unknown';
        failing.push(`${name} (${detail})`);
      } else {
        failing.push(`${name} (${conclusion || 'COMPLETED/unknown'})`);
      }
    } else if (type === 'StatusContext') {
      const name =
        (typeof entry.context === 'string' && entry.context.trim()) ||
        (typeof entry.name === 'string' && entry.name.trim()) ||
        '<unnamed StatusContext>';
      const state = typeof entry.state === 'string' ? entry.state : '';
      if (state === 'SUCCESS') continue;
      failing.push(`${name} (${state || 'unknown'})`);
    } else {
      const name =
        (typeof entry.name === 'string' && entry.name.trim()) ||
        (typeof entry.context === 'string' && entry.context.trim()) ||
        '<unnamed>';
      const kind = typeof type === 'string' && type ? type : 'missing __typename';
      failing.push(`${name} (unknown check type: ${kind})`);
    }
  }
  if (failing.length) {
    const more = failing.length > 3 ? ` and ${failing.length - 3} more` : '';
    return { ok: false, reason: `CI checks not green: ${failing.slice(0, 3).join(', ')}${more}`, total: rollup.length, failed: failing.length };
  }
  return { ok: true, passed: rollup.length };
}

export function sanitizeRefuter(text) {
  return String(text ?? '')
    .replace(/\r\n?|\n/g, ' ')
    .replace(/\|/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim();
}

export function repoLabel(remoteUrl, repoDir) {
  const remote = parseGithubRemote(remoteUrl);
  if (remote) return `${remote.owner}/${remote.repo}`;
  return sanitizeRefuter(path.basename(path.resolve(repoDir))) || 'unknown';
}

export function formatLogLine({ time, repoName, pr, headOid, pathCount, method, refuter }) {
  return `${time} | ${sanitizeRefuter(repoName)} | #${pr} | ${headOid.slice(0, 7)} | ${pathCount} paths | ${method} | ${sanitizeRefuter(refuter)}`;
}

const childEnv = (env) => ({ ...env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GCM_INTERACTIVE: 'never' });

function execBin(command, args, { cwd, env }) {
  const r = spawnSync(command, args, {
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

function runGh(gh, args, { cwd, env }) {
  return execBin(gh.command, [...gh.pre, ...args], { cwd, env });
}

function runGit(args, { cwd, env }) {
  return execBin('git', args, { cwd, env });
}

function errDetail(res) {
  const line = firstLine(res.stderr);
  if (line) return line;
  if (res.error) return res.error.message;
  return `exit ${res.status ?? 'unknown'}`;
}

export function runAutomerge({ pr, refuter, base = 'origin/main', repoDir, method = 'merge', apply = false, cfg, env = process.env, now }) {
  const refuse = (reason, next = `PR #${pr} stays a draft for the owner`) => ({
    code: 1,
    line: `REFUSED: ${reason}`,
    next,
  });

  // 1. Config.
  if (!cfg?.config || !Object.hasOwn(cfg.config, 'autoMerge') || !cfg.config.autoMerge) {
    return refuse(`auto-merge is off: no autoMerge in ${cfg?.file ?? 'config.json'}; the PR stays a draft`);
  }
  const autoMerge = cfg.config.autoMerge;
  if (autoMerge.tier !== 'light') {
    return refuse('auto-merge is off: autoMerge.tier must be "light"; the PR stays a draft');
  }
  const limit = autoMerge.limit ?? DEFAULT_LIMIT;

  // 2. Trial limit.
  const logFile = logFilePath(env);
  let loggedCount = 0;
  if (fs.existsSync(logFile)) {
    let existing;
    try {
      existing = fs.readFileSync(logFile, 'utf8');
    } catch (e) {
      return refuse(`cannot read auto-merge log ${logFile}: ${e instanceof Error ? e.message : String(e)}`);
    }
    loggedCount = countMerges(existing);
  }
  if (loggedCount >= limit) {
    return refuse(`trial limit reached: ${loggedCount} of ${limit} merges logged in ${logFile}; review them before raising autoMerge.limit`);
  }

  // 3. Working tree.
  const dir = path.resolve(repoDir);
  if (!fs.existsSync(dir)) {
    return refuse(`${dir} does not exist`);
  }
  const dirty = uncommitted(dir);
  if (dirty > 0) {
    return refuse(`${dirty} uncommitted change(s) in ${dir}; commit or clean them first`);
  }

  // 4. Tier.
  let tierResult;
  let pathCount;
  try {
    tierResult = reviewTier(dir, base);
    if (tierResult.tier === 'Light-eligible' && tierResult.reason !== 'no changed paths') {
      const m = /^all (\d+) changed path\(s\)/.exec(tierResult.reason);
      pathCount = m ? Number(m[1]) : changedPaths(dir, base).length;
    } else {
      pathCount = 0;
    }
  } catch (e) {
    return refuse(e instanceof Error ? e.message : String(e));
  }
  if (tierResult.tier !== 'Light-eligible') {
    return refuse(tierResult.reason);
  }
  if (pathCount < 1) {
    return refuse(`no changes against ${base}`);
  }

  // 5. Pull request.
  const gh = resolveExecutable('gh', 'gh', env);
  if (gh.missing) {
    return refuse('gh is not installed or not on PATH (set ORC_TOOL_BIN_GH to its full path)');
  }
  if (gh.unusable) {
    return refuse(`gh is unusable: ${gh.unusable}`);
  }
  const viewRes = runGh(
    gh,
    ['pr', 'view', String(pr), '--json', 'state,isDraft,headRefOid,baseRefName,statusCheckRollup,files,changedFiles'],
    { cwd: dir, env },
  );
  if (viewRes.error || viewRes.status !== 0) {
    return refuse(`gh pr view failed: ${errDetail(viewRes)}`);
  }
  let prData;
  try {
    prData = JSON.parse(viewRes.stdout);
  } catch {
    return refuse('gh pr view returned invalid JSON');
  }
  if (!prData || typeof prData !== 'object' || Array.isArray(prData)) {
    return refuse('gh pr view returned invalid JSON');
  }
  if (prData.state !== 'OPEN') {
    const state = typeof prData.state === 'string' && prData.state ? prData.state : 'unknown';
    return refuse(`PR #${pr} is ${state}, not OPEN`);
  }
  if (typeof prData.isDraft !== 'boolean') {
    return refuse('gh pr view returned invalid isDraft');
  }
  const remotesRes = runGit(['remote'], { cwd: dir, env });
  const remotes = remotesRes.status === 0 ? remotesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  const expectedBase = baseBranchName(base, remotes);
  const actualBase = typeof prData.baseRefName === 'string' ? prData.baseRefName : '';
  if (!actualBase || actualBase !== expectedBase) {
    return refuse(`PR #${pr} targets ${actualBase || 'unknown'}, not ${expectedBase} (from --base ${base})`);
  }
  const headRes = runGit(['rev-parse', 'HEAD'], { cwd: dir, env });
  if (headRes.error || headRes.status !== 0) {
    return refuse(`git rev-parse HEAD failed: ${errDetail(headRes)}`);
  }
  const localHead = headRes.stdout.trim();
  const prHead = typeof prData.headRefOid === 'string' ? prData.headRefOid.trim() : '';
  if (!SHA_RE.test(localHead)) {
    return refuse('git rev-parse HEAD returned an invalid commit hash');
  }
  if (!SHA_RE.test(prHead)) {
    return refuse('gh pr view returned an invalid headRefOid');
  }
  if (prHead.toLowerCase() !== localHead.toLowerCase()) {
    return refuse(`PR #${pr} head ${prHead.slice(0, 7)} does not match local HEAD ${localHead.slice(0, 7)}; the branch must be pushed and checked out`);
  }
  const ghFiles = evaluateFiles(prData);
  if (!ghFiles.ok) {
    return refuse(ghFiles.reason);
  }

  // 6. CI.
  const ci = evaluateChecks(prData.statusCheckRollup);
  if (!ci.ok) {
    return refuse(ci.reason);
  }

  // Dry run (without --apply).
  if (!apply) {
    return {
      code: 0,
      line: `ELIGIBLE: PR #${pr} (${pathCount} changed paths, all tests or docs; ${ci.passed} checks passed); rerun with --apply to mark it ready and merge`,
      next: `rerun with --apply to mark PR #${pr} ready and merge it`,
    };
  }

  // Apply: mark ready if draft, then merge.
  let markedReady = false;
  if (prData.isDraft) {
    const readyRes = runGh(gh, ['pr', 'ready', String(pr)], { cwd: dir, env });
    if (readyRes.error || readyRes.status !== 0) {
      return refuse(`gh pr ready failed: ${errDetail(readyRes)}`);
    }
    markedReady = true;
  }

  const mergeRes = runGh(gh, ['pr', 'merge', String(pr), `--${method}`, '--match-head-commit', prHead], { cwd: dir, env });
  if (mergeRes.error || mergeRes.status !== 0) {
    const why = errDetail(mergeRes);
    const stateRes = runGh(gh, ['pr', 'view', String(pr), '--json', 'state'], { cwd: dir, env });
    let afterState = null;
    if (!stateRes.error && stateRes.status === 0) {
      try {
        const parsed = JSON.parse(stateRes.stdout);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.hasOwn(parsed, 'state') && typeof parsed.state === 'string') {
          afterState = parsed.state;
        }
      } catch {
        // Unparseable JSON leaves afterState null so we refuse without running --undo.
      }
    }
    if (afterState !== 'MERGED') {
      if (afterState === 'OPEN') {
        if (markedReady) {
          const undoRes = runGh(gh, ['pr', 'ready', String(pr), '--undo'], { cwd: dir, env });
          if (undoRes.error || undoRes.status !== 0) {
            return refuse(
              `merge failed: ${why}; returning PR to draft also failed: ${errDetail(undoRes)}`,
              `returning PR #${pr} to draft failed; check PR #${pr} on GitHub so it stays a draft for the owner`,
            );
          }
          return refuse(`merge failed: ${why}; PR returned to draft`);
        }
        return refuse(`merge failed: ${why}`);
      }
      return refuse(
        `merge failed: ${why}; could not confirm the state of PR #${pr}`,
        `check PR #${pr} on GitHub to see whether it merged and, if it did, record it by hand in ${logFile}`,
      );
    }
  }

  // Log the merge.
  const topRes = runGit(['rev-parse', '--show-toplevel'], { cwd: dir, env });
  const topDir = topRes.status === 0 && topRes.stdout.trim() ? topRes.stdout.trim() : dir;
  const originRes = runGit(['config', '--get', 'remote.origin.url'], { cwd: dir, env });
  const originUrl = originRes.status === 0 ? originRes.stdout.trim() : '';
  const time = typeof now === 'function' ? now() : new Date().toISOString();
  const entry = formatLogLine({
    time,
    repoName: repoLabel(originUrl, topDir),
    pr,
    headOid: prHead,
    pathCount,
    method,
    refuter,
  });

  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const existing = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    const prefix = !existing ? `${LOG_HEADER}\n` : existing.endsWith('\n') ? '' : '\n';
    fs.appendFileSync(logFile, `${prefix}${entry}\n`, 'utf8');
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      code: 1,
      line: `MERGED: PR #${pr}, but not logged: ${msg}`,
      next: `PR #${pr} is already merged; record it by hand in ${logFile} so the trial count stays accurate`,
    };
  }

  const total = loggedCount + 1;
  return {
    code: 0,
    line: `MERGED: PR #${pr} (${total} of ${limit} trial merges)`,
    next: `continue with the remaining wrap-up steps (worktrees and board); review ${logFile} once the trial limit is reached`,
  };
}
