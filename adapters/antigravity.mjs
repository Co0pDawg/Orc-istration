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

// The path the brief's own Scratch path item names, as written, or null: the first absolute (or `~/`) path in it that is
// not a `<placeholder>`. Lines quoted with `>` or inside a code fence belong to a carried report, and two such items name
// no one path.
export function scratchPath(briefText) {
  const items = [];
  let fenced = false;
  let current = null;
  for (const l of briefText.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*```/.test(l)) fenced = !fenced;
    else if (!fenced && !/^\s*>/.test(l)) {
      const item = /^\d+\.\s+(.*)$/.exec(l);
      if (item) {
        current = /^\**scratch path\b/i.test(item[1]) ? [] : null;
        if (current) items.push(current);
      }
      current?.push(item ? item[1] : l);
    }
  }
  if (items.length !== 1) return null;
  const text = items[0].join('\n').replace(/`[^`\n]*<[^`\n]*`/g, ' ').replace(/<[^>\n]*>\S*/g, ' ');
  const absolute = process.platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|~[\\/]|\\\\)/ : /^(?:~?\/)/;
  for (const m of text.matchAll(/`([^`\n]+)`|"([^"\n]+)"|(?<![\w:.~/\\>-])((?:[A-Za-z]:|~)?[\\/][^\s`"'<>|]*)/g)) {
    const p = (m[1] ?? m[2] ?? m[3].replace(/[.,;:)]+$/, '')).trim();
    if (absolute.test(p)) return p;
  }
  return null;
}

const gitOut = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return r.error || r.status !== 0 ? null : r.stdout;
};

// The git files a command in `top` reads outside the files being worked on: the tree's own .git, the common dir a linked
// worktree points at, and every config file git names for it. One path never covers another twice.
function gitPaths(top) {
  const dotGit = path.join(top, '.git');
  const common = gitOut(top, ['rev-parse', '--git-common-dir'])?.replace(/\r?\n$/, '');
  const dirs = [dotGit, ...(common ? [path.resolve(top, common)] : [])];
  const entries = (gitOut(top, ['config', '--list', '--show-origin', '-z']) ?? '').split('\0');
  // With -z each setting is two fields: its origin, then the key and value.
  const files = entries.filter((_, i) => i % 2 === 0).filter((o) => o.startsWith('file:')).map((o) => path.resolve(top, o.slice(5)));
  const kept = [];
  for (const p of [...dirs, ...files]) if (!kept.some((k) => inside(k, p))) kept.push(p);
  return kept;
}

// Why a path must not be granted, or null. `git` holds the git paths that a write may neither reach nor contain.
function refusal(p, { top, home, write = false, git = [] }) {
  // A rule is matched as a pattern in parentheses, so such a path would not be an exact one.
  if (/[*?()\r\n]/.test(p)) return 'its name holds a character a permission rule cannot take literally';
  if (path.dirname(p) === p) return 'it is a drive root';
  if (inside(p, home)) return 'it is the home folder or holds it';
  if (inside(p, top)) return 'it is the work folder or holds it';
  if (!write) return null;
  const inGit = realish(p).split(/[\\/]/).some((s) => /^\.git[. ]*$/i.test(s));
  if (inGit || fs.existsSync(path.join(p, '.git')) || git.some((g) => inside(p, g) || inside(g, p))) return 'it reaches a .git folder or a git config file';
  return null;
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
  home: { root: '.gemini', rulebook: '.gemini/AGENTS.md', agentsDir: '.gemini/config/agents' },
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
  // paths outside the work folder that a run needs: reading what git reads, and writing the brief's scratch path.
  headlessSettings(briefText, home = os.homedir()) {
    const own = userRules(home);
    if (own.error) return own;
    return {
      forRun(cwd) {
        const top = gitTop(cwd);
        const work = top ?? path.resolve(cwd);
        const grants = [];
        const warnings = [];
        const grant = (kind, p, opts) => {
          const why = refusal(p, { top: work, home, ...opts });
          if (why) warnings.push(`antigravity: no ${kind} grant for ${p}: ${why}`);
          else grants.push(`${kind}(${p.replace(/\\/g, '/')})`);
        };
        const git = top ? gitPaths(top) : [];
        for (const p of git) grant('read_file', p);
        const named = scratchPath(briefText);
        if (named) {
          const full = path.resolve(named.replace(/^~(?=[\\/])/, () => home));
          // A rule for a folder covers what is in it, so only a path written as a folder may name one.
          if (!/[\\/]$/.test(named) && fs.existsSync(full) && fs.statSync(full).isDirectory()) warnings.push(`antigravity: no write_file grant for ${full}: it is a folder; end it with / in the brief to grant it`);
          else grant('write_file', full, { write: true, git });
        }
        const kept = Object.fromEntries(RULE_LISTS.map((k) => [k, own[k].length]));
        const permissions = { ...own, allow: [...new Set([...own.allow, ...grants])] };
        return { settings: { permissions }, grants, warnings, kept };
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
