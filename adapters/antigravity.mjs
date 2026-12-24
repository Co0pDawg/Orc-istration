// Antigravity CLI (agy). Syntax source: antigravity.google/docs/subagents, /rules, /hooks, /cli/headless.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { serialize, generatedMarker } from '../tools/lib/frontmatter.mjs';
import { ALL_CAPABILITIES } from '../tools/lib/roles.mjs';
import { checkoutLookup, readStep } from '../core/procedures.mjs';
import { gitTop, inside, realish } from '../tools/lib/gate.mjs';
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

// The user's own permission rules ({allow, ask, deny}), or {error}. `agy --help` does not say whether --settings adds to
// settings.json or replaces it, so every per-run file carries them; rules that cannot be read stop the run, because a
// deny rule would be lost.
function userRules(home) {
  const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const none = { allow: [], ask: [], deny: [] };
  let text;
  try {
    text = readText(file);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return none;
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
  if (settings.permissions === undefined) return none;
  if (!isObject(settings.permissions)) return bad('has a permissions entry that is not an object');
  const rules = {};
  for (const k of RULE_LISTS) {
    const list = settings.permissions[k] ?? [];
    if (!Array.isArray(list) || list.some((r) => typeof r !== 'string')) return bad(`has a permissions.${k} that is not a list of rules`);
    rules[k] = list;
  }
  return rules;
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

// Every absolute (or `~/`) path in `text`, as written, without a `:25` or `#L25` line number. A code span or a double-quoted text
// that is a path is taken whole, spaces included, when `exists` says so; any other is searched like the rest. A path that
// runs into a `<placeholder>` is not one.
function pathsIn(text, exists = () => true) {
  const found = [];
  const search = (t) => {
    for (const m of t.matchAll(/(?<![\w:.~/\\>-])(?:[A-Za-z]:|~)?[\\/][^\s`"'<>|]*/g)) {
      const p = noLine(trimEnd(m[0]).replace(/\*\*$/, ''));
      // A slash alone is punctuation between two words.
      if (t[m.index + m[0].length] !== '<' && p !== '/' && absolutePath.test(p)) found.push(p);
    }
  };
  search(text.replace(/`([^`\n]+)`|"([^"\n]+)"/g, (_, code, quoted) => {
    const span = noLine((code ?? quoted).trim());
    if (absolutePath.test(span) && !span.includes('<') && exists(span)) found.push(span);
    else search(span);
    return ' ';
  }));
  return found;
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
  const m = /^(?:`([^`\n]+)`|"([^"\n]+)"|'([^'\n]+)'|([^\s`"'<>|]+))/.exec(value);
  const named = (m?.[1] ?? m?.[2] ?? m?.[3] ?? trimEnd(m?.[4] ?? '')).trim();
  // An unquoted name with a space in it ends too early: what follows still holds a slash. Half a name is not the path.
  if (m?.[4] && absolutePath.test(named) && /^ [^\s`"']*[\\/]/.test(value.slice(m[0].length))) return { path: null, warning: 'no write_file grant: the Scratch path has a space in it; put it in backticks' };
  // Text that goes straight on after the match means only a part of the name was read.
  if (absolutePath.test(named) && !/[<>]/.test(named) && !/^[^\s.,;:)]/.test(value.slice(m[0].length))) return { path: named, warning: null };
  if ((!value || /^(?:none|n\/a)\b/i.test(value)) && !pathsIn(text).length) return { path: null, warning: null };
  return { path: null, warning: 'no write_file grant: the Scratch path item does not start with an absolute path' };
}

// The items whose outside paths a run may read. A path in any other item (May change / must not change, Do not) can be one
// the agent is told to leave alone.
const READ_ITEMS = [[2, /^\**scope\b/i], [7, /^\**known\b/i], [9, /^\**intent\b/i]];

// The paths in those items, as written, that `exists` accepts: {paths, warnings, onlyVerify}. `onlyVerify` holds
// those in item 4 (Must verify), which give no grant: the caller warns about the ones no grant covers.
function namedReads(briefText, exists) {
  const items = briefItems(briefText);
  const paths = [];
  const warnings = [];
  for (const [n, label] of READ_ITEMS) {
    const found = items.filter((i) => i.n === n && label.test(i.text));
    if (found.length > 1) warnings.push(`no read_file grant for the paths in item ${n}: the brief has two such items`);
    else if (found.length) paths.push(...pathsIn(found[0].text, exists).filter(exists));
  }
  const verify = items.filter((i) => i.n === 4 && /^\**must verify\b/i.test(i.text));
  return { paths, warnings, onlyVerify: verify.flatMap((i) => pathsIn(i.text, exists).filter(exists)) };
}

const gitOut = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return r.error || r.status !== 0 ? null : r.stdout;
};

// Every config file git opens for a command in `top`. `git config --list` names the ones that hold a setting it applied.
// Git also opens each `includeIf "hasconfig:remote.*.url:..."` target, matched or not, to look for remotes in it, and dies
// when it may not read one, and it opens a matched `gitdir:` or `onbranch:` target even when that holds no setting. So every
// target is followed, with whatever git includes from it, and so are the ignore and attributes files the settings name.
function configFiles(top, home) {
  // With -z each setting is two fields: its origin, then the key and value on two lines.
  const settings = (args) => {
    const fields = (gitOut(top, ['config', ...args, '--list', '--show-origin', '-z']) ?? '').split('\0');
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
// worktree points at, and every config file git opens. One path never covers another twice.
function gitPaths(top, home) {
  const dotGit = path.join(top, '.git');
  const common = gitOut(top, ['rev-parse', '--git-common-dir'])?.replace(/\r?\n$/, '');
  const dirs = [dotGit, ...(common ? [path.resolve(top, common)] : [])];
  const kept = [];
  for (const p of [...dirs, ...configFiles(top, home)]) if (!kept.some((k) => inside(k, p))) kept.push(p);
  return kept;
}

// A path as the patterns below take it.
const plain = (p) => p.replace(/\\/g, '/').toLowerCase();
const LOGIN_FOLDER = /\/\.(?:ssh|gnupg|aws|azure)(?:\/|$)/;
const CREDENTIAL = /\/(?:\.config\/gh|appdata\/roaming\/github cli|\.kube|\.env[^/]*)(?:\/|$)|\/(?:\.codex\/auth[^/]*|\.claude\/\.credentials[^/]*|\.claude\.json[^/]*|\.docker\/config\.json|\.npmrc|[._]netrc|\.git-credentials|id_[^/]*|[^/]*\.(?:pem|key|pfx|p12|ppk))$|\/\.gemini\/(?:.*\/)?[^/]*(?:oauth|cred|token|account|secret)[^/]*$/;
const SHELL_STARTUP = /\/(?:\.(?:bash(?:rc|_profile|_login|_logout|_aliases)|profile|z(?:shrc|shenv|profile|login|logout)|(?:k|c|tc)shrc|login|logout|inputrc)|(?:[^/]*_)?profile\.ps1)$|\/(?:\.config\/(?:fish|powershell)|documents\/(?:windows)?powershell)(?:\/|$)/;
const PRIVATE = {
  read: (p) => LOGIN_FOLDER.test(plain(p)) || CREDENTIAL.test(plain(p)),
  write: (p) => LOGIN_FOLDER.test(plain(p)) || SHELL_STARTUP.test(plain(p)) || /\/\.git$/.test(plain(p)),
};
// Places under home that no run may write to, whether or not they exist yet: each tool's own settings and agents, orc's
// (its config names the programs that dispatch starts), and what PowerShell loads.
const SETTINGS_PLACES = [...[claudeCode, codex, copilot, cursor, geminiCli, opencode].map((a) => a.home.root), HOME.root, '.claude.json', '.orc/config.json', '.orc/models.json', 'Documents/PowerShell', 'Documents/WindowsPowerShell'];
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
// names are judged by their real path, because some private files are known by their folder's name. `isWide` judges where a
// link leads.
function reaches(p, isPrivate, isWide) {
  const queue = [fs.realpathSync.native(p)];
  const seen = new Set();
  let checked = 0;
  while (queue.length) {
    const dir = queue.pop();
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (++checked > MAX_CHECKED) return `it holds more than ${MAX_CHECKED} files, too many to check`;
      const full = path.join(dir, e.name);
      const target = e.isSymbolicLink() ? realish(full) : full;
      if (isPrivate(full) || isPrivate(target) || (e.isSymbolicLink() && isWide(target))) return `it holds ${full}`;
      if (e.isDirectory() || (e.isSymbolicLink() && fs.statSync(full, { throwIfNoEntry: false })?.isDirectory())) queue.push(target);
    }
  }
  return null;
}

// Why a path the brief names must not be granted, or null, on top of what no grant may cover (refusal).
function briefRefusal(p, { home, write, asFolder }) {
  if (deadLink(p)) return 'it cannot be resolved to a real path';
  const real = realish(p);
  if (isUnc(real)) return 'it leads to a network path';
  const isPrivate = write ? PRIVATE.write : PRIVATE.read;
  const why = write ? 'it is a place for sign-ins or shell startup files' : 'it is a place for credentials';
  if (isPrivate(p) || isPrivate(real)) return why;
  const inSettings = (at) => write && SETTINGS_PLACES.map((f) => path.join(home, f)).some((f) => inside(f, at) || inside(at, f));
  if (inSettings(p)) return "it reaches the settings of a tool, orc or PowerShell";
  if (!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory()) return null;
  // A rule for a folder covers what is in it, so a write takes one only when the brief writes it as a folder.
  return write && !asFolder ? 'it is a folder; end it with / in the brief to grant it' : reaches(p, isPrivate, (at) => inside(at, home) || inSettings(at));
}

// Why a path must not be granted, or null. `git` holds the git paths that a write may neither reach nor contain; `named`
// says that the brief names the path, not git; `asFolder` that it names it as a folder.
function refusal(p, { top, home, write = false, git = [], named = true, asFolder = false }) {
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
  return named ? briefRefusal(p, { home, write, asFolder }) : null;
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
  // The per-run settings of a headless run: {error} when the user's own rules cannot be read, else {forRun}, which
  // builds the file's content for the folder the run starts in: {settings, grants, warnings, kept}. Grants are exact
  // paths outside the work folder that a run needs: reading what git reads and what the brief's Scope, Known and Intent
  // name, and writing the brief's scratch path.
  headlessSettings(briefText, home = os.homedir()) {
    const own = userRules(home);
    if (own.error) return own;
    return {
      forRun(cwd) {
        const top = gitTop(cwd);
        const work = top ?? path.resolve(cwd);
        const grants = new Set();
        const warnings = [];
        const grant = (kind, p, opts) => {
          let why;
          try {
            why = refusal(p, { top: work, home, ...opts });
          } catch (e) {
            why = `it could not be checked (${e.code ?? e.message})`;
          }
          if (why) warnings.push(`antigravity: no ${kind} grant for ${p}: ${why}`);
          else grants.add(`${kind}(${p.replace(/\\/g, '/')})`);
        };
        const resolved = (named) => path.resolve(named.replace(/^~(?=[\\/])/, () => home));
        const git = top ? gitPaths(top, home) : [];
        for (const p of git) grant('read_file', p, { named: false });
        // A network path is refused, not looked up.
        const exists = (named) => isUnc(resolved(named)) || fs.existsSync(resolved(named));
        const reads = namedReads(briefText, exists);
        for (const p of new Set(reads.paths.map(resolved))) if ((isUnc(p) && !isUnc(work)) || !inside(work, p)) grant('read_file', p);
        const covered = [...grants].map((g) => /^read_file\((.*)\)$/.exec(g)?.[1]).filter(Boolean);
        for (const p of new Set(reads.onlyVerify.map(resolved))) if (!isUnc(p) && !inside(work, p) && !covered.some((g) => inside(g, p))) warnings.push(`antigravity: no read_file grant for ${p}: only item 4 names it; if the run must read it, name it under Known too`);
        const scratch = scratchPath(briefText);
        if (scratch.path) grant('write_file', resolved(scratch.path), { write: true, git, asFolder: /[\\/]$/.test(scratch.path) });
        for (const w of [...reads.warnings, scratch.warning]) if (w) warnings.push(`antigravity: ${w}`);
        const kept = Object.fromEntries(RULE_LISTS.map((k) => [k, own[k].length]));
        const permissions = { ...own, allow: [...new Set([...own.allow, ...grants])] };
        return { settings: { permissions }, grants: [...grants], warnings, kept };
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
