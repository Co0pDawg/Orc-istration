#!/usr/bin/env node
// Checks a change report (contract and rules: change-report.md) against the commit it describes, prints it as
// markdown and, with --session, writes it to the user's local board.
// Usage: node orchestration/change-report.mjs <report.json> [--repo <dir>] [--session <id>] [--format chat|pr]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ISO_RULE, isIso, isObject } from './sprint/make-story.mjs';
import { BOARD_TIMEOUT_MS } from './sprint/sprint-log.mjs';
import { loadConfig } from '../tools/lib/config.mjs';
import { knownTools } from '../tools/lib/models.mjs';
import { decodeText, readText } from '../tools/lib/text.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const RISKS = ['high', 'medium', 'low'];
export const FORMATS = ['chat', 'pr'];
// Azure DevOps refuses a description over 4,000 characters; the rest is room for How to test and the footer.
export const PR_LIMIT = 3200;
const UNDESCRIBED_SHOWN = { chat: 30, pr: 8 };
const UNDESCRIBED_SENT = 200;

const REPORT_KEYS = ['at', 'commit', 'base', 'summary', 'items', 'checked', 'notRun'];
const ITEM_KEYS = ['title', 'ids', 'risk', 'why', 'happened', 'change', 'code', 'tests', 'open'];
const CODE_KEYS = ['file', 'lines', 'method', 'before', 'after'];
// The board refuses any other length.
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const SHA_RULE = 'must be a commit sha of 7 to 40 hex characters';
const LINES_RE = /^([1-9]\d*)(?:-([1-9]\d*))?$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const BOARD_ID_RE = /^[A-Za-z0-9_.~:@+-]{1,200}$/;
const LOCAL_BOARD_RE = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d+)\/?$/i;
const GIT_MAX_BYTES = 256 * 1024 * 1024;

const HELP = `usage: node change-report.mjs <report.json> [--repo <dir>] [--session <id>] [--format chat|pr]

Checks the report against its commit, then prints it as markdown, riskiest item first.
What a report holds and when to write one: change-report.md, beside this script.

Options:
  --repo <dir>          The git repository the report describes (default: the current folder)
  --session <id>        Also write the report to this session on the local board in config.json
  --format <chat|pr>    chat: everything (default). pr: compact, at most ${PR_LIMIT} characters
  --help, -h            Show this help

Exit 1: the report breaks the contract; names code, methods or tests that are not in the commit; has
a line range that touches no change since its base, or "before" or "after" code without a changed
line although the change has one on that side; or does not fit --format pr. Changed files that no
item names are listed at the end, which is not a failure; --session sends them along as "undescribed",
which a report file must not hold. A board that cannot be written is one line on stderr, and the exit
code stays 0.
`;

class CliError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliError';
  }
}

const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const splitLines = (text) => text.split(/\r\n|\r|\n/);
// The lines of `before` or `after` that must be in the file: not blank, and not a "..." cut mark.
const codeLines = (code) => splitLines(code).map((l) => l.trim()).filter((l) => l && l !== '...');

function parseLines(lines) {
  const m = typeof lines === 'string' ? LINES_RE.exec(lines) : null;
  if (!m) return null;
  const from = Number(m[1]);
  const to = m[2] === undefined ? from : Number(m[2]);
  return from <= to ? { from, to } : null;
}

const WORD_RE = /[\p{L}\p{M}\p{N}_$]+/gu;
const identifiers = (text) => (text.match(WORD_RE) ?? []).filter((word) => /[^\p{N}]/u.test(word));

// The bare names in a method text: "fn" from "ns::fn<T>(a, b)", both from "a() and b()". Each name with a parameter list
// counts, also in "fn?.()", "fn!()", "fn::<T>()" and "fn[T]()", so that a parameter or a return type is not taken for one;
// without any, the last name does.
export function methodNames(method) {
  let text = method.replace(/[-=]>/g, ' ');
  for (const [group, mark] of [[/<[^<>]*>/g, ''], [/\[[^[\]]*\]/g, ''], [/\([^()]*\)/g, '\0']]) {
    for (let before = ''; before !== text;) {
      before = text;
      text = text.replace(group, mark);
    }
  }
  const called = text.match(/[\p{L}\p{M}\p{N}_$]+[\s?!:.]*\0/gu) ?? [];
  const names = identifiers(called.join(' '));
  if (names.length) return names;
  const outside = identifiers(text);
  return (outside.length ? outside : identifiers(method)).slice(-1);
}

function isRepoPath(file) {
  return isText(file) && !CONTROL_RE.test(file) && !file.includes('\\') && !/^[A-Za-z]:/.test(file)
    && file.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

// Every way the report breaks the contract, each naming its path. A key the contract does not have is one of them:
// a misspelt "notRun" would otherwise drop what was not run without a word.
export function contractProblems(report) {
  if (!isObject(report)) return ['the report must be a JSON object'];
  const found = [];
  const needText = (v, at) => { if (!isText(v)) found.push(`${at}: must be non-empty text`); };
  const optText = (v, at) => { if (v !== undefined) needText(v, at); };
  const optTexts = (v, at) => {
    if (v === undefined) return;
    if (!Array.isArray(v)) found.push(`${at}: must be a list of texts`);
    else v.forEach((entry, i) => needText(entry, `${at}[${i}]`));
  };
  const onlyKeys = (obj, keys, prefix) => {
    for (const key of Object.keys(obj)) if (!keys.includes(key)) found.push(`${prefix}${oneLine(key)}: is not a key of the contract (${keys.join(', ')})`);
  };
  const needList = (v, at) => {
    if (Array.isArray(v) && v.length) return v;
    found.push(`${at}: must be a list with at least one entry`);
    return [];
  };

  const { undescribed, ...written } = report;
  if (undescribed !== undefined) found.push('undescribed: must not be written by hand, since this check works it out; remove the key');
  onlyKeys(written, REPORT_KEYS, '');
  if (!isIso(report.at)) found.push(`at: ${ISO_RULE}`);
  if (report.commit === undefined) found.push('commit: is required here, since every code entry is checked at it');
  else if (typeof report.commit !== 'string' || !SHA_RE.test(report.commit)) found.push(`commit: ${SHA_RULE}`);
  if (report.base === undefined) found.push('base: is required here, since the report must show what changed since it');
  else if (typeof report.base !== 'string' || !SHA_RE.test(report.base)) found.push(`base: ${SHA_RULE}`);
  needText(report.summary, 'summary');
  optTexts(report.checked, 'checked');
  optTexts(report.notRun, 'notRun');

  for (const [i, item] of needList(report.items, 'items').entries()) {
    const at = `items[${i}]`;
    if (!isObject(item)) {
      found.push(`${at}: must be an object`);
      continue;
    }
    onlyKeys(item, ITEM_KEYS, `${at}.`);
    for (const key of ['title', 'why', 'happened', 'change']) needText(item[key], `${at}.${key}`);
    if (!RISKS.includes(item.risk)) found.push(`${at}.risk: must be ${RISKS.join(', ')}`);
    optTexts(item.ids, `${at}.ids`);
    optTexts(item.tests, `${at}.tests`);
    if (Array.isArray(item.tests)) {
      item.tests.forEach((name, j) => {
        if (isText(name) && CONTROL_RE.test(name)) found.push(`${at}.tests[${j}]: must be one line`);
      });
    }
    optText(item.open, `${at}.open`);
    for (const [j, code] of needList(item.code, `${at}.code`).entries()) {
      const codeAt = `${at}.code[${j}]`;
      if (!isObject(code)) {
        found.push(`${codeAt}: must be an object`);
        continue;
      }
      onlyKeys(code, CODE_KEYS, `${codeAt}.`);
      if (!isRepoPath(code.file)) found.push(`${codeAt}.file: must be a path inside the repo with forward slashes (no drive, no leading "/", no "..")`);
      if (!parseLines(code.lines)) found.push(`${codeAt}.lines: must be a line or a range such as "12" or "12-20"`);
      optText(code.method, `${codeAt}.method`);
      if (isText(code.method) && !methodNames(code.method).length) found.push(`${codeAt}.method: must name a method`);
      for (const key of ['before', 'after']) {
        if (code[key] !== undefined && (typeof code[key] !== 'string' || !codeLines(code[key]).length)) {
          found.push(`${codeAt}.${key}: must hold at least one line of code; leave the key out when there is none`);
        }
      }
    }
  }
  return found;
}

// Set by a git hook or a user: these name another repository than --repo, or change how a path is read or a diff is made.
const GIT_ENV = new Set(['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_DIFF_OPTS', 'GIT_EXTERNAL_DIFF',
  'GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']);

// Runs git without a shell. A non-zero exit is returned; git missing or killed is an error.
function git(repo, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !GIT_ENV.has(name.toUpperCase())));
  try {
    const out = execFileSync('git', ['-C', repo, ...args], { env, maxBuffer: GIT_MAX_BYTES, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    return { status: 0, out, err: '' };
  } catch (e) {
    if (isObject(e) && typeof e.status === 'number') return { status: e.status, out: null, err: oneLine(e.stderr) };
    throw new CliError(`cannot run git: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// The full sha of a commit named by its sha, or null. A branch named like a short sha is not that commit.
function resolveCommit(repo, sha) {
  const r = git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${sha}^{commit}`]);
  const full = r.status === 0 ? r.out.toString('utf8').trim() : '';
  return full.startsWith(sha.toLowerCase()) ? full : null;
}

// Why these two full shas cannot be the two ends of a change, or null.
function ancestryProblem(repo, report, base, commit) {
  if (base === commit) return `base: ${report.base} is the same commit as "commit", so nothing changed between them`;
  const isAncestor = (a, b) => {
    const r = git(repo, ['merge-base', '--is-ancestor', a, b]);
    if (r.status > 1) throw new CliError(`git merge-base failed: ${r.err}`);
    return r.status === 0;
  };
  if (isAncestor(base, commit)) return null;
  if (isAncestor(commit, base)) return `base: ${report.base} comes after commit ${report.commit}: the two are swapped`;
  if (git(repo, ['rev-parse', '--is-shallow-repository']).out?.toString('utf8').trim() === 'true') {
    return `base: ${report.base} cannot be placed before commit ${report.commit}: the history of this clone is cut short; run git fetch --unshallow`;
  }
  return `base: ${report.base} is not an ancestor of commit ${report.commit}; use the commit the change started from (git merge-base)`;
}

// A file at a commit as { blob, lines }, or null when there is no such file there.
function fileAt(repo, commit, file) {
  const tree = git(repo, ['--literal-pathspecs', 'ls-tree', '--full-tree', '-z', commit, '--', file]);
  if (tree.status !== 0) throw new CliError(`git ls-tree failed for ${file}: ${tree.err}`);
  const m = /^\d+ blob ([0-9a-f]+)\t/.exec(tree.out.toString('utf8'));
  if (!m) return null;
  const blob = git(repo, ['cat-file', 'blob', m[1]]);
  if (blob.status !== 0) throw new CliError(`git cat-file failed for ${file}: ${blob.err}`);
  // Lines as git and an editor number them; the text after the last line ending is a line only when there is some.
  const lines = decodeText(blob.out).split('\n');
  if (lines.at(-1) === '') lines.pop();
  return { blob: m[1], lines };
}

// The hunks between two files as fileAt gives them: the lines each one added and deleted, and where. Two blobs are
// compared, not a path in two commits, so no attribute, rename setting or path prefix applies; the options switch off
// the rest of a user's config.
function hunksBetween(repo, old, now) {
  const diff = git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--diff-algorithm=myers', '--text', '-U0', '--inter-hunk-context=0', old.blob, now.blob]);
  if (diff.status !== 0) throw new CliError(`git diff failed: ${diff.err}`);
  // Split at \n only, as git does: a lone CR is part of a line.
  return diff.out.toString('latin1').split('\n').flatMap((line) => {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m) return [];
    const [oldFirst, oldCount, first, count] = [m[1], m[2] ?? 1, m[3], m[4] ?? 1].map(Number);
    return [{
      first,
      // Only deleted: git names the line before the gap, and the one after it touches the change too.
      last: count === 0 ? first + 1 : first + count - 1,
      added: count === 0 ? [] : now.lines.slice(first - 1, first - 1 + count),
      deleted: oldCount === 0 ? [] : old.lines.slice(oldFirst - 1, oldFirst - 1 + oldCount),
    }];
  });
}

// The first line of `code` that does not follow the ones before it in `lines`, or null when all are there in order.
function firstMissing(code, lines) {
  let at = 0;
  for (const want of codeLines(code)) {
    while (at < lines.length && lines[at].trim() !== want) at++;
    if (at === lines.length) return want;
    at++;
  }
  return null;
}

// Whether code to show holds one of the changed lines. A change with only blank lines on this side has none to show.
function showsChange(code, changed, onThisSide = changed) {
  const lines = new Set(changed.map((line) => line.trim()));
  return onThisSide.every((line) => !line.trim()) || codeLines(code).some((line) => lines.has(line));
}

// Every way the report disagrees with the repository. `report` has passed contractProblems.
export function gitProblems(report, repo) {
  const isRepo = git(repo, ['rev-parse', '--git-dir']);
  if (isRepo.status !== 0) throw new CliError(`${repo} is not a git repository (${isRepo.err})`);
  const found = [];
  const commit = resolveCommit(repo, report.commit);
  if (!commit) found.push(`commit: ${report.commit} is not a commit in ${repo}`);
  const base = resolveCommit(repo, report.base);
  if (!base) found.push(`base: ${report.base} is not a commit in ${repo}`);
  if (found.length) return found;
  const ancestry = ancestryProblem(repo, report, base, commit);
  if (ancestry) return [ancestry];

  const between = `between ${report.base} and ${report.commit}`;
  const inFile = (code, lines, at, where) => {
    const line = firstMissing(code, lines);
    if (line !== null) found.push(`${at}: ${JSON.stringify(line)} is not in ${where}, or not in this order`);
    return line === null;
  };
  const checkCode = (code, at) => {
    const range = parseLines(code.lines);
    const span = `${code.lines.includes('-') ? 'lines' : 'line'} ${code.lines} of ${code.file}`;
    const now = fileAt(repo, commit, code.file);
    const old = fileAt(repo, base, code.file);
    if (code.before !== undefined && !old) {
      found.push(`${at}.before: ${code.file} is not a file at base ${report.base}`);
    }
    // A deleted file has only its old code to show, so its line numbers are those at base.
    const deleted = !now && old !== null && code.before !== undefined && code.after === undefined;
    const lines = (deleted ? old : now)?.lines;
    const rev = deleted ? `base ${report.base}` : `commit ${report.commit}`;
    if (!lines) {
      found.push(`${at}.file: ${code.file} is not a file at commit ${report.commit}${old && code.before !== undefined ? ' (for a deleted file give "before" only)' : ''}`);
      return;
    }
    // Anywhere in the file, since a range often starts below the signature; a removed method is only in the old one.
    const withOld = !deleted && old !== null && code.before !== undefined;
    const searched = withOld ? [...lines, ...old.lines] : lines;
    for (const name of code.method === undefined ? [] : methodNames(code.method)) {
      if (!searched.some((line) => identifiers(line).includes(name))) {
        found.push(`${at}.method: ${JSON.stringify(name)} is nowhere in ${code.file} at ${rev}${withOld ? ` or at base ${report.base}` : ''}`);
      }
    }
    if (range.to > lines.length) {
      found.push(`${at}.lines: ${code.lines} is outside ${code.file}, which has ${lines.length} lines at ${rev}`);
      return;
    }
    // A new or deleted file changed throughout, so only a file in both commits has hunks to look at.
    const hunks = now && old ? hunksBetween(repo, old, now) : [];
    const touched = hunks.filter((hunk) => range.from <= hunk.last && range.to >= hunk.first);
    if (now && old && now.blob === old.blob) found.push(`${at}.file: ${code.file} did not change ${between}`);
    else if (now && old && !touched.length) found.push(`${at}.lines: ${span} did not change ${between}`);
    const shown = lines.slice(range.from - 1, range.to);
    const where = `${span} at ${rev}`;
    if (code.after !== undefined && inFile(code.after, shown, `${at}.after`, where) && touched.length) {
      const inRange = touched.flatMap((hunk) => hunk.added.filter((_, k) => hunk.first + k >= range.from && hunk.first + k <= range.to));
      if (!showsChange(code.after, inRange, touched.flatMap((hunk) => hunk.added))) found.push(`${at}.after: shows no line that changed ${between}`);
    }
    if (deleted) inFile(code.before, shown, `${at}.before`, where);
    else if (withOld && inFile(code.before, old.lines, `${at}.before`, `${code.file} at base ${report.base}`) && touched.length) {
      if (!showsChange(code.before, hunks.flatMap((hunk) => hunk.deleted))) found.push(`${at}.before: shows no line that changed ${between}`);
    }
  };

  report.items.forEach((item, i) => {
    item.code.forEach((code, j) => checkCode(code, `items[${i}].code[${j}]`));
    (item.tests ?? []).forEach((name, j) => {
      // ":/" searches the whole tree, also when --repo is a folder inside the repository.
      const r = git(repo, ['grep', '-q', '-F', '-w', '-e', name, commit, '--', ':/']);
      if (r.status === 1) found.push(`items[${i}].tests[${j}]: ${JSON.stringify(name)} is nowhere in commit ${report.commit}`);
      else if (r.status !== 0) throw new CliError(`git grep failed: ${r.err}`);
    });
  });
  return found;
}

// The files that changed since the base and that no code entry names, a renamed one by its new name. `report` has
// passed gitProblems.
export function undescribedFiles(report, repo) {
  const diff = git(repo, ['diff-tree', '-r', '-M', '-z', '--name-only', resolveCommit(repo, report.base), resolveCommit(repo, report.commit)]);
  if (diff.status !== 0) throw new CliError(`git diff-tree failed: ${diff.err}`);
  const named = new Set(report.items.flatMap((item) => item.code.map((code) => code.file)));
  return diff.out.toString('utf8').split('\0').filter((file) => file && !named.has(file));
}

// Control characters and direction overrides can hide or reorder what the reader sees.
const visible = (text) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '?');
const longestRun = (text) => Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));

function codeSpan(text) {
  const shown = visible(text);
  const ticks = '`'.repeat(longestRun(shown) + 1);
  const pad = /^[` ]|[` ]$/.test(shown) ? ' ' : '';
  return `${ticks}${pad}${shown}${pad}${ticks}`;
}

function codeBlock(code) {
  const shown = visible(splitLines(code).join('\n')).replace(/\n+$/, '');
  const ticks = '`'.repeat(Math.max(3, longestRun(shown) + 1));
  return `${ticks}\n${shown}\n${ticks}`;
}

// A word a code host turns into a mention, a link or a closed issue ("fixes #12"). A backslash does not stop that on
// every host, code does; and a zero-width character would break the ASCII rule for pull requests.
const REFERENCE_RE = /@|#\d|:\/\/|www\.|\bGH-\d/i;

// Plain text as one line of markdown that shows exactly that text, also at the start of a line or a list item.
function plain(text) {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').map((word) => {
    if (REFERENCE_RE.test(word)) return codeSpan(word);
    return visible(word).replace(/&(?=#?\w+;)/g, '&amp;').replace(/[\\`*_[\]|~$]/g, '\\$&').replace(/</g, '&lt;');
  });
  return words.join(' ').replace(/^[-+=>#]/, '\\$&').replace(/^(\d+)([.)])(?= |$)/, '$1\\$2');
}

const heading = (item, n) => `${n}. ${plain(item.title)}: ${item.risk.toUpperCase()} RISK${item.ids?.length ? ` (${item.ids.map(plain).join(', ')})` : ''}`;
const place = (code) => `${codeSpan(`${code.file}:${code.lines}`)}${code.method ? ` in ${codeSpan(code.method.replace(/\s+/g, ' ').trim())}` : ''}`;
const listOf = (title, entries) => (entries?.length ? [`### ${title}\n\n${entries.map((e) => `- ${plain(e)}`).join('\n')}`] : []);

// Prints the code in codeKeys; with onlyOne, the old code only where there is no new code, so a removed guard still shows.
function fullItem(item, n, codeKeys, onlyOne = false) {
  const parts = [
    `### ${heading(item, n)}`,
    `**Why this risk:** ${plain(item.why)}`,
    `**What happened:** ${plain(item.happened)}`,
    `**The change:** ${plain(item.change)}`,
  ];
  for (const code of item.code) {
    parts.push(place(code));
    for (const key of codeKeys) {
      if (code[key] !== undefined && !(onlyOne && key === 'before' && code.after !== undefined)) parts.push(`${key === 'before' ? 'Before:' : 'After:'}\n\n${codeBlock(code[key])}`);
    }
  }
  if (item.tests?.length) parts.push(`**Tests:** ${item.tests.map(codeSpan).join(', ')}`);
  if (item.open) parts.push(`**Still open:** ${plain(item.open)}`);
  return parts.join('\n\n');
}

function shortItem(item, n, titleOnly) {
  const change = titleOnly ? '' : ` ${plain(item.change)} ${item.code.map(place).join(', ')}`;
  return `- **${heading(item, n)}**${change}${item.open ? ` **Still open:** ${plain(item.open)}` : ''}`;
}

// The section on changed files no item names, or nothing: a list for the chat, one line for a pull request.
function undescribedSection(files, format) {
  if (!files.length) return [];
  const names = files.slice(0, UNDESCRIBED_SHOWN[format]).map((file) => codeSpan(file.replace(/\s/g, ' ')));
  const more = files.length > names.length ? `and ${files.length - names.length} more` : '';
  const shown = format === 'pr' ? `${names.join(', ')}${more && ` ${more}`}` : [...names, more].filter(Boolean).map((line) => `- ${line}`).join('\n');
  return [`### Changed but not described\n\n${shown}`];
}

// The checked report as markdown, high risk first, with what undescribedFiles found. Throws when a pull request text
// cannot fit PR_LIMIT.
export function renderReport(report, format = 'chat', undescribed = []) {
  const sorted = RISKS.flatMap((risk) => report.items.filter((item) => item.risk === risk)).map((item, i) => ({ item, n: i + 1 }));
  // Named on the page, so that a reader can see when the report is older than the code.
  const commits = `commit ${report.commit.slice(0, 7)} compared with ${report.base.slice(0, 7)}`;
  const page = (items) => [plain(report.summary), commits, ...items, ...listOf('Checked', report.checked), ...listOf('Not run', report.notRun), ...undescribedSection(undescribed, format)].join('\n\n');
  if (format === 'chat') return page(sorted.map(({ item, n }) => fullItem(item, n, ['before', 'after'])));

  const compact = ({ withCode, lowTitlesOnly }) => {
    const items = sorted.filter(({ item }) => item.risk !== 'low').map(({ item, n }) => fullItem(item, n, withCode && item.risk === 'high' ? ['before', 'after'] : [], true));
    const low = sorted.filter(({ item }) => item.risk === 'low').map(({ item, n }) => shortItem(item, n, lowTitlesOnly));
    return page(low.length ? [...items, low.join('\n')] : items);
  };
  let text = '';
  for (const cut of [{ withCode: true, lowTitlesOnly: false }, { withCode: false, lowTitlesOnly: false }, { withCode: false, lowTitlesOnly: true }]) {
    text = compact(cut);
    if (text.length < PR_LIMIT) return text; // the newline printed after it counts too
  }
  throw new CliError(`the pr text is ${text.length + 1} characters without any code and with low items cut to their titles; the limit is ${PR_LIMIT}. Shorten the texts in the report`);
}

// The local board in config.json as { url, port, cli }, or { problem } saying why there is none to write to.
function boardTarget(env) {
  let loaded;
  try {
    const roles = fs.readdirSync(path.join(REPO, 'core', 'roles')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3));
    loaded = loadConfig({ tools: knownTools(REPO), roles, env });
  } catch (e) {
    return { problem: e instanceof Error ? e.message : String(e) };
  }
  const board = loaded.config?.board;
  if (!board) return { problem: 'no board is configured' };
  const url = board.url.trim();
  const m = LOCAL_BOARD_RE.exec(url);
  if (!m) return { problem: `${url} is not a local board` };
  if (!board.repo) return { problem: `board.repo is missing in ${loaded.file}` };
  const cli = path.join(board.repo, 'local', 'board.js');
  if (!fs.existsSync(cli)) return { problem: `board CLI not found at ${cli}` };
  return { url: url.replace(/\/$/, ''), port: m[1], cli };
}

// Resolves to null when the board took the report, else to the reason it did not.
function writeToBoard({ cli, port }, session, report, { env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, 'set-field', `sessions/${session}`, 'report', '--stdin'], {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
      env: { ...env, ORC_BOARD_PORT: port },
    });
    let stderr = '';
    const settle = (problem) => {
      clearTimeout(timer);
      child.stdin.destroy();
      child.stderr.destroy();
      child.unref();
      resolve(problem);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      settle(`timed out after ${timeoutMs / 1000}s; look at the session before trying again, since the report may be there`);
    }, timeoutMs);
    const ended = (code, signal) => settle(code === 0 ? null : oneLine(stderr) || `exit ${code ?? signal}`);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (e) => settle(e.message));
    child.on('close', ended);
    // A board server the CLI started can hold the pipe open, and then "close" never comes.
    child.on('exit', (code, signal) => setTimeout(ended, 100, code, signal));
    child.stdin.on('error', () => {}); // a CLI that exits early closes the pipe; its exit code says why
    child.stdin.end(JSON.stringify(report), 'utf8');
  });
}

function parseCommand(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { repo: { type: 'string' }, session: { type: 'string' }, format: { type: 'string', default: 'chat' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch (e) {
    throw new CliError(`${e instanceof Error ? e.message : String(e)} (run with --help for usage)`);
  }
  const { values, positionals } = parsed;
  if (values.help) return values;
  if (positionals.length !== 1) throw new CliError('give exactly one report file (run with --help for usage)');
  if (!FORMATS.includes(values.format)) throw new CliError(`--format must be ${FORMATS.join(' or ')}`);
  if (values.repo === '') throw new CliError('--repo needs a folder');
  if (values.session !== undefined && (!BOARD_ID_RE.test(values.session) || /^\.\.?$/.test(values.session))) {
    throw new CliError(`--session must be a session id on the board, without "sessions/", got ${JSON.stringify(values.session)}`);
  }
  return { ...values, file: positionals[0] };
}

function readReport(file) {
  try {
    return JSON.parse(readText(file));
  } catch (e) {
    throw new CliError(`cannot read ${file}: ${e instanceof Error ? oneLine(e.message) : String(e)}`);
  }
}

export async function run(argv, {
  env = process.env,
  cwd = process.cwd(),
  out = (s) => process.stdout.write(`${s}\n`),
  err = (s) => process.stderr.write(`${s}\n`),
  timeoutMs = BOARD_TIMEOUT_MS,
} = {}) {
  try {
    const opts = parseCommand(argv);
    if (opts.help) {
      out(HELP.trimEnd());
      return 0;
    }
    const report = readReport(path.resolve(cwd, opts.file));
    let problems = contractProblems(report);
    const repo = path.resolve(cwd, opts.repo ?? '.');
    if (!problems.length) problems = gitProblems(report, repo);
    if (problems.length) {
      problems.forEach((p) => err(p));
      return 1;
    }
    const undescribed = undescribedFiles(report, repo);
    out(renderReport(report, opts.format, undescribed));
    if (opts.session === undefined) return 0;

    const sent = undescribed.length ? { ...report, undescribed: undescribed.slice(0, UNDESCRIBED_SENT) } : report;
    const target = boardTarget(env);
    const problem = target.problem
      ?? await writeToBoard(target, opts.session, sent, { env, timeoutMs }).catch((e) => (e instanceof Error ? e.message : String(e)));
    if (problem) err(`change-report: not written to the board (${oneLine(problem)})`);
    else err(`${target.url}/#report=${encodeURIComponent(opts.session)}`);
    return 0;
  } catch (e) {
    err(`change-report: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

// exitCode, not exit(): a long report piped to a file or another program is still being written.
if (isMain()) process.exitCode = await run(process.argv.slice(2));
