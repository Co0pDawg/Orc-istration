// PR size and review tier for workflows/peer-review.md (`orc pr-size`), once workflows/peer-review-score.sh. Same path
// classes, exclusions, score and tiers. A rename (`a => b`, `dir/{a => b}/f`) is classed by its old side.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

export const TESTS_RE = /(^|\/)(tests?|__tests__|spec)\/|\.Tests?\/|[._-](test|spec)\.[^/]+$|_test\.[^/]+$/;
export const DOCS_RE = /(^|\/)docs\/|\.md$/;

// Generated and vendored files never count. Every pathspec is `top`, so a run from a subfolder still sees the whole diff.
const EXCLUDE = ['*package-lock.json', '*.lock', '*.min.*', '*.Designer.cs', '**/vendor/**', '**/node_modules/**'].map((p) => `:(top,exclude)${p}`);

export const tierOf = (score) => (score <= 100 ? 'S' : score <= 400 ? 'M' : score <= 1500 ? 'L' : 'XL');

// The records of `git diff --numstat` output, [added, deleted, path]: one per line, or per NUL when git wrote it with -z.
export const numstatRows = (text) => text.split(text.includes('\0') ? '\0' : '\n').map((r) => /^\s*(\S+)\s+(\S+)\s+([^]+)$/.exec(r)?.slice(1)).filter(Boolean);

// `numstat` is what `numstat` below returns. Binary files (`-` counts) are skipped.
export function score(numstat) {
  let product = 0;
  let tests = 0;
  let docs = 0;
  for (const [added, deleted, name] of numstatRows(numstat)) {
    if (added === '-') continue;
    const n = (Number(added) || 0) + (Number(deleted) || 0);
    const file = name.replace(/\{(.*?) => .*?\}/, '$1').split(' => ')[0];
    if (TESTS_RE.test(file)) tests += n;
    else if (DOCS_RE.test(file)) docs += n;
    else product += n;
  }
  // Tests and docs weigh a quarter, capped at 1000; retune from cost-log scores.
  const s = product + Math.min(1000, Math.floor((tests + docs) / 4));
  return { product, tests, docs, score: s, tier: tierOf(s) };
}

// `git diff --numstat` for `score`, without the generated and vendored files. With `renames: false` a rename is a delete
// plus an add under its real paths, and the records end in NUL, so no path is quoted or cut.
export function numstat(repoDir, base, head, { renames = true } = {}) {
  const how = renames ? ['-M'] : ['--no-renames', '-z'];
  return git(repoDir, ['diff', '--numstat', ...how, `${base}...${head}`, '--', ':(top)', ...EXCLUDE]);
}

// Throws when a --sensitive value is not a JavaScript regular expression.
export function checkSensitive(sensitive, cmd) {
  if (!sensitive) return;
  try {
    new RegExp(sensitive, 'i');
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).split('\n')[0];
    throw new Error(`${cmd}: --sensitive ${JSON.stringify(sensitive)} is not a valid regular expression (${why})`);
  }
}

export const formatScore = (r) => `product=${r.product} tests=${r.tests} docs=${r.docs} score=${r.score} size_tier=${r.tier}`;

// Non-test, non-doc changed paths matching the sensitive regex (case-insensitive); the caller bumps the tier.
export function riskPaths(names, sensitive) {
  const re = new RegExp(sensitive, 'i');
  return names.split('\n').filter((p) => p !== '' && !TESTS_RE.test(p) && !DOCS_RE.test(p) && re.test(p));
}

// core.quotePath=false: git would otherwise print a path with non-ASCII letters quoted, which no pattern matches.
function git(repoDir, args) {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: repoDir, encoding: 'utf8', shell: false, maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw new Error(`pr-size: git: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`pr-size: git ${args.slice(0, 3).join(' ')} failed: ${(r.stderr || '').trim() || `exit ${r.status}`}`);
  return r.stdout;
}

// Returns the output lines: the score line, then one `risk: <path>` per sensitive hit.
// --sensitive is a JavaScript regular expression (the script used grep -E: POSIX classes such as [[:upper:]] are not
// supported).
export function prSize(repoDir, base, head, sensitive) {
  checkSensitive(sensitive, 'pr-size');
  if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) throw new Error(`pr-size: ${repoDir} is not a git repository`);
  // Only git's own "not a git repository" answer is reported as one; git missing, or any other rev-parse failure
  // (such as "dubious ownership"), shows what went wrong. LC_ALL=C keeps git's messages untranslated for the match.
  const probe = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: repoDir, encoding: 'utf8', shell: false, env: { ...process.env, LC_ALL: 'C' } });
  if (probe.error) throw new Error(`pr-size: cannot run git (${probe.error.code === 'ENOENT' ? 'git is not installed or not on PATH' : probe.error.message})`);
  if (probe.status !== 0) {
    const said = (probe.stderr || '').trim();
    if (/not a git repository/i.test(said)) throw new Error(`pr-size: ${repoDir} is not a git repository`);
    throw new Error(`pr-size: git rev-parse failed in ${repoDir}: ${said || `exit ${probe.status}`}`);
  }
  const range = `${base}...${head}`;
  const lines = [formatScore(score(numstat(repoDir, base, head)))];
  if (sensitive) lines.push(...riskPaths(git(repoDir, ['diff', '--name-only', range]), sensitive).map((p) => `risk: ${p}`));
  return lines;
}
