// Antigravity CLI (agy). Syntax source: antigravity.google/docs/subagents, /rules, /hooks, /cli/headless.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { serialize, generatedMarker } from '../tools/lib/frontmatter.mjs';
import { ALL_CAPABILITIES } from '../tools/lib/roles.mjs';
import { checkoutLookup, readStep } from '../core/procedures.mjs';
import { firstLine } from '../tools/lib/dispatch.mjs';
import { gitTop, inside, nativePath, realish } from '../tools/lib/gate.mjs';
import { jsonProblem } from '../tools/lib/config.mjs';
import { readText } from '../tools/lib/text.mjs';
import claudeCode from './claude-code.mjs';
import codex from './codex.mjs';
import copilot from './copilot.mjs';
import cursor from './cursor.mjs';
import geminiCli from './gemini-cli.mjs';
import opencode from './opencode.mjs';

const HOME = { root: '.gemini', rulebook: '.gemini/AGENTS.md', agentsDir: '.gemini/config/agents' };

// Tool names come from agy 1.5.16 itself (its deprecation log and the roles' own tool report), not from the docs
// pages above. list, search and web-fetch have no tool.
const capabilityTools = {
  list: [],
  search: [],
  read: ['read_file'],
  shell: ['run_command'],
  edit: ['write_file', 'edit_file'],
  'web-fetch': [],
  'web-search': ['search_web'],
};

// What differs on Antigravity for each procedure (core/procedures.mjs): every one is a skill and also the slash command
// /<name>; roster agents are dispatched with invoke_subagent; metrics capture reads Claude Code transcripts only; there
// is no subagent-stop hook; the artifact board is Claude Code only.
const DISPATCH = "Dispatch each roster agent with `invoke_subagent` and its roster name, as the tool notes' Dispatch line says, unless the brief lint's `next:` line (run with `--from antigravity`) names `orc dispatch`: then run that command (\"Routed dispatch\" in `orchestration/brief.md`).";
const ROUTED_PANEL = 'A role that `review/PROCEDURE.md` "Routed agents" sends to another tool is the exception: run it with `orc dispatch` in the shell as that section says.';
const ROUTED_START = 'A role that `review/PROCEDURE.md` "Routed agents" sends to another tool, or the refuter that `orchestration/wrap-up.md` "Second reviewer (Full)" sends to another tool, is the exception: run it with `orc dispatch` in the shell as that section says.';
const NO_METRICS = 'Skip every metrics capture step: `metrics capture` reads Claude Code transcripts only, so it is unsupported here.';
const NO_STOP_HOOK = 'There is no subagent-stop hook here, so update the board session yourself after every agent report.';
const procedureNotes = {
  board: [NO_STOP_HOOK, 'The artifact backend can be written only from Claude Code; use a local board here.'],
  brief: [DISPATCH],
  'wrap-up': [NO_STOP_HOOK],
  sprint: [DISPATCH],
  'repo-standards': [DISPATCH],
  start: [DISPATCH, ROUTED_START, NO_METRICS],
  grill: [DISPATCH],
  'draft-pr': [],
  'peer-review': [DISPATCH, ROUTED_PANEL, NO_METRICS],
  create: [],
  'fix-ci': [DISPATCH],
  'pre-pr-review': [DISPATCH, ROUTED_PANEL, NO_METRICS],
  'review-verdict': [],
  'calibration-report': [],
};

// The index of the brace that closes the JSON object opening at `start`, skipping strings; -1 when it never closes.
function objectEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let j = start; j < text.length; j++) {
    const ch = text[j];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

// Put after the brief: what an agent must know about a run nobody can answer (agy ends it at the first denial).
export const HEADLESS_NOTE = `

---

This run is headless: nobody can answer a permission prompt, and one denied action ends the run. Never ask to run a command outside the sandbox. Skip every board write, and say so in your report.
`;

const RULE_LISTS = ['allow', 'ask', 'deny'];

// The user's own settings and the permission rules in them, {settings, rules: {allow, ask, deny}}, or {error}. `agy --help`
// does not say whether --settings adds to settings.json or replaces it, so every per-run file carries all of them;
// settings that cannot be read stop the run, because a deny rule would be lost.
function userSettings(home) {
  const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const none = { allow: [], ask: [], deny: [] };
  let text;
  try {
    text = readText(file);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { settings: {}, rules: none, missing: file };
    return { error: `${file} cannot be read (${e.code ?? 'error'}), so its permission rules would be lost` };
  }
  const bad = (why) => ({ error: `${file} ${why}, so its permission rules would be lost` });
  let settings;
  try {
    settings = JSON.parse(text);
  } catch (e) {
    return bad(`is ${jsonProblem(e)}`);
  }
  const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(settings)) return bad('is not a JSON object');
  if (settings.permissions === undefined) return { settings, rules: none };
  if (!isObject(settings.permissions)) return bad('has a permissions entry that is not an object');
  const rules = {};
  for (const k of RULE_LISTS) {
    const list = settings.permissions[k] ?? [];
    if (!Array.isArray(list) || list.some((r) => typeof r !== 'string')) return bad(`has a permissions.${k} that is not a list of rules`);
    rules[k] = list;
  }
  return { settings, rules };
}

const absolutePath = process.platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|~[\\/]|\\\\)/ : /^~?\//;
// What a sentence puts after a path written without quotes.
const trimEnd = (p) => p.replace(/[.,;:)]+$/, '');
const noLine = (p) => p.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:[-:]\d+)*)$/, '');

// The brief's own numbered items, {n, text}. Lines quoted with `>` or inside a code fence belong to a carried report.
function briefItems(briefText) {
  const items = [];
  let fenced = false;
  for (const l of briefText.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*```/.test(l)) fenced = !fenced;
    else if (!fenced && !/^\s*>/.test(l)) {
      const item = /^(\d+)\.\s+(.*)$/.exec(l);
      if (item) items.push({ n: Number(item[1]), text: item[2] });
      else if (items.length) items.at(-1).text += `\n${l}`;
    }
  }
  return items;
}

// Every absolute (or `~/`) path in `text`, {path, isNew}: as written, without a `:25` or `#L25` line number, a Git Bash path
// as its Windows one. `isNew` says that the word `new` stands before it. A code span or a double-quoted text that is a path
// is taken whole, spaces included, when `exists` says so; any other is searched like the rest. A path that runs into a
// `<placeholder>` is not one.
function pathsIn(text, exists = () => true) {
  const found = [];
  const afterNew = (t, end) => /\bnew\s+[`"'(*]*$/i.test(t.slice(0, end));
  const search = (t, isNew) => {
    for (const m of t.matchAll(/(?<![\w:.~/\\>-])(?:[A-Za-z]:|~)?[\\/][^\s`"'<>|]*/g)) {
      const p = nativePath(noLine(trimEnd(m[0]).replace(/\*\*$/, '')));
      // A slash alone is punctuation between two words.
      if (t[m.index + m[0].length] !== '<' && p !== '/' && absolutePath.test(p)) found.push({ path: p, isNew: afterNew(t, m.index) || (isNew && m.index === 0) });
    }
  };
  search(text.replace(/`([^`\n]+)`|"([^"\n]+)"/g, (_, code, quoted, at) => {
    const span = nativePath(noLine((code ?? quoted).trim()));
    const isNew = afterNew(text, at);
    if (absolutePath.test(span) && !span.includes('<') && exists(span)) found.push({ path: span, isNew });
    else search(span, isNew);
    return ' | ';
  }), false);
  return found;
}

// The absolute path that `value` starts with, in a code span or quotes or bare: {path}, or {spaced} for an unquoted one that
// seems to go on after a space, else {}.
function leadingPath(value) {
  const m = /^(?:`([^`\n]+)`|"([^"\n]+)"|'([^'\n]+)'|([^\s`"'<>|]+))/.exec(value);
  if (!m) return {};
  const named = nativePath((m[1] ?? m[2] ?? m[3] ?? trimEnd(m[4])).trim());
  if (!absolutePath.test(named) || /[<>]/.test(named)) return {};
  const rest = value.slice(m[0].length);
  // An unquoted name with a space in it ends too early: what follows still holds a slash. Half a name is not the path.
  if (m[4] && /^ [^\s`"']*[\\/]/.test(rest)) return { spaced: named };
  // Text that goes straight on after the match means only a part of the name was read.
  return /^[^\s.,;:)]/.test(rest) ? {} : { path: named };
}

// The path the brief's Scratch path item gives, {path, warning}: the first thing in the item after its label, in a code
// span or quotes or bare. A line that starts with a `<placeholder>` is the template's own. An item that names something
// else first gives no path and a warning, so a path it only mentions ("never write to ...") is never taken; `none` and
// `n/a` give neither. Two such items name no one path.
export function scratchPath(briefText) {
  const label = /^\**scratch path\b(?:\s*\([^)\n]*\))?[\s:*]*/i;
  const items = briefItems(briefText).filter((i) => label.test(i.text));
  if (items.length > 1) return { path: null, warning: 'no write_file grant: the brief has two Scratch path items' };
  const text = (items[0]?.text ?? '').replace(label, '');
  const value = text.replace(/^(?:\s*`?<[^\n]*(?:\n|$))+/, '').trim();
  const first = leadingPath(value);
  if (first.spaced) return { path: null, warning: 'no write_file grant: the Scratch path has a space in it; put it in backticks' };
  if (first.path) return { path: first.path, warning: null };
  if ((!value || /^(?:none|n\/a)\b/i.test(value)) && !pathsIn(text).length) return { path: null, warning: null };
  return { path: null, warning: 'no write_file grant: the Scratch path item does not start with an absolute path' };
}

// The items whose outside paths a run may read. A path in any other item (May change / must not change, Do not) can be one
// the agent is told to leave alone.
const READ_ITEMS = [[2, /^\**scope\b/i], [7, /^\**known\b/i]];
// Intent can carry a ticket's text word for word, so only a path that is the first thing in it is the brief's own. Before
// that may stand the label, with its note, and the template's own sentence.
const INTENT = /^\**intent\b\**(?:\s*\([^)\n]*\))?[\s:*]*(?:the ticket brief path or the acceptance criteria verbatim, or `none: <why>`\.?)?\s*/i;

// What those items name, as written: {paths, missing, mentioned, warnings}. `paths` exist (`exists` says so) and may be
// granted; `missing` do not, {path, n}, without those the brief calls new; `mentioned` exist but only item 4 (Must verify)
// or the text of item 9 names them, which gives no grant: the caller warns about the ones no grant covers.
function namedReads(briefText, exists) {
  const items = briefItems(briefText);
  const paths = [];
  const missing = [];
  const mentioned = [];
  const warnings = [];
  const only = (n, label) => {
    const found = items.filter((i) => i.n === n && label.test(i.text));
    if (found.length > 1) warnings.push(`no read_file grant for the paths in item ${n}: the brief has two such items`);
    return found.length === 1 ? found[0].text : '';
  };
  for (const [n, label] of READ_ITEMS) {
    for (const f of pathsIn(only(n, label), exists)) {
      if (exists(f.path)) paths.push(f.path);
      else if (!f.isNew) missing.push({ path: f.path, n });
    }
  }
  const intent = only(9, INTENT).replace(INTENT, '');
  const first = leadingPath(intent);
  const own = noLine(first.path ?? first.spaced ?? '');
  if (own && exists(own)) paths.push(own);
  else if (first.spaced) warnings.push('no read_file grant: the Intent path has a space in it; put it in backticks');
  mentioned.push(...pathsIn(intent, exists).map((f) => ({ path: f.path, n: 9 })));
  for (const i of items) if (i.n === 4 && /^\**must verify\b/i.test(i.text)) mentioned.push(...pathsIn(i.text, exists).map((f) => ({ path: f.path, n: 4 })));
  return { paths, missing, mentioned: mentioned.filter((m) => exists(m.path)), warnings };
}

// A git command's output, {out}, or {out: null, problem} with the first thing git said.
const gitRead = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return r.error || r.status !== 0 ? { out: null, problem: firstLine(r.error?.message ?? r.stderr) ?? `exit ${r.status}` } : { out: r.stdout };
};

// True when `dir` or a folder above it holds a `.git`.
function belowDotGit(dir) {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) return true;
    if (path.dirname(at) === at) return false;
  }
}

// Every config file git opens for a command in `top`. `git config --list` names the ones that hold a setting it applied.
// Git also opens each `includeIf "hasconfig:remote.*.url:..."` target, matched or not, to look for remotes in it, and dies
// when it may not read one, and it opens a matched `gitdir:` or `onbranch:` target even when that holds no setting. So every
// target is followed, with whatever git includes from it, and so are the ignore and attributes files the settings name.
// `read` runs git and warns when it fails.
function configFiles(top, home, read) {
  // With -z each setting is two fields: its origin, then the key and value on two lines.
  const settings = (args) => {
    const fields = (read(['config', ...args, '--list', '--show-origin', '-z']) ?? '').split('\0');
    return fields.flatMap((f, i) => (i % 2 === 0 && f.startsWith('file:') ? [{ file: path.resolve(top, f.slice(5)), setting: fields[i + 1] ?? '' }] : []));
  };
  const files = new Set();
  const add = (found) => {
    found.forEach((s) => files.add(s.file));
    for (const { file, setting } of found) {
      // A plain include is listed only when its file holds a setting, but git opens it either way.
      const named = /^include(?:if\.[^\n]*)?\.path\n(.+)$/.exec(setting)?.[1];
      const list = /^core\.(?:excludesfile|attributesfile)\n(.+)$/.exec(setting)?.[1];
      const listFile = list && path.resolve(top, list.replace(/^~(?=[\\/])/, () => home));
      if (listFile && fs.existsSync(listFile)) files.add(listFile);
      const target = named && path.resolve(path.dirname(file), named.replace(/^~(?=[\\/])/, () => home));
      if (!target || files.has(target) || !fs.existsSync(target)) continue;
      files.add(target);
      add(settings(['--file', target, '--includes']));
    }
  };
  add(settings([]));
  return [...files];
}

// The git files a command in `top` reads outside the files being worked on: the tree's own .git, the common dir a linked
// worktree points at, and every config file git opens. One path never covers another twice. `warn` hears of a git read that
// fails, because the run then ends at a file nobody granted. `isConfig` marks a file that a git setting chose, which can be
// any file at all.
function gitPaths(top, home, warn) {
  const read = (args) => {
    const { out, problem } = gitRead(top, args);
    if (out === null) warn(`git ${args[0]} failed (${problem}), so a git file the run needs may have no grant`);
    return out;
  };
  const dotGit = path.join(top, '.git');
  const common = read(['rev-parse', '--git-common-dir'])?.replace(/\r?\n$/, '');
  const dirs = [dotGit, ...(common ? [path.resolve(top, common)] : [])];
  const kept = [];
  const keep = (p, isConfig) => {
    // A folder that a setting names by mistake is refused, so it must not stand for a file in it that git needs.
    if (!kept.some((k) => inside(k.path, p) && (!k.isConfig || inside(p, k.path)))) kept.push({ path: p, isConfig });
  };
  for (const p of dirs) keep(p, false);
  for (const p of configFiles(top, home, read)) keep(p, true);
  return kept;
}

// A path as the patterns below take it.
const plain = (p) => p.replace(/\\/g, '/').toLowerCase();
// Folders that hold sign-ins, whatever the files in them are called, and single files with an ordinary name.
const SIGN_IN_PLACE = /\/(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|gcloud|github-copilot|\.config\/gh|appdata\/roaming\/github cli|\.env[^/]*)(?:\/|$)|\/(?:\.codex\/auth[^/]*|\.copilot\/config\.json[^/]*|\.claude\.json[^/]*|\.docker\/config\.json)$/;
// Elsewhere a sign-in file is known by its own name: by how it starts or its key extension, or by the word token or secret in
// a data file (a backup of one, `x.json.bak`, included). Source code and docs with such a word stay readable.
const SIGN_IN_FILE = /^(?:\.?credential|\.git-credentials|auth\.json|oauth|hosts\.yml|application_default_credentials|[._]netrc|\.npmrc|\.pypirc|\.vault-token|id_)|\.(?:pem|key|pfx|p12|ppk)$/;
const DATA_FILE = /^\.?[^.]*$|\.(?:json|ya?ml|toml|ini|txt|db|env)(?:$|[^a-z0-9])|\.(?:token|secret)s?$/;
// A folder with one of these as its whole name makes the data files in it sign-ins: `tokens/a.json`, but not
// `token-weight/package.json` or `tokens/index.mjs`.
const SIGN_IN_FOLDER = /\/[._]?(?:tokens?|secrets?|credentials?|oauth)\//;
// Tools that keep their sign-ins among their other files, under a name or in a folder that says so.
const AMONG_SETTINGS = /\/(?:\.gemini|\.copilot|\.cursor|\.local\/share\/opencode)\/.*(?:auth|cred|token|account|secret)/;
const SOURCE_OR_DOC = /\.(?:mdc?|[cm]?[jt]s)$/;
// `at` is a path as `plain` gives it.
function isSignIn(at, isFolder) {
  if (SIGN_IN_PLACE.test(at)) return true;
  if (isFolder) return false;
  const name = at.slice(at.lastIndexOf('/') + 1);
  const isData = DATA_FILE.test(name);
  return SIGN_IN_FILE.test(name) || (isData && (/token|secret/.test(name) || SIGN_IN_FOLDER.test(at))) || (AMONG_SETTINGS.test(at) && !SOURCE_OR_DOC.test(name));
}
const SHELL_STARTUP = /\/(?:\.(?:bash(?:rc|_profile|_login|_logout|_aliases)|profile|z(?:shrc|shenv|profile|login|logout)|(?:k|c|tc)shrc|login|logout|inputrc)|(?:[^/]*_)?profile\.ps1)$|\/(?:\.config\/(?:fish|powershell)|documents\/(?:windows)?powershell)(?:\/|$)/;
const PRIVATE = {
  read: isSignIn,
  write: (at) => SIGN_IN_PLACE.test(at) || SHELL_STARTUP.test(at) || /\/\.git$/.test(at),
};
// Places under home that no run may write to, whether or not they exist yet: each tool's own settings and agents, orc's
// (its config names the programs that dispatch starts), and what PowerShell loads.
const ORC_FILES = ['config.json', 'models.json'];
const SETTINGS_PLACES = [...[claudeCode, codex, copilot, cursor, geminiCli, opencode].map((a) => a.home.root), HOME.root, '.claude.json', ...ORC_FILES.map((f) => `.orc/${f}`), 'Documents/PowerShell', 'Documents/WindowsPowerShell'];
// The variables that move one of these folders somewhere else, with the folder under home that each one stands for.
const MOVED_BY = { CODEX_HOME: codex.home.root, CLAUDE_CONFIG_DIR: claudeCode.home.root, GH_CONFIG_DIR: '.config/gh', ORC_DATA_DIR: '.orc' };

// The places of one user: `isPrivate(kind, p, isFolder)` judges a path by its name, in a moved folder by the name it would
// have under home, and `settings` lists the folders and files of SETTINGS_PLACES, moved ones too.
function placesOf(home, env) {
  const moved = Object.entries(MOVED_BY).flatMap(([name, folder]) => (env[name]?.trim() ? [{ at: path.resolve(env[name].trim()), folder }] : []));
  const names = moved.flatMap(({ at, folder }) => [...new Set([plain(at), plain(realish(at))])].map((from) => [from, plain(path.join(home, folder))]));
  const isPrivate = (kind, p, isFolder = false) => {
    const at = plain(p);
    return [at, ...names.flatMap(([from, to]) => (at === from || at.startsWith(`${from}/`) ? [to + at.slice(from.length)] : []))].some((x) => PRIVATE[kind](x, isFolder));
  };
  const settings = [...SETTINGS_PLACES.map((f) => path.join(home, f)), ...moved.flatMap(({ at, folder }) => (folder === '.orc' ? ORC_FILES.map((f) => path.join(at, f)) : SETTINGS_PLACES.includes(folder) ? [at] : []))];
  return { isPrivate, settings };
}
const isFolder = (p) => Boolean(fs.statSync(p, { throwIfNoEntry: false })?.isDirectory());

// A network name can lead back to this machine under many names, and `\\?\` is another way to write a local path.
const isUnc = (p) => /^[\\/]{2}/.test(p);
const MAX_CHECKED = 50000;

// True when the part of `p` that exists ends in a link that leads nowhere, so where the rest would land is unknown.
function deadLink(p) {
  for (let at = p; ; at = path.dirname(at)) {
    if (fs.lstatSync(at, { throwIfNoEntry: false })) {
      try {
        fs.realpathSync.native(at);
        return false;
      } catch {
        return true;
      }
    }
    if (path.dirname(at) === at) return true;
  }
}

// Why a grant for folder `p`, which covers all that is in it, would reach a private place, or null. Links are followed, and
// names are judged by their real path, because some private files are known by their folder's name. `isPrivate(p, isFolder)`
// judges a name, `isWide` where a link leads.
function reaches(p, isPrivate, isWide, maxChecked) {
  const queue = [fs.realpathSync.native(p)];
  const seen = new Set();
  let checked = 0;
  while (queue.length) {
    const dir = queue.pop();
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (++checked > maxChecked) return `it holds more than ${maxChecked} files, too many to check`;
      const full = path.join(dir, e.name);
      const target = e.isSymbolicLink() ? realish(full) : full;
      const folder = e.isDirectory() || (e.isSymbolicLink() && isFolder(full));
      if (isPrivate(full, folder) || isPrivate(target, folder) || (e.isSymbolicLink() && isWide(target))) return `it holds ${full}`;
      if (folder) queue.push(target);
    }
  }
  return null;
}

// Why a path the brief names must not be granted, or null, on top of what no grant may cover (refusal).
function briefRefusal(p, { home, places, write, asFolder, maxChecked }) {
  if (deadLink(p)) return 'it cannot be resolved to a real path';
  const real = realish(p);
  if (isUnc(real)) return 'it leads to a network path';
  const isPrivate = (at, folder) => places.isPrivate(write ? 'write' : 'read', at, folder);
  const folder = isFolder(p);
  const why = write ? 'it is a place for sign-ins or shell startup files' : 'it is a place for credentials';
  const inSettings = (at) => write && places.settings.some((f) => inside(f, at) || inside(at, f));
  if (inSettings(p)) return "it reaches the settings of a tool, orc or PowerShell";
  if (isPrivate(p, folder) || isPrivate(real, folder)) return why;
  if (!folder) return null;
  // A rule for a folder covers what is in it, so a write takes one only when the brief writes it as a folder.
  return write && !asFolder ? 'it is a folder; end it with / in the brief to grant it' : reaches(p, isPrivate, (at) => inside(at, home) || inSettings(at), maxChecked);
}

// Why a path must not be granted, or null. `git` holds the git paths that a write may neither reach nor contain; `named`
// says that the brief names the path, not git; `isConfig` that a git setting does; `asFolder` that the brief names it as a
// folder. `places` is placesOf the user.
function refusal(p, { top, home, places, maxChecked, write = false, git = [], named = true, isConfig = false, asFolder = false }) {
  // Before anything else touches the path: looking up a network name can send this user's sign-in to it.
  if (named && isUnc(p)) return 'it is a network or device path';
  // A rule is matched as a pattern in parentheses, so such a path would not be an exact one. Windows can read a name with
  // a stream, or one that ends in a dot or a space, as another name.
  if (/[*?()\r\n]/.test(p) || (process.platform === 'win32' && /^..[^:]*:|[. ](?:\\|$)/.test(p))) return 'its name holds a character a permission rule cannot take literally';
  if (path.dirname(p) === p) return 'it is a drive root';
  if (inside(p, home)) return 'it is the home folder or holds it';
  if (inside(p, top)) return 'it is the work folder or holds it';
  if (write) {
    const inGit = realish(p).split(/[\\/]/).some((s) => /^\.git[. ]*$/i.test(s));
    if (inGit || fs.existsSync(path.join(p, '.git')) || git.some((g) => inside(p, g) || inside(g, p))) return 'it reaches a .git folder or a git config file';
  }
  // Git reads what these settings name as files, so a folder is a mistake, and a grant would cover all that is in it.
  if (isConfig && isFolder(p)) return 'a git setting names it as a file, but it is a folder, so the run may end at its first git command';
  if (isConfig && [p, realish(p)].some((at) => places.isPrivate('read', at))) return 'a git setting names it, but it is a place for credentials, so the run may end at its first git command';
  return named ? briefRefusal(p, { home, places, write, asFolder, maxChecked }) : null;
}

function renderProcedure(p) {
  const own = procedureNotes[p.name];
  if (!own) throw new Error(`antigravity: no notes for procedure ${p.name} in adapters/antigravity.mjs`);
  const slash = `On Antigravity this skill is also the slash command \`/${p.name}\`${p.argumentHint ? ", and the user's request after the command name gives its arguments" : ''}.`;
  const args = p.argumentHint ? `with the arguments the user gave (\`${p.argumentHint}\`)` : '';
  const body = `${generatedMarker('antigravity')}\n\n# ${p.title}\n\n1. ${checkoutLookup(`CHECKOUT/${p.source.file}`)}\n2. ${readStep(p, args)}\n3. ${[slash, ...own].join(' ')}\n`;
  return { path: `.gemini/config/skills/${p.name}/SKILL.md`, content: serialize({ name: p.name, description: p.description }, body) };
}

export default {
  id: 'antigravity',
  title: 'Antigravity CLI',
  orcaAgent: 'antigravity',
  home: HOME,
  capabilityTools,
  // Script wired by `orc hooks --tool antigravity`; install copies it to <root>/tools/guard.mjs.
  hookScripts: ['tools/guard.mjs'],
  // nonEmptyTools: how agy reads `tools: []` is not established, so the build refuses one.
  // skillBytes: `agy plugin validate` warns when a skill body is over 24 KB.
  limits: { ruleBytes: 24000, nonEmptyTools: true, skillBytes: 24000 },
  conflicts: [
    {
      path: '.gemini/GEMINI.md',
      tool: 'Gemini CLI',
      warning: 'Antigravity could load two copies of the rulebook',
      handWrittenWarning: 'Antigravity may load both this file and AGENTS.md',
    },
  ],
  gaps: [
    'Per-agent model is only inherit, flash or pro: Mid and Low both map to flash, and what flash and pro resolve to is not documented.',
    'No per-agent effort key; effort exists only on a headless run (--effort).',
    'Low and Mid are the same per-agent model (flash) in the shipped `models.json`, so a per-dispatch tier override between them changes nothing outside a headless run.',
    'No subagent-stop hook: the board update after an agent report is a build-loop step.',
    'Read-only is enforced only by the tools allowlist; run_command can still change files, so the role body forbids edits.',
    'PreToolUse hook payloads carry no agent identity, so the git guard\'s read-only-role rule (blocking git writes for scout, researcher, refuter and review roles) is Claude Code only; the other git guard rules are available through `orc hooks --tool antigravity`, and an allow prints nothing.',
    'Listing, searching and URL fetching have no dedicated tool on Antigravity and go through run_command (or search_web); whether run_command can reach the network under the `sandbox` policy is not established, so only search_web is known to reach the web.',
  ],
  renderAgent(role, tierModel) {
    const caps = ALL_CAPABILITIES.filter(
      (c) => role.capabilities.includes(c) && !(role.access === 'read-only' && c === 'edit'),
    );
    const fm = {
      name: role.name,
      description: role.description,
      tools: [...new Set(caps.flatMap((c) => capabilityTools[c]))],
      subagent: true,
      // `agy --agent <name>` (the headless recipe below) selects only main agents; with `false`, agy 1.5.16
      // answers `unknown agent "<name>" (no custom agents are available)`.
      mainAgent: true,
      model: tierModel.model,
    };
    // commandExecutionPolicy: `sandbox` is the documented default; the research does not document what
    // off/auto/eager do, so every role keeps the default and states it explicitly.
    if (caps.includes('shell')) fm.commandExecutionPolicy = 'sandbox';
    return { path: `.gemini/config/agents/${role.name}.md`, content: serialize(fm, role.body) };
  },
  // Headless run (agy --help, v1.5.16): stdin is read only with --input-format stream-json, so the brief is the
  // -p argument, with the headless note after it. --disable-slash-commands prevents print mode from expanding slash
  // commands or skills. --effort only when the tier names one; --settings (agy 1.6.3) only when the caller will write
  // the per-run file.
  headless(role, tierModel, briefText, { settingsFile = null } = {}) {
    const args = ['-p', `${briefText}${HEADLESS_NOTE}`, '--agent', role.name, '--model', tierModel.model, '--output-format', 'json', '--disable-slash-commands'];
    if (tierModel.effort) args.push('--effort', tierModel.effort);
    if (settingsFile) args.push('--settings', settingsFile);
    return { command: 'agy', args, stdin: null };
  },
  // The per-run settings of a headless run: {error} when the user's own settings cannot be read, else {forRun}, which
  // builds the file's content for the folder the run starts in: {settings, grants, warnings, kept}. It reads the user's
  // settings again as its last step, so a rule added since is kept, and gives {error} when it cannot. Grants are exact
  // paths outside the work folder that a run needs: reading what git reads, what the brief's Scope and Known name and the
  // path its Intent starts with, and writing the brief's scratch path. `env` holds the variables that move a tool's folder.
  headlessSettings(briefText, home = os.homedir(), { env = process.env, maxChecked = MAX_CHECKED } = {}) {
    const first = userSettings(home);
    if (first.error) return first;
    return {
      forRun(cwd) {
        const top = gitTop(cwd);
        const work = top ?? path.resolve(cwd);
        const grants = new Set();
        const warnings = [];
        const warn = (w) => warnings.push(`antigravity: ${w}`);
        const places = placesOf(home, env);
        const grant = (kind, p, opts) => {
          let why;
          try {
            why = refusal(p, { top: work, home, places, maxChecked, ...opts });
          } catch (e) {
            why = `it could not be checked (${e.code ?? e.message})`;
          }
          if (why) warn(`no ${kind} grant for ${p}: ${why}`);
          else grants.add(`${kind}(${p.replace(/\\/g, '/')})`);
        };
        const resolved = (named) => path.resolve(named.replace(/^~(?=[\\/])/, () => home));
        const git = top ? gitPaths(top, home, warn) : [];
        if (!top && belowDotGit(cwd)) warn(`there is a .git at or above ${work}, but git finds no work tree (${gitRead(cwd, ['rev-parse', '--show-toplevel']).problem}), so no git file has a grant`);
        for (const g of git) grant('read_file', g.path, { named: false, isConfig: g.isConfig });
        // A network path is refused, not looked up.
        const exists = (named) => isUnc(resolved(named)) || fs.existsSync(resolved(named));
        const reads = namedReads(briefText, exists);
        const outside = (p) => (isUnc(p) && !isUnc(work)) || !inside(work, p);
        const asked = new Set(reads.paths.map(resolved));
        for (const p of asked) if (outside(p)) grant('read_file', p);
        // Elsewhere than on Windows a slash command or a web route looks like a path; its first folder does not exist.
        const isPath = (p) => process.platform === 'win32' || fs.existsSync(`/${p.split('/')[1]}`);
        for (const [p, n] of new Map(reads.missing.map((m) => [resolved(m.path), m.n]))) if (outside(p) && isPath(p)) warn(`no read_file grant for ${p}: item ${n} names it, but it does not exist (put \`new\` before a path the run creates)`);
        const covered = [...grants].map((g) => /^read_file\((.*)\)$/.exec(g)?.[1]).filter(Boolean);
        for (const [p, n] of new Map(reads.mentioned.map((m) => [resolved(m.path), m.n]))) if (!asked.has(p) && !isUnc(p) && !inside(work, p) && !covered.some((g) => inside(g, p))) warn(`no read_file grant for ${p}: only ${n === 4 ? 'item 4' : 'the text of item 9'} names it; if the run must read it, name it under Known too`);
        const scratch = scratchPath(briefText);
        if (scratch.path) grant('write_file', resolved(scratch.path), { write: true, git: git.map((g) => g.path), asFolder: /[\\/]$/.test(scratch.path) });
        for (const w of [...reads.warnings, scratch.warning]) if (w) warn(w);
        const own = userSettings(home);
        if (own.error) return own;
        if (own.missing && !first.missing) return { error: `${own.missing} was there when the run was planned and is gone now, so its permission rules would be lost (put it back: a new run without it would not have them)` };
        const kept = Object.fromEntries(RULE_LISTS.map((k) => [k, own.rules[k].length]));
        const permissions = { ...own.settings.permissions, ...own.rules, allow: [...new Set([...own.rules.allow, ...grants])] };
        return { settings: { ...own.settings, permissions }, grants: [...grants], warnings, kept };
      },
    };
  },
  // `orc dispatch` reads the result object `--output-format json` prints last on stdout
  // ({"status":"SUCCESS"|"ERROR","response":"...","denied_actions":[{"action":"read_file",...}],...}) from the end of
  // the run's stdout. `denied` lists the action names, each once.
  // The last object that starts a line and has a string `status` wins; lines after it are ignored. Null when there is
  // none. A `{` inside a JSON string is never at a line start, since a string holds no raw newline.
  headlessResult(stdoutTail) {
    const text = String(stdoutTail ?? '');
    const starts = text.startsWith('{') ? [0] : [];
    for (let i = text.indexOf('\n{'); i >= 0; i = text.indexOf('\n{', i + 1)) starts.push(i + 1);
    for (const i of starts.reverse()) {
      const end = objectEnd(text, i);
      if (end < 0) continue;
      let obj;
      try {
        obj = JSON.parse(text.slice(i, end + 1));
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj) || typeof obj.status !== 'string') continue;
      const response = typeof obj.response === 'string' ? obj.response : '';
      const actions = Array.isArray(obj.denied_actions) ? obj.denied_actions : [];
      const denied = [...new Set(actions.map((a) => String(a?.action ?? a?.display_name ?? 'an unnamed action')))];
      const error = [obj.error?.message, obj.error].find((e) => typeof e === 'string') ?? '';
      const tokens = Number.isFinite(obj.usage?.total_tokens) ? obj.usage.total_tokens : null;
      return { ok: obj.status === 'SUCCESS', status: obj.status, response, error, denied, tokens };
    }
    return null;
  },
  renderRulebook(agentsMd, notesMd) {
    return [{ path: '.gemini/AGENTS.md', content: `${generatedMarker('antigravity')}\n${agentsMd}\n${notesMd}` }];
  },
  // Every procedure is a global skill (~/.gemini/config/skills/<name>/SKILL.md): a thin wrapper over the checkout.
  renderProcedure,
};
