// Opt-in auto-merge for Light-tier (tests and docs only) pull requests within the owner's trial limit.
// Off by default: enabled only by `autoMerge` in ~/.orc/config.json. Fails closed on every check and logs every merge.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { orcHome } from './config.mjs';
import { resolveExecutable } from './dispatch.mjs';
import { parseGithubRemote } from './queue.mjs';
import { uncommitted, changedPaths, classify, isLightPath } from './reviewtier.mjs';

export const AUTOMERGE_USAGE =
  'usage: automerge --pr <n> --refuter "<text>" [--base <ref>] [--repo-dir <dir>] [--method merge|squash|rebase] [--apply]';
export const DEFAULT_LIMIT = 10;
export const DEFAULT_SETTLE_MS = 10000;
export const MAX_SETTLE_MS = 60000;
export const METHODS = ['merge', 'squash', 'rebase'];
export const LOG_HEADER = 'time | repo | pr | commit | paths | method | status | refuter';
export const PR_VIEW_FIELDS =
  'state,isDraft,headRefOid,baseRefName,statusCheckRollup,files,changedFiles,url,mergeable,reviewDecision';

const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const ALLOWED_CHANGE_TYPES = new Set(['ADDED', 'MODIFIED', 'DELETED']);
const SHA_RE = /^[0-9a-f]{40,64}$/i;
const COMMAND_TIMEOUT_MS = 60 * 1000;

export const logFilePath = (env = process.env) => path.join(orcHome(env), 'log', 'automerge.md');
export const lockFilePath = (env = process.env) => path.join(orcHome(env), 'log', 'automerge.lock');

export function parseSettleMs(env = process.env) {
  const raw = env?.ORC_AUTOMERGE_SETTLE_MS;
  if (raw === undefined) return DEFAULT_SETTLE_MS;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return NaN;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_SETTLE_MS) return NaN;
  return n;
}

const firstLine = (text) =>
  String(text ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean) ?? '';

const describeValue = (v) => (v === undefined ? 'missing' : v === null ? 'null' : v === '' ? 'empty' : String(v));

// Counts the data rows recorded in automerge.md (pending or merged; ignoring blank lines, headers and markdown separators).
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

// Extracts `owner/repo` from a pull request URL (`https://<host>/<owner>/<repo>/pull/<n>`), or null.
export function parsePrUrlRepo(url) {
  if (typeof url !== 'string') return null;
  const m = /^https:\/\/[^/?#\s]+\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/\d+(?:\/.*)?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

// Evaluates GitHub's files and changedFiles fields. Fails closed on missing or malformed entries,
// truncated or mismatched counts, duplicate paths, renamed/copied/missing/unknown changeType, and any non-Light path.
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
  const seen = new Set();
  const deciding = [];
  for (const entry of files) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: 'gh pr view returned invalid file entry' };
    }
    const filePath = Object.hasOwn(entry, 'path') ? entry.path : undefined;
    if (typeof filePath !== 'string' || !filePath.trim()) {
      return { ok: false, reason: 'gh pr view returned a file entry without a path' };
    }
    const normPath = filePath.replace(/\\/g, '/');
    if (seen.has(normPath)) {
      return { ok: false, reason: `duplicate path in GitHub file list: ${filePath}` };
    }
    seen.add(normPath);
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

// Evaluates GitHub's mergeable and reviewDecision fields. Fails closed on any missing or unexpected value.
export function evaluateMergeability(prData) {
  if (!prData || typeof prData !== 'object' || Array.isArray(prData)) {
    return { ok: false, reason: 'gh pr view returned invalid mergeability' };
  }
  const mergeable = Object.hasOwn(prData, 'mergeable') ? prData.mergeable : undefined;
  if (mergeable === 'UNKNOWN') {
    return { ok: false, reason: 'mergeability not computed yet; run again' };
  }
  if (mergeable !== 'MERGEABLE') {
    return { ok: false, reason: `PR is not mergeable (${describeValue(mergeable)})` };
  }
  const reviewDecision = Object.hasOwn(prData, 'reviewDecision') ? prData.reviewDecision : undefined;
  if (reviewDecision !== '' && reviewDecision !== null && reviewDecision !== 'APPROVED') {
    return { ok: false, reason: `PR review decision blocks merge (${describeValue(reviewDecision)})` };
  }
  return { ok: true };
}

// Evaluates GitHub's statusCheckRollup array. Fails closed on empty rollups, unknown check types, unknown statuses,
// conclusions or states, all-skipped/neutral rollups, and never de-duplicates entries that share a name.
export function evaluateChecks(rollup) {
  if (!Array.isArray(rollup)) return { ok: false, reason: 'gh pr view returned invalid statusCheckRollup' };
  if (!rollup.length) return { ok: false, reason: 'no CI checks on the PR head' };
  const failing = [];
  let succeeded = 0;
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
      if (status === 'COMPLETED' && PASSING_CONCLUSIONS.has(conclusion)) {
        if (conclusion === 'SUCCESS') succeeded++;
        continue;
      }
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
      if (state === 'SUCCESS') {
        succeeded++;
        continue;
      }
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
  if (succeeded < 1) {
    return { ok: false, reason: 'no check succeeded (all skipped or neutral)', total: rollup.length, failed: 0 };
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

export function repoLabel(remoteUrl, repoDir, prUrl = '') {
  const fromPr = parsePrUrlRepo(prUrl);
  if (fromPr) return fromPr;
  const remote = parseGithubRemote(remoteUrl);
  if (remote) return `${remote.owner}/${remote.repo}`;
  return sanitizeRefuter(path.basename(path.resolve(repoDir))) || 'unknown';
}

export function formatLogLine({ time, repoName, pr, headOid, pathCount, method, status = 'merged', refuter }) {
  return `${time} | ${sanitizeRefuter(repoName)} | #${pr} | ${headOid.slice(0, 7)} | ${pathCount} paths | ${method} | ${status} | ${sanitizeRefuter(refuter)}`;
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

function readLogText(logFile) {
  try {
    return { ok: true, text: fs.readFileSync(logFile, 'utf8'), exists: true };
  } catch (e) {
    if (e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT') {
      // On Windows, reading through a regular file as a parent folder reports ENOENT rather than ENOTDIR.
      try {
        const parentStat = fs.statSync(path.dirname(logFile));
        if (!parentStat.isDirectory()) {
          return { ok: false, error: `cannot read auto-merge log ${logFile}: ${path.dirname(logFile)} is not a directory` };
        }
      } catch (se) {
        if (!(se && typeof se === 'object' && 'code' in se && se.code === 'ENOENT')) {
          const smsg = se instanceof Error ? se.message : String(se);
          return { ok: false, error: `cannot read auto-merge log ${logFile}: ${smsg}` };
        }
      }
      return { ok: true, text: '', exists: false };
    }
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: `cannot read auto-merge log ${logFile}: ${msg}` };
  }
}

function writeAtomic(file, content) {
  const tmp = `${file}.orc-tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw e;
  }
}

function removePendingRow(logFile, pendingRow) {
  try {
    const current = fs.readFileSync(logFile, 'utf8');
    const hadTrailingNl = current.endsWith('\n');
    const lines = current.split('\n');
    if (hadTrailingNl) lines.pop();
    const idx = lines.lastIndexOf(pendingRow);
    if (idx === -1) return { ok: true };
    lines.splice(idx, 1);
    const nextText = lines.length ? `${lines.join('\n')}\n` : '';
    writeAtomic(logFile, nextText);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function markRowMerged(logFile, pendingRow, mergedRow) {
  const current = fs.readFileSync(logFile, 'utf8');
  const hadTrailingNl = current.endsWith('\n');
  const lines = current.split('\n');
  if (hadTrailingNl) lines.pop();
  const idx = lines.lastIndexOf(pendingRow);
  if (idx === -1) throw new Error('pending row not found in log');
  lines[idx] = mergedRow;
  writeAtomic(logFile, `${lines.join('\n')}\n`);
}

function parseJsonObject(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'gh pr view returned invalid JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'gh pr view returned invalid JSON' };
  }
  return { ok: true, value: parsed };
}

function fetchFullPrView(gh, pr, { cwd, env }) {
  const viewRes = runGh(gh, ['pr', 'view', String(pr), '--json', PR_VIEW_FIELDS], { cwd, env });
  if (viewRes.error || viewRes.status !== 0) {
    return { ok: false, reason: `gh pr view failed: ${errDetail(viewRes)}` };
  }
  return parseJsonObject(viewRes.stdout);
}

// Validates a full gh pr view payload after base and local HEAD are known (used on both the first and second views).
function validatePrPayload(prData, { pr, base, expectedBase, localHead, requireNotDraft = false }) {
  if (prData.state !== 'OPEN') {
    const state = typeof prData.state === 'string' && prData.state ? prData.state : 'unknown';
    return { ok: false, reason: `PR #${pr} is ${state}, not OPEN`, state };
  }
  if (typeof prData.isDraft !== 'boolean') {
    return { ok: false, reason: 'gh pr view returned invalid isDraft' };
  }
  if (requireNotDraft && prData.isDraft) {
    return { ok: false, reason: `PR #${pr} is still a draft` };
  }
  const actualBase = typeof prData.baseRefName === 'string' ? prData.baseRefName : '';
  if (!actualBase || actualBase !== expectedBase) {
    return { ok: false, reason: `PR #${pr} targets ${actualBase || 'unknown'}, not ${expectedBase} (from --base ${base})` };
  }
  const prHead = typeof prData.headRefOid === 'string' ? prData.headRefOid.trim() : '';
  if (!SHA_RE.test(prHead)) {
    return { ok: false, reason: 'gh pr view returned an invalid headRefOid' };
  }
  if (prHead.toLowerCase() !== localHead.toLowerCase()) {
    return {
      ok: false,
      reason: `PR #${pr} head ${prHead.slice(0, 7)} does not match local HEAD ${localHead.slice(0, 7)}; the branch must be pushed and checked out`,
    };
  }
  const ghFiles = evaluateFiles(prData);
  if (!ghFiles.ok) {
    return { ok: false, reason: ghFiles.reason };
  }
  const mergeability = evaluateMergeability(prData);
  if (!mergeability.ok) {
    return { ok: false, reason: mergeability.reason };
  }
  const ci = evaluateChecks(prData.statusCheckRollup);
  if (!ci.ok) {
    return { ok: false, reason: ci.reason };
  }
  return { ok: true, prHead, ghFiles, ci };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runAutomerge({
  pr,
  refuter,
  base = 'origin/main',
  repoDir,
  method = 'merge',
  apply = false,
  cfg,
  env = process.env,
  now,
  sleep = defaultSleep,
  settleMs,
}) {
  const defaultNext = `PR #${pr} was not changed by this run`;
  const refuse = (reason, next = defaultNext) => ({
    code: 1,
    line: `REFUSED: ${reason}`,
    next,
  });

  const cleanRefuter = sanitizeRefuter(refuter);
  const waitMs = settleMs !== undefined ? settleMs : parseSettleMs(env);
  if (Number.isNaN(waitMs)) {
    return refuse(`invalid ORC_AUTOMERGE_SETTLE_MS: must be a whole number from 0 to ${MAX_SETTLE_MS}`);
  }

  // 1. Config.
  if (!cfg?.config?.autoMerge) {
    return refuse(`auto-merge is off: no autoMerge in ${cfg?.file ?? 'config.json'}`);
  }
  const autoMerge = cfg.config.autoMerge;
  if (autoMerge.tier !== 'light') {
    return refuse('auto-merge is off: autoMerge.tier must be "light"');
  }
  const limit = autoMerge.limit ?? DEFAULT_LIMIT;

  // 2. Trial limit.
  const logFile = logFilePath(env);
  const initialRead = readLogText(logFile);
  if (!initialRead.ok) {
    return refuse(initialRead.error);
  }
  const loggedCount = countMerges(initialRead.text);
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
  let localPaths;
  try {
    localPaths = changedPaths(dir, base);
  } catch (e) {
    return refuse(e instanceof Error ? e.message : String(e));
  }
  const tierResult = classify(localPaths);
  if (tierResult.tier !== 'Light-eligible') {
    return refuse(tierResult.reason);
  }
  if (localPaths.length < 1) {
    return refuse(`no changes against ${base}`);
  }
  const localPathCount = localPaths.length;

  // 5. Pull request: state OPEN, base, head, GitHub file list, mergeability, CI.
  const gh = resolveExecutable('gh', 'gh', env);
  if (gh.missing) {
    return refuse('gh is not installed or not on PATH (set ORC_TOOL_BIN_GH to its full path)');
  }
  if (gh.unusable) {
    return refuse(`gh is unusable: ${gh.unusable}`);
  }
  const firstView = fetchFullPrView(gh, pr, { cwd: dir, env });
  if (!firstView.ok) {
    return refuse(firstView.reason);
  }
  const prData = firstView.value;
  if (prData.state !== 'OPEN') {
    const state = typeof prData.state === 'string' && prData.state ? prData.state : 'unknown';
    return refuse(`PR #${pr} is ${state}, not OPEN`);
  }
  if (typeof prData.isDraft !== 'boolean') {
    return refuse('gh pr view returned invalid isDraft');
  }
  const draftNext = `PR #${pr} stays a draft for the owner`;
  const untouchedNext = prData.isDraft ? draftNext : defaultNext;

  const remotesRes = runGit(['remote'], { cwd: dir, env });
  if (remotesRes.error || remotesRes.status !== 0) {
    return refuse(`git remote failed: ${errDetail(remotesRes)}`, untouchedNext);
  }
  const remotes = remotesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const expectedBase = baseBranchName(base, remotes);
  const actualBase = typeof prData.baseRefName === 'string' ? prData.baseRefName : '';
  if (!actualBase || actualBase !== expectedBase) {
    return refuse(`PR #${pr} targets ${actualBase || 'unknown'}, not ${expectedBase} (from --base ${base})`, untouchedNext);
  }

  const headRes = runGit(['rev-parse', 'HEAD'], { cwd: dir, env });
  if (headRes.error || headRes.status !== 0) {
    return refuse(`git rev-parse HEAD failed: ${errDetail(headRes)}`, untouchedNext);
  }
  const localHead = headRes.stdout.trim();
  if (!SHA_RE.test(localHead)) {
    return refuse('git rev-parse HEAD returned an invalid commit hash', untouchedNext);
  }

  const firstCheck = validatePrPayload(prData, { pr, base, expectedBase, localHead });
  if (!firstCheck.ok) {
    return refuse(firstCheck.reason, untouchedNext);
  }
  const { prHead, ghFiles, ci } = firstCheck;

  // Dry run (without --apply): takes no lock and writes nothing.
  if (!apply) {
    return {
      code: 0,
      line: `ELIGIBLE: PR #${pr} (${localPathCount} changed paths, all tests or docs; ${ci.passed} checks passed); rerun with --apply to mark it ready and merge`,
      next: `rerun with --apply to mark PR #${pr} ready and merge it`,
    };
  }

  const timestamp = () => (typeof now === 'function' ? now() : new Date().toISOString());
  const pendingNext = `check PR #${pr} on GitHub and then set the pending row in ${logFile} to merged or delete it`;

  // Apply step 1: create log folder and take exclusive lock.
  const logDir = path.dirname(logFile);
  try {
    fs.mkdirSync(logDir, { recursive: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return refuse(`cannot create auto-merge log folder ${logDir}: ${msg}`, untouchedNext);
  }

  const lockFile = lockFilePath(env);
  try {
    fs.writeFileSync(lockFile, `${JSON.stringify({ pid: process.pid, time: timestamp() })}\n`, { encoding: 'utf8', flag: 'wx' });
  } catch (e) {
    if (e && typeof e === 'object' && 'code' in e && e.code === 'EEXIST') {
      let holderPid = 'unknown';
      let holderTime = 'unknown';
      try {
        const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8').trim());
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (parsed.pid !== undefined && parsed.pid !== null && String(parsed.pid).trim()) holderPid = String(parsed.pid).trim();
          if (typeof parsed.time === 'string' && parsed.time.trim()) holderTime = parsed.time.trim();
        }
      } catch {
        // Corrupt or unreadable lock file still refuses with unknown holder details.
      }
      return refuse(
        `another automerge run holds ${lockFile} (pid ${holderPid}, since ${holderTime}); if none is running, delete it`,
        untouchedNext,
      );
    }
    const msg = e instanceof Error ? e.message : String(e);
    return refuse(`cannot create auto-merge lock ${lockFile}: ${msg}`, untouchedNext);
  }

  try {
    // Apply step 2: count rows again under the lock.
    const lockedRead = readLogText(logFile);
    if (!lockedRead.ok) {
      return refuse(lockedRead.error, untouchedNext);
    }
    const lockedCount = countMerges(lockedRead.text);
    if (lockedCount >= limit) {
      return refuse(
        `trial limit reached: ${lockedCount} of ${limit} merges logged in ${logFile}; review them before raising autoMerge.limit`,
        untouchedNext,
      );
    }

    // Apply step 3: reserve trial slot by appending a pending row before any GitHub write.
    let repoName = parsePrUrlRepo(prData.url);
    if (!repoName) {
      const topRes = runGit(['rev-parse', '--show-toplevel'], { cwd: dir, env });
      const topDir = topRes.status === 0 && topRes.stdout.trim() ? topRes.stdout.trim() : dir;
      const originRes = runGit(['config', '--get', 'remote.origin.url'], { cwd: dir, env });
      const originUrl = originRes.status === 0 ? originRes.stdout.trim() : '';
      repoName = repoLabel(originUrl, topDir);
    }
    const time = timestamp();
    const pendingRow = formatLogLine({
      time,
      repoName,
      pr,
      headOid: prHead,
      pathCount: ghFiles.count,
      method,
      status: 'pending',
      refuter: cleanRefuter,
    });
    let mergedRow = formatLogLine({
      time,
      repoName,
      pr,
      headOid: prHead,
      pathCount: ghFiles.count,
      method,
      status: 'merged',
      refuter: cleanRefuter,
    });

    const prefix = !lockedRead.text ? `${LOG_HEADER}\n` : lockedRead.text.endsWith('\n') ? '' : '\n';
    try {
      fs.appendFileSync(logFile, `${prefix}${pendingRow}\n`, 'utf8');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return refuse(`cannot write auto-merge log ${logFile}: ${msg}`, untouchedNext);
    }

    // Apply step 4: mark ready if draft, verifying state on failure.
    let markedReady = false;
    if (prData.isDraft) {
      const readyRes = runGh(gh, ['pr', 'ready', String(pr)], { cwd: dir, env });
      if (readyRes.error || readyRes.status !== 0) {
        const why = errDetail(readyRes);
        const checkRes = runGh(gh, ['pr', 'view', String(pr), '--json', 'state,isDraft'], { cwd: dir, env });
        let readErr = null;
        let checkState = null;
        let checkDraft = null;
        if (checkRes.error || checkRes.status !== 0) {
          readErr = errDetail(checkRes);
        } else {
          const parsed = parseJsonObject(checkRes.stdout);
          if (!parsed.ok) {
            readErr = parsed.reason;
          } else {
            const st = Object.hasOwn(parsed.value, 'state') ? parsed.value.state : undefined;
            const dr = Object.hasOwn(parsed.value, 'isDraft') ? parsed.value.isDraft : undefined;
            if (typeof st !== 'string' || !st || typeof dr !== 'boolean') {
              readErr = 'gh pr view returned invalid state or isDraft';
            } else {
              checkState = st;
              checkDraft = dr;
            }
          }
        }

        if (!readErr && checkState === 'OPEN' && checkDraft === true) {
          const rm = removePendingRow(logFile, pendingRow);
          if (!rm.ok) {
            return refuse(
              `gh pr ready failed: ${why}; PR is still a draft, but could not remove pending row from ${logFile}: ${rm.error}`,
              pendingNext,
            );
          }
          return refuse(`gh pr ready failed: ${why}; PR is still a draft`, draftNext);
        }
        if (!readErr && checkState === 'OPEN' && checkDraft === false) {
          const undoRes = runGh(gh, ['pr', 'ready', String(pr), '--undo'], { cwd: dir, env });
          if (!undoRes.error && undoRes.status === 0) {
            const rm = removePendingRow(logFile, pendingRow);
            if (!rm.ok) {
              return refuse(
                `gh pr ready failed: ${why}; PR had become ready and was returned to draft, but could not remove pending row from ${logFile}: ${rm.error}`,
                pendingNext,
              );
            }
            return refuse(`gh pr ready failed: ${why}; PR had become ready and was returned to draft`, draftNext);
          }
          return refuse(
            `gh pr ready failed: ${why}; PR became ready and returning it to draft failed: ${errDetail(undoRes)}; pending row kept in ${logFile}`,
            `returning PR #${pr} to draft failed; ${pendingNext}`,
          );
        }
        if (!readErr) {
          return refuse(
            `gh pr ready failed: ${why}; PR #${pr} is now ${checkState}; pending row kept in ${logFile}`,
            pendingNext,
          );
        }
        return refuse(
          `gh pr ready failed: ${why}; could not confirm draft state (${readErr}); pending row kept in ${logFile}`,
          pendingNext,
        );
      }
      markedReady = true;
    }

    // Apply step 5: settle wait, then full gh pr view and re-check.
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    const secondView = fetchFullPrView(gh, pr, { cwd: dir, env });
    let recheckFailure = null;
    let secondState = null;
    if (!secondView.ok) {
      recheckFailure = secondView.reason;
    } else {
      secondState = typeof secondView.value.state === 'string' ? secondView.value.state : null;
      const secondCheck = validatePrPayload(secondView.value, { pr, base, expectedBase, localHead, requireNotDraft: true });
      if (!secondCheck.ok) {
        recheckFailure = secondCheck.reason;
      } else if (secondCheck.ghFiles.count !== ghFiles.count) {
        mergedRow = formatLogLine({
          time,
          repoName,
          pr,
          headOid: prHead,
          pathCount: secondCheck.ghFiles.count,
          method,
          status: 'merged',
          refuter: cleanRefuter,
        });
      }
    }

    if (recheckFailure) {
      if (markedReady) {
        if (secondState === 'MERGED') {
          return refuse(
            `after marking ready: ${recheckFailure}; pending row kept in ${logFile}`,
            pendingNext,
          );
        }
        const undoRes = runGh(gh, ['pr', 'ready', String(pr), '--undo'], { cwd: dir, env });
        if (undoRes.error || undoRes.status !== 0) {
          return refuse(
            `after marking ready: ${recheckFailure}; returning PR to draft also failed: ${errDetail(undoRes)}; pending row kept in ${logFile}`,
            `returning PR #${pr} to draft failed; ${pendingNext}`,
          );
        }
        const rm = removePendingRow(logFile, pendingRow);
        if (!rm.ok) {
          return refuse(
            `after marking ready: ${recheckFailure}; PR returned to draft, but could not remove pending row from ${logFile}: ${rm.error}`,
            pendingNext,
          );
        }
        return refuse(`after marking ready: ${recheckFailure}; PR returned to draft`, draftNext);
      }
      const rm = removePendingRow(logFile, pendingRow);
      // This run did not mark the PR ready, so a draft here means someone else changed it during the wait.
      const secondIsDraft = secondView.ok ? secondView.value.isDraft : undefined;
      const becameDraft = secondState === 'OPEN' && secondIsDraft === true;
      const recheckText = becameDraft ? `PR #${pr} was ready and is now a draft (changed outside this run)` : recheckFailure;
      const stateSuffix = secondState === 'OPEN' && secondIsDraft === false ? '; PR was already ready and stays ready' : '';
      if (!rm.ok) {
        return refuse(
          `on re-check: ${recheckText}${stateSuffix}, but could not remove pending row from ${logFile}: ${rm.error}`,
          pendingNext,
        );
      }
      return refuse(`on re-check: ${recheckText}${stateSuffix}`, defaultNext);
    }

    // Apply step 6: run gh pr merge.
    const mergeRes = runGh(gh, ['pr', 'merge', String(pr), `--${method}`, '--match-head-commit', prHead], { cwd: dir, env });
    const mergeFailed = Boolean(mergeRes.error || mergeRes.status !== 0);
    const mergeWhy = mergeFailed ? errDetail(mergeRes) : 'gh pr merge exited 0';
    // A merge call that exited 0 did not fail, so the outcomes below must not say it did.
    const mergeLabel = mergeFailed ? `merge failed: ${mergeWhy}` : 'gh pr merge exited 0';

    // Apply step 7: always confirm state and headRefOid on GitHub.
    const finalRes = runGh(gh, ['pr', 'view', String(pr), '--json', 'state,headRefOid'], { cwd: dir, env });
    let finalReadErr = null;
    let finalState = null;
    let finalHead = '';
    if (finalRes.error || finalRes.status !== 0) {
      finalReadErr = errDetail(finalRes);
    } else {
      const parsed = parseJsonObject(finalRes.stdout);
      if (!parsed.ok) {
        finalReadErr = parsed.reason;
      } else {
        const st = Object.hasOwn(parsed.value, 'state') ? parsed.value.state : undefined;
        const hd = Object.hasOwn(parsed.value, 'headRefOid') ? parsed.value.headRefOid : undefined;
        if (typeof st !== 'string' || !st) {
          finalReadErr = 'gh pr view returned invalid state';
        } else {
          finalState = st;
          finalHead = typeof hd === 'string' ? hd.trim() : '';
        }
      }
    }

    if (!finalReadErr && finalState === 'MERGED') {
      if (!SHA_RE.test(finalHead)) {
        finalReadErr = 'gh pr view returned an invalid headRefOid';
      } else if (finalHead.toLowerCase() === prHead.toLowerCase()) {
        try {
          markRowMerged(logFile, pendingRow, mergedRow);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return {
            code: 1,
            line: `MERGED: PR #${pr}, but its log row is still pending: ${msg}`,
            next: `PR #${pr} is already merged; update its pending row in ${logFile} to merged`,
          };
        }
        const total = lockedCount + 1;
        return {
          code: 0,
          line: `MERGED: PR #${pr} (${total} of ${limit} trial merges)`,
          next: `continue with the remaining wrap-up steps (worktrees and board); review ${logFile} once the trial limit is reached`,
        };
      } else {
        const rm = removePendingRow(logFile, pendingRow);
        if (!rm.ok) {
          return refuse(
            `PR #${pr} was merged at ${finalHead.slice(0, 7)}, not the commit this run checked (${prHead.slice(0, 7)}); could not remove pending row from ${logFile}: ${rm.error}`,
            pendingNext,
          );
        }
        return refuse(
          `PR #${pr} was merged at ${finalHead.slice(0, 7)}, not the commit this run checked (${prHead.slice(0, 7)}); not counted`,
          `PR #${pr} was merged at ${finalHead.slice(0, 7)} outside this run; review it on GitHub`,
        );
      }
    }

    if (!finalReadErr && finalState === 'OPEN') {
      if (mergeFailed) {
        if (markedReady) {
          const undoRes = runGh(gh, ['pr', 'ready', String(pr), '--undo'], { cwd: dir, env });
          if (undoRes.error || undoRes.status !== 0) {
            return refuse(
              `merge failed: ${mergeWhy}; returning PR to draft also failed: ${errDetail(undoRes)}`,
              `returning PR #${pr} to draft failed; ${pendingNext}`,
            );
          }
          const rm = removePendingRow(logFile, pendingRow);
          if (!rm.ok) {
            return refuse(
              `merge failed: ${mergeWhy}; PR returned to draft, but could not remove pending row from ${logFile}: ${rm.error}`,
              pendingNext,
            );
          }
          return refuse(`merge failed: ${mergeWhy}; PR returned to draft`, draftNext);
        }
        const rm = removePendingRow(logFile, pendingRow);
        if (!rm.ok) {
          return refuse(
            `merge failed: ${mergeWhy}; PR was already ready and stays ready, but could not remove pending row from ${logFile}: ${rm.error}`,
            pendingNext,
          );
        }
        return refuse(`merge failed: ${mergeWhy}; PR was already ready and stays ready`, defaultNext);
      }
      return refuse(
        `gh accepted the merge but PR #${pr} is still open (queued, or auto-merge enabled); it is counted as pending in ${logFile}`,
        pendingNext,
      );
    }

    if (!finalReadErr && finalState === 'CLOSED') {
      const rm = removePendingRow(logFile, pendingRow);
      if (!rm.ok) {
        return refuse(
          `${mergeLabel}; PR #${pr} is CLOSED, but could not remove pending row from ${logFile}: ${rm.error}`,
          pendingNext,
        );
      }
      return refuse(`${mergeLabel}; PR #${pr} is CLOSED`, `PR #${pr} is CLOSED on GitHub`);
    }

    const detail = finalReadErr ?? `unexpected state ${finalState}`;
    return refuse(
      `${mergeLabel}; could not confirm the state of PR #${pr}: ${detail}`,
      pendingNext,
    );
  } finally {
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // Best-effort lock release.
    }
  }
}
