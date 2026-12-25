#!/usr/bin/env node
// Orchestration generator and installer. Node 22+, standard library only.
// Commands: the HELP table in tools/lib/help.mjs (node tools/orc.mjs help); reference: docs/cli.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse, normalizeEol, isGenerated } from './lib/frontmatter.mjs';
import { parseRole } from './lib/roles.mjs';
import { sha256, diskHash, loadManifest, writeManifest, safeRel, escapes } from './lib/manifest.mjs';
import { knownTools, validateModels } from './lib/models.mjs';
import { briefTemplate, lintBrief, briefCard, parseMarchingOrders, WRITER_ROLES } from './lib/brief.mjs';
import { reviewTier } from './lib/reviewtier.mjs';
import { runAutomerge, AUTOMERGE_USAGE, METHODS as AUTOMERGE_METHODS, MAX_SETTLE_MS, sanitizeRefuter, parseSettleMs } from './lib/automerge.mjs';
import { runStackCheck, formatProblem, stackCheckNext, STACKCHECK_USAGE, PR_LIST_LIMIT } from './lib/stackcheck.mjs';
import { prSize } from './lib/prsize.mjs';
import { textCheck } from './lib/textcheck.mjs';
import { pollUntil } from './lib/poll.mjs';
import { runGate, treeState, treeChanges, gitTop, nativePath, realish } from './lib/gate.mjs';
import { readQuota, quotaLine } from './lib/quota.mjs';
import { checkCostLog, costlog, readBoardExport, sessionWindow } from './lib/costlog.mjs';
import { calibrationReport, DEFAULT_MIN_PRECISION } from './lib/calibration.mjs';
import { statsReport } from './lib/stats.mjs';
import { listCases, scoreReport } from './lib/corpus.mjs';
import { listBenchCases, runBench, loadBenchResults, benchReport, BENCH_USAGE } from './lib/bench.mjs';
import { runQueue, QUEUE_USAGE } from './lib/queue.mjs';
import { capture, loadRuns, metricsReport, orcDir, findTranscript, DEFAULT_PRICES } from './lib/metrics.mjs';
import { dispatchPlan, runDispatch, formatCommand, formatSettings, argvProblem, binEnv, chooseTool, unavailable, stillRunning, sessionTool } from './lib/dispatch.mjs';
import { orcaDisplayCommand, resolveOrcaExecutable, orcaPlan, startOrcaWorker } from './lib/orca.mjs';
import { mergeHooks, formatLike, readSettings, writeSettings, ANTIGRAVITY_GUARD_KEY, antigravityGuardPath, antigravityGuardScript, setAntigravityGuard, removeAntigravityGuard } from './lib/hooks.mjs';
import { KIT_HOOK_SCRIPTS, KIT_PROCEDURES, KIT_NOTES, KNOWN_STACKS, presetRules, detectStacks, kitHookExample, planKitSettings, removeKitSettings, kitRecordProblem, guardStatus } from './lib/sprintkit.mjs';
import { decodeText, readText } from './lib/text.mjs';
import { USAGE, globalHelp, commandHelp } from './lib/help.mjs';
import { validateArchive, runStandards, backupPath } from './lib/standards.mjs';
import { appendLedger, headlessTokens, taskUsage } from './lib/usage.mjs';
import { orcHome, configFile, loadConfig, routeChain, jsonProblem, boardDefault } from './lib/config.mjs';
import { runDoctor } from './lib/doctor.mjs';
import { parseVersion, isValidDate, releaseProblems, baseChangelogProblems, releaseNotes, cutRelease } from './lib/release.mjs';
import { buildPlugin, PLUGIN_ICON_PATH, PLUGIN_ICON_SOURCE, pluginSourceOf, PLUGIN_DIR, MIN_README_WORDS } from './lib/plugin.mjs';

const DEFAULT_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The checkout running orc.mjs, with forward slashes. The last line of every install points at the standards setup.
// The real (on-disk) case, so every shell that starts node writes and compares the same line.
const SETUP = fs.realpathSync.native(DEFAULT_REPO).replace(/\\/g, '/');
const STANDARDS_NEXT = `set up each project's coding standards: see ${SETUP}/orchestration/standards.md (Claude Code and Antigravity: the repo-standards skill that install generates).`;

// The Setup checkout line install adds (status adds it too): the checkout running orc.mjs, never recorded in the manifest.
const setupNotes = () => [`- Setup checkout (this machine): ${SETUP}. Standards setup: node "${SETUP}/tools/orc.mjs" standards ...; procedure: ${SETUP}/orchestration/standards.md.`];

// Real path normalised for setupCheckout comparison: forward slashes, case-insensitive on Windows.
function normCheckout(p) {
  let resolved;
  try {
    resolved = fs.realpathSync.native(p);
  } catch {
    resolved = path.resolve(p);
  }
  const fwd = resolved.replace(/\\/g, '/');
  return process.platform === 'win32' ? fwd.toLowerCase() : fwd;
}

// Reads setupCheckout from config.json without failing on unrelated config errors (used by uninstall and hooks).
function readSetupCheckout(env = process.env) {
  const file = configFile(env);
  if (!fs.existsSync(file)) return { file, setupCheckout: null };
  try {
    const cfg = JSON.parse(read(file));
    const sc = cfg && typeof cfg === 'object' && !Array.isArray(cfg) && typeof cfg.setupCheckout === 'string' && cfg.setupCheckout.trim() ? cfg.setupCheckout : null;
    return { file, setupCheckout: sc };
  } catch {
    return { file, setupCheckout: null };
  }
}

// Non-null reason when config.json names a setupCheckout other than the checkout running orc.mjs.
function setupCheckoutMismatch({ file, setupCheckout }) {
  if (!setupCheckout || normCheckout(SETUP) === normCheckout(setupCheckout)) return null;
  return `this checkout (${SETUP}) is not the setupCheckout in ${file} (${setupCheckout}); the installed rulebook and hooks will point here. Run it from that checkout, or set setupCheckout to this one`;
}

// Text from a file or stdin goes through the one shared reader (tools/lib/text.mjs).
export { decodeText };
const read = readText;

export function loadRoles(repo) {
  const dir = path.join(repo, 'core', 'roles');
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => parseRole(read(path.join(dir, f)), `core/roles/${f}`));
}

// models.json, then (with `shared`) <orc home>/models.json, then models.local.json; the two over-layers only with
// `local`. Only install (and sync, which is install --all), status, dispatch and doctor pass `shared`: build, check
// and golden never read ~/.orc.
// <orc home> is shared by every checkout, so a tool id there that this checkout does not know is skipped, with one
// line through `warn`; models.json and models.local.json stay strict. `extra` is one more override file in the
// models.local.json shape (bench --models), layered last whatever `local` says.
export function loadModels(repo, { local = true, shared = false, env = process.env, warn = () => {}, extra = null } = {}) {
  const tools = knownTools(repo);
  const models = JSON.parse(read(path.join(repo, 'models.json')));
  validateModels(models, tools, 'models.json');
  const layer = (over) => {
    for (const [tool, tiers] of Object.entries(over)) {
      models[tool] ??= {};
      for (const [tier, value] of Object.entries(tiers)) {
        const base = models[tool][tier];
        models[tool][tier] =
          base && typeof base === 'object' && typeof value === 'object' ? { ...base, ...value } : value;
      }
    }
  };
  const sharedFile = path.join(orcHome(env), 'models.json');
  if (local && shared && fs.existsSync(sharedFile)) {
    let over;
    try {
      over = JSON.parse(read(sharedFile));
    } catch (e) {
      throw new Error(`${sharedFile}: ${jsonProblem(e)}`);
    }
    if (over && typeof over === 'object' && !Array.isArray(over)) {
      over = { ...over };
      for (const tool of Object.keys(over).filter((t) => !tools.includes(t))) {
        warn(`${sharedFile}: unknown tool id "${tool}" (ignored; this checkout does not know it)`);
        delete over[tool];
      }
    }
    validateModels(over, tools, sharedFile);
    layer(over);
  }
  const localFile = path.join(repo, 'models.local.json');
  if (local && fs.existsSync(localFile)) {
    const over = JSON.parse(read(localFile));
    validateModels(over, tools, 'models.local.json');
    layer(over);
  }
  if (extra) {
    const over = JSON.parse(read(extra));
    validateModels(over, tools, extra);
    layer(over);
  }
  return models;
}

export async function loadAdapters(repo) {
  const dir = path.join(repo, 'adapters');
  const files = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.mjs')).map((e) => e.name).sort();
  const adapters = [];
  for (const f of files) {
    const mod = await import(pathToFileURL(path.join(dir, f)).href);
    const adapter = mod.default;
    const notesFile = path.join(dir, `${adapter.id}.notes.md`);
    adapter.notes = fs.existsSync(notesFile) ? read(notesFile) : '';
    adapters.push(adapter);
  }
  return adapters;
}

// The procedure catalogue (core/procedures.mjs) of the checkout being built.
export async function loadProcedures(repo) {
  const file = path.join(repo, 'core', 'procedures.mjs');
  if (!fs.existsSync(file)) throw new Error(`${file} is missing: the procedure catalogue the adapters render skills and commands from`);
  return (await import(pathToFileURL(file).href)).PROCEDURES;
}

// A generated file: the marker on its first lines (rulebooks, TOML agents) or, under front matter, on the first line of
// its body (generated skills and commands).
export function isOrcGenerated(text) {
  if (isGenerated(text)) return true;
  try {
    return isGenerated(parse(text).body);
  } catch {
    return false;
  }
}

export function renderNotes(adapter, extra = [], profiles = []) {
  let notes = adapter.notes;
  for (const line of extra) notes += `${line}\n`;
  if (adapter.gaps.length) {
    notes += `\nWhat ${adapter.title} cannot do (generated from the adapter's gaps):\n`;
    for (const g of adapter.gaps) notes += `- ${g}\n`;
  }
  for (const p of profiles) notes += `\n# Profile: ${p.name}\n\n${p.text}`;
  return notes;
}

const profileNames = (repo) => {
  const dir = path.join(repo, 'profiles');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort() : [];
};

// install adds the Board and setup lines after the notes (about 450 bytes on a real machine), so a rulebook that fits
// with a profile by less than this does not fit once installed.
export const INSTALL_RESERVE = 600;

// What check says about one tool's rulebook with each profile added: `notes` goes on its headroom line, `warnings` are
// the profiles that fit by less than INSTALL_RESERVE. A profile that does not fit at all is only noted: `build` and
// `install --profile` refuse it, and a profile may be documented as too large for a tool.
export function profileHeadroom(toolId, rulebookPath, rows = []) {
  const warnings = [];
  const parts = rows.map(({ name, headroom }) => {
    if (headroom > 0 && headroom < INSTALL_RESERVE) {
      warnings.push(`${toolId}: ${rulebookPath} with profile ${name} has only ${headroom} bytes of headroom; install adds the Board and setup lines (about 450 bytes)`);
    }
    return headroom > 0 ? `${headroom} with profile ${name}` : `over by ${-headroom} with profile ${name}`;
  });
  return { notes: parts.length ? ` (${parts.join('; ')})` : '', warnings };
}

// Optional rulebook additions from profiles/<name>.md, appended after the tool notes in the order given.
export function loadProfiles(repo, names = []) {
  const dir = path.join(repo, 'profiles');
  const known = profileNames(repo);
  return names.map((name) => {
    if (!known.includes(name)) throw new Error(`unknown profile ${name}; known: ${known.join(', ') || 'none'}`);
    return { name, text: read(path.join(dir, `${name}.md`)) };
  });
}

// An artifact board is written only with ArtifactData from Claude Code, so it needs no --board-repo.
const isArtifactBoard = (board) => /^(?:https:\/\/)?claude\.ai\/(?:code\/)?artifact\//.test(board ?? '');
const boardPairError = (opt, toolId) => (opt['board-repo'] ? !opt.board : Boolean(opt.board) && !(toolId === 'claude-code' && isArtifactBoard(opt.board)));
const ARTIFACT_ONLY_CLAUDE = 'the artifact board can be written only from Claude Code; use a local board address';
const artifactRefused = (board, toolId) => toolId !== 'claude-code' && isArtifactBoard(board);

// The Board line that install adds, so status compares against the same text.
function boardNotes({ board, boardRepo }, toolId) {
  if (!board) return [];
  if (toolId === 'claude-code' && isArtifactBoard(board)) return [`- **Board:** this machine's board address is \`${board}\` (artifact backend: write it with ArtifactData, as the \`board\` skill says).`];
  const cli = `${boardRepo.replace(/\\/g, '/')}/local/board.js`;
  const port = /^https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)/.exec(board)?.[1];
  const portNote = port ? ` (set \`ORC_BOARD_PORT=${port}\`)` : '';
  return [`- **Board:** this machine's board address is \`${board}\`; write it with \`node "${cli}"\`${portNote}.`];
}

// Install options (profiles, board) come from the flags; with none of them given, from the manifest's `options`.
// Each option given replaces the recorded one; --no-profile and --no-board clear them. A --no-board clear is recorded
// (`noBoard`), so the config.json board does not come back; a later --board drops the mark.
// `configBoard` ({board, boardRepo, file}) is the last default: flag, then manifest, then recorded --no-board, then
// config.json. An artifact address in config.json applies to claude-code only: other tools get no Board line and one
// notice saying so.
function installOptions(opt, manifest, io, configBoard = null, toolId = null) {
  const rec = manifest?.options ?? {};
  const reused = [];
  let profiles = opt.profile ?? [];
  if (opt['no-profile']) profiles = [];
  else if (!opt.profile && Array.isArray(rec.profiles) && rec.profiles.length) {
    profiles = rec.profiles;
    reused.push(`profile ${profiles.join(',')}`);
  }
  // A sprint kit stays a kit on every later install and status; only uninstall removes it.
  let sprintKit = Boolean(opt['sprint-kit']);
  if (!sprintKit && rec.sprintKit === true) {
    sprintKit = true;
    reused.push('sprint kit');
  }
  let stacks = opt.stack ?? null;
  if (sprintKit && !stacks && Array.isArray(rec.stacks) && rec.stacks.length && rec.stacks.every((s) => KNOWN_STACKS.includes(s))) {
    stacks = rec.stacks;
    reused.push(`stack ${stacks.join(',')}`);
  }
  let board = opt.board ?? null;
  let boardRepo = opt['board-repo'] ?? null;
  let noBoard = false;
  let artifactSkipped = false;
  if (opt['no-board'] || sprintKit) {
    board = boardRepo = null;
    noBoard = !sprintKit && Boolean(opt['no-board']);
  } else if (!opt.board && typeof rec.board === 'string' && (typeof rec.boardRepo === 'string' || isArtifactBoard(rec.board))) {
    board = rec.board;
    boardRepo = rec.boardRepo;
    reused.push(`board ${board}`);
  } else if (!opt.board && !opt['board-repo'] && rec.noBoard === true) {
    noBoard = true;
    reused.push('no board (cleared with --no-board; --board sets one)');
  } else if (!opt.board && !opt['board-repo'] && configBoard?.board) {
    if (toolId && artifactRefused(configBoard.board, toolId)) {
      artifactSkipped = true;
      io.out(`note: skipping the artifact board in ${configBoard.file} for ${toolId} (the artifact board can be written only from Claude Code; no Board line added)`);
    } else {
      board = configBoard.board;
      boardRepo = configBoard.boardRepo ?? null;
      io.out(`using the board from ${configBoard.file}: ${board}`);
    }
  }
  const clear = rec.sprintKit === true ? (reused.some((r) => r.startsWith('profile')) ? 'pass --no-profile to clear; uninstall removes the sprint kit' : 'uninstall removes the sprint kit') : 'pass --no-profile or --no-board to clear';
  if (reused.length) io.out(`using the options recorded at install: ${reused.join('; ')} (${clear})`);
  return { profiles, board, boardRepo, noBoard, sprintKit, stacks, artifactSkipped };
}

// Reads ~/.orc/config.json for the board default when a single-tool install or status did not come through --all.
// Returns {configBoard} or {error}. An invalid config or a local board with no repo fails only when this tool would
// actually use the config board; otherwise an invalid config prints one WARN and the run proceeds without it.
function resolveConfigBoard(repo, opt, manifest, io, env = process.env) {
  let cfg;
  try {
    cfg = loadConfig({ tools: knownTools(repo), roles: loadRoles(repo).map((r) => r.name), env });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (usesConfigBoard(opt, manifest)) return { error: msg };
    io.err(`WARN ${msg}`);
    return { configBoard: null, config: null, file: configFile(env) };
  }
  (cfg.warnings ?? []).forEach((w) => io.err(`WARN ${w}`));
  const boardRule = boardDefault(cfg.config, cfg.file, isArtifactBoard);
  if (boardRule?.error && usesConfigBoard(opt, manifest)) return { error: boardRule.error };
  return { configBoard: boardRule?.error ? null : boardRule, config: cfg.config, file: cfg.file };
}

// True when installOptions will fall through to config.json's board default (no flag, no sprint kit, no recorded
// board or noBoard mark).
function usesConfigBoard(opt, manifest) {
  const rec = manifest?.options ?? {};
  const sprintKit = Boolean(opt['sprint-kit']) || rec.sprintKit === true;
  if (opt['no-board'] || sprintKit || opt.board || opt['board-repo']) return false;
  if (typeof rec.board === 'string' && (typeof rec.boardRepo === 'string' || isArtifactBoard(rec.board))) return false;
  if (rec.noBoard === true) return false;
  return true;
}

// Checks that every planned target can be written on the file system: each existing ancestor is a directory, and the
// target itself is not a directory. Symlinks are left to `escapes`, which reports them separately.
function targetPathProblems(home, files) {
  const out = [];
  const seen = new Set();
  const add = (msg) => {
    if (!seen.has(msg)) {
      seen.add(msg);
      out.push(msg);
    }
  };
  try {
    if (!fs.statSync(home).isDirectory()) add(`${home} is not a directory`);
  } catch (e) {
    if (e?.code !== 'ENOENT') add(`${home}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (out.length) return out;
  for (const f of files) {
    const parts = f.path.split('/');
    let cur = home;
    let blocked = false;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = path.join(cur, parts[i]);
      let st;
      try {
        st = fs.lstatSync(cur);
      } catch (e) {
        if (e?.code === 'ENOENT') break;
        add(`${cur}: ${e instanceof Error ? e.message : String(e)}`);
        blocked = true;
        break;
      }
      if (st.isSymbolicLink()) {
        blocked = true;
        break;
      }
      if (!st.isDirectory()) {
        add(`${cur} is not a directory`);
        blocked = true;
        break;
      }
    }
    if (blocked) continue;
    const target = path.join(home, ...parts);
    let st;
    try {
      st = fs.lstatSync(target);
    } catch (e) {
      if (e?.code === 'ENOENT') continue;
      add(`${target}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    if (!st.isSymbolicLink() && st.isDirectory()) add(`${target} is a directory`);
  }
  return out;
}

// The rulebook lines install and status add after the tool notes: the Board line (or the kit's no-board line), then
// the Setup checkout line.
const installNotes = (chosen, toolId) => [...(chosen.sprintKit ? KIT_NOTES : boardNotes(chosen, toolId)), ...setupNotes()];

const SETTINGS_REL = '.claude/settings.json';
// Two absolute paths name the same file (case-insensitive on Windows and macOS).
const samePath = (a, b) => {
  const fold = ['win32', 'darwin'].includes(process.platform) ? (p) => path.resolve(p).toLowerCase() : (p) => path.resolve(p);
  return fold(a) === fold(b);
};
// A hooks.json (read with readSettings) that orc would re-indent on write: the WARN line, or null.
const layoutWarning = (target, { original, settings }) =>
  original !== null && formatLike(original, settings) !== original
    ? `WARN ${target} is not in plain indented JSON layout; writing it re-indents the existing content (values and order unchanged)`
    : null;

// Removes only orc-guard from a read Antigravity hooks.json (`hooks --remove`, and uninstall when it deletes the guard
// script): every other top-level key untouched in value and order, the BOM, indent and line ending kept, the old file
// backed up first. Returns the backup path.
function writeGuardRemoval(target, { original, bom, settings }, when) {
  const backup = backupPath(target, when);
  writeSettings(target, bom + formatLike(original, removeAntigravityGuard(settings).merged), backup);
  return backup;
}

const KIT_NEXT = `start a fresh Claude Code session and check that /sprint and the roster agents are listed; then ask for a sprint (${SETUP}/docs/interview-machine.md).`;
const KIT_RESTORABLE = 'replace (hand-written; backed up, uninstall restores it)';

// How uninstall undoes a kit's settings.json changes, decided before anything is touched. Throws when settings.json
// cannot be read (uninstall then refuses). Returns {action, rec, backup, warn?, reason?, original, bom, cleaned}:
// 'delete' (the kit created the file and it is empty again), 'restore' (nothing else changed: the backup goes back),
// 'restore-missing' (settings.json is gone: the owner's original goes back), 'write' (only the kit's entries are
// removed; `reason` says why the backup cannot simply go back) or 'none'.
function planSettingsUndo(rec, target, backup) {
  let before = null;
  let backupWhy = null;
  if (backup && !fs.existsSync(backup)) backupWhy = `the kit's backup ${backup} is gone`;
  else if (backup) {
    try {
      before = readSettings(backup).settings;
    } catch (e) {
      backupWhy = `the kit's backup ${backup} cannot be read (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  const base = { rec, backup };
  if (!fs.existsSync(target)) {
    if (before) return { ...base, action: 'restore-missing' };
    return { ...base, action: 'none', warn: `${target} is gone, so there are no kit entries to remove${backupWhy ? `; ${backupWhy}` : ''}` };
  }
  const { original, bom, settings } = readSettings(target);
  const cleaned = removeKitSettings(settings, rec);
  const plan = { ...base, original, bom, cleaned };
  if (rec.fileCreated && !Object.keys(cleaned).length) return { ...plan, action: 'delete' };
  if (before && isDeepStrictEqual(cleaned, before)) return { ...plan, action: 'restore' };
  const reason = backupWhy ?? (backup ? 'settings.json changed since install' : 'settings.json holds more than the kit created');
  return { ...plan, action: 'write', reason, warn: backupWhy ? `${backupWhy}; only the kit's entries are removed from ${target}` : undefined };
}

// Every path the kit touches or a manifest's kit record names (settings.json, its backup, each restore target and
// backup, each recorded copy) must be a plain path under the tool root that stays inside it on the real file system.
function kitPathProblems(home, root, kitRec) {
  const rels = [SETTINGS_REL, ...Object.entries(kitRec?.restore ?? {}).flat(), ...(kitRec?.settings?.backup ? [kitRec.settings.backup] : []), ...(kitRec?.copies ?? [])];
  const out = [];
  for (const rel of rels) {
    const t = safeRel(home, rel, root);
    if (!t || rel.split('/').pop().startsWith('.orc-manifest.')) {
      out.push(`${rel} (in the manifest) is not a plain path under ${root}`);
      continue;
    }
    const why = escapes(home, root, t);
    if (why) out.push(why);
    else if (fs.existsSync(t) && !fs.lstatSync(t).isFile()) out.push(`${t} is not a regular file`);
  }
  return out;
}

export function allowedTools(adapter) {
  return new Set(Object.values(adapter.capabilityTools ?? {}).flat().filter(Boolean));
}

function emittedTools(file) {
  if (!file.path.endsWith('.md')) return [];
  const { data } = parse(file.content);
  if (data.tools === undefined) return [];
  return Array.isArray(data.tools) ? data.tools : String(data.tools).split(',').map((s) => s.trim());
}

// Returns {files, errors, warnings, rulebook}. Paths are home-relative with forward slashes; agent files carry `role`,
// and the skills and commands an adapter renders from the procedure catalogue carry `procedure` (its name) and a
// `handCopyLabel`, so a hand copy from before generation is kept rather than refusing the install.
export function buildTool(adapter, roles, models, agentsMd, { extraNotes = [], profiles = [], procedures = [] } = {}) {
  const errors = [];
  const warnings = [];
  let rulebook = null;
  const tiers = models[adapter.id];
  if (!tiers) return { files: [], errors: [`${adapter.id}: no entry in models.json`], warnings, rulebook };
  const files = [...adapter.renderRulebook(agentsMd, renderNotes(adapter, extraNotes, profiles))];
  for (const role of roles) {
    const tierModel = tiers[role.tier];
    if (!tierModel) errors.push(`${adapter.id}: no model for tier ${role.tier}`);
    else files.push({ ...adapter.renderAgent(role, tierModel), role: role.name });
  }
  if (adapter.renderProcedure) {
    for (const p of procedures) {
      let f;
      try {
        f = adapter.renderProcedure(p);
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
        continue;
      }
      const handCopyLabel = /(^|\/)commands\/[^/]+\.md$/.test(f.path) ? 'command' : 'skill';
      files.push({ ...f, procedure: p.name, handCopyLabel });
      const cap = adapter.limits?.skillBytes;
      const size = Buffer.byteLength(parse(f.content).body, 'utf8');
      if (cap && size >= cap) errors.push(`${adapter.id}: ${f.path} body is ${size} bytes; the limit is under ${cap}`);
    }
  }
  const allowed = allowedTools(adapter);
  const editTools = new Set(adapter.capabilityTools?.edit ?? []);
  for (const f of files) {
    f.path = f.path.replace(/\\/g, '/');
    const limit = adapter.limits?.ruleBytes;
    if (limit && f.path === adapter.home.rulebook) {
      const size = Buffer.byteLength(f.content, 'utf8');
      rulebook = { path: f.path, size, limit, headroom: limit - size };
      if (size >= limit) errors.push(`${adapter.id}: ${f.path} is ${size} bytes; the limit is under ${limit}`);
      else if (limit - size < 1000) warnings.push(`${adapter.id}: ${f.path} has only ${limit - size} bytes of headroom (under 1000)`);
    }
    if (!f.role) continue;
    const bodyCap = adapter.limits?.agentBodyChars;
    if (bodyCap) {
      const chars = [...parse(f.content).body].length;
      if (chars > bodyCap) errors.push(`${adapter.id}: ${f.path} body is ${chars} characters; the limit is ${bodyCap}`);
    }
    let tools;
    try {
      tools = emittedTools(f);
    } catch (e) {
      errors.push(`${adapter.id}: ${f.path}: ${e.message}`);
      continue;
    }
    for (const t of tools) if (!allowed.has(t)) errors.push(`${adapter.id}: ${f.path} emits unknown tool ${t}`);
    if (adapter.limits?.nonEmptyTools && tools.length === 0) errors.push(`${adapter.id}: ${f.path} has an empty tools list; give the role a capability that maps to a tool`);
    const role = roles.find((r) => r.name === f.role);
    if (role.access === 'read-only') {
      for (const t of tools) if (editTools.has(t)) errors.push(`${adapter.id}: read-only ${role.name} gets ${t}`);
    }
  }
  return { files, errors, warnings, rulebook };
}

// `env` and `warn` reach loadModels (the shared state home and its warnings).
async function buildAll(repo, toolId, { local = true, shared = false, extraNotes = [], profiles = [], env = process.env, warn = undefined } = {}) {
  const roles = loadRoles(repo);
  const loaded = loadProfiles(repo, profiles);
  const models = loadModels(repo, { local, shared, env, warn });
  const agentsMd = read(path.join(repo, 'core', 'AGENTS.md'));
  const adapters = await loadAdapters(repo);
  const procedures = await loadProcedures(repo);
  const picked = !toolId || toolId === 'all' ? adapters : adapters.filter((a) => a.id === toolId);
  if (!picked.length) throw new Error(`unknown tool ${toolId}; known: ${adapters.map((a) => a.id).join(', ')}`);
  return picked.map((adapter) => ({ adapter, ...buildTool(adapter, roles, models, agentsMd, { extraNotes, profiles: loaded, procedures }) }));
}

// The scripts the tool's example hooks run (adapter.hookScripts), as files under its root: install copies them beside
// the generated files and status compares them, but build, golden and check never emit them.
function hookScriptFiles(repo, adapter, { sprintKit = false } = {}) {
  return (adapter.hookScripts ?? [])
    .filter((rel) => !sprintKit || KIT_HOOK_SCRIPTS.includes(rel))
    .map((rel) => ({ path: `${adapter.home.root}/${rel}`, content: read(path.join(repo, ...rel.split('/'))), handCopyLabel: 'hook script' }));
}

// Static per-tool files (adapter.staticFiles: workflow commands, orc-permissions skill) copied beside the generated
// files on a full install, with the same safeguards as hook scripts; never part of build, golden, check or sprint-kit.
function adapterStaticFiles(repo, adapter, { sprintKit = false } = {}) {
  if (sprintKit) return [];
  return (adapter.staticFiles ?? []).map(({ from, to, kind }) => ({
    path: `${adapter.home.root}/${to}`,
    content: read(path.join(repo, ...from.split('/'))),
    handCopyLabel: kind,
  }));
}

// The build files a sprint kit installs: every file but the generated procedures outside KIT_PROCEDURES. A kit replaces
// a differing owner copy after a backup (uninstall restores it), so its procedure files carry no hand-copy label.
function kitBuiltFiles(builtFiles) {
  return builtFiles.filter((f) => !f.procedure || KIT_PROCEDURES.includes(f.procedure)).map((f) => (f.procedure ? { ...f, handCopyLabel: undefined } : f));
}

// Every file install writes and status compares for an adapter, excluding build-only files (`install: false`).
function installFileList(repo, adapter, builtFiles, { sprintKit = false } = {}) {
  return [
    ...(sprintKit ? kitBuiltFiles(builtFiles) : builtFiles),
    ...hookScriptFiles(repo, adapter, { sprintKit }),
    ...adapterStaticFiles(repo, adapter, { sprintKit }),
  ].filter((f) => f.install !== false);
}

// The build the golden test compares against and the golden command writes: models.json only, no profiles, no extra notes.
export function buildGolden(repo, toolId = 'all') {
  return buildAll(repo, toolId, { local: false });
}

// The Claude Code plugin files built from this checkout's own sources: models.json only, never models.local.json or ~/.orc.
export async function buildPluginFiles(repo) {
  const roles = loadRoles(repo);
  const models = loadModels(repo, { local: false });
  const agentsMd = read(path.join(repo, 'core', 'AGENTS.md'));
  const adapters = await loadAdapters(repo);
  const adapter = adapters.find((a) => a.id === 'claude-code');
  const procedures = await loadProcedures(repo);
  const reviewDir = path.join(repo, 'review');
  const reviewFiles = walkFiles(reviewDir)
    .map((abs) => ({
      path: path.relative(reviewDir, abs).replace(/\\/g, '/'),
      content: read(abs),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const licensePath = path.join(repo, 'LICENSE');
  if (!fs.existsSync(licensePath)) throw new Error('plugin: LICENSE is missing');
  const license = read(licensePath);
  // The plugin's version is the checkout's release version, so `release --apply` is followed by `golden`.
  let version;
  try {
    version = JSON.parse(read(path.join(repo, 'package.json'))).version;
  } catch (e) {
    throw new Error(`plugin: package.json could not be read for the plugin version (${e instanceof Error ? e.message : String(e)})`);
  }
  const files = buildPlugin({ adapter, roles, models, agentsMd, procedures, reviewFiles, license, version });
  // The directory listing icon: a binary file copied byte for byte (content is a Buffer).
  const iconPath = path.join(repo, ...PLUGIN_ICON_SOURCE.split('/'));
  if (!fs.existsSync(iconPath)) throw new Error(`plugin: ${PLUGIN_ICON_SOURCE} is missing`);
  return [...files, { path: PLUGIN_ICON_PATH, content: fs.readFileSync(iconPath) }];
}

// Whether a file on disk holds a plugin file's content: bytes for a Buffer, the text reader otherwise. The text reader
// strips a BOM and decodes UTF-16, which Claude Code may not parse, so a text file with either never counts as the same.
function samePluginContent(disk, content) {
  const bytes = fs.readFileSync(disk);
  if (Buffer.isBuffer(content)) return bytes.equals(content);
  const bom = (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) || (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
  return !bom && read(disk) === content;
}

// Every file below dir, absolute paths.
function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walkFiles(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

// What to edit for a built file: an agent file comes from its role, a generated skill or command from the procedure
// catalogue and the adapter, and the other rulebook files from the core rulebook, the tool notes and the adapter.
function sourceOf(adapter, file) {
  if (file.role) return { src: `core/roles/${file.role}.md`, those: false };
  if (file.procedure) return { src: `core/procedures.mjs / adapters/${adapter.id}.mjs`, those: true };
  return { src: `core/AGENTS.md / adapters/${adapter.id}.notes.md / adapters/${adapter.id}.mjs`, those: true };
}

// A case-insensitive file system (win32, darwin) folds names; `golden` and `check` compare names the same way.
const fileKey = (p) => (['win32', 'darwin'].includes(process.platform) ? p.toLowerCase() : p);

// The build compared with tests/golden/<tool>/ as `golden` writes it (the same reader, the same folded names): one
// problem per missing, differing or stale golden file of every adapter that built without errors, plus any
// tests/golden/<id>/ folder that no adapter owns.
function goldenProblems(repo, results) {
  const problems = [];
  const goldenRoot = path.join(repo, 'tests', 'golden');
  const knownIds = new Set(results.map((r) => fileKey(r.adapter.id)));
  if (fs.existsSync(goldenRoot)) {
    for (const e of fs.readdirSync(goldenRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory() && !knownIds.has(fileKey(e.name))) {
        problems.push(`tests/golden/${e.name}/: stale (no adapter owns it; remove it by hand)`);
      }
    }
  }
  for (const { adapter, files, errors } of results) {
    if (errors.length) continue;
    const dir = path.join(repo, 'tests', 'golden', adapter.id);
    const onDisk = new Map(walkFiles(dir).map((p) => [fileKey(p), p]));
    const wanted = new Set();
    for (const f of files) {
      const target = path.join(dir, ...f.path.split('/'));
      wanted.add(fileKey(target));
      const rel = `tests/golden/${adapter.id}/${f.path}`;
      const { src, those } = sourceOf(adapter, f);
      const disk = onDisk.get(fileKey(target));
      if (!disk) problems.push(`${rel}: missing (generated from ${src}; run node tools/orc.mjs golden)`);
      else if (read(disk) !== f.content) {
        problems.push(`${rel}: differs from the build at line ${firstDiffLine(read(disk), f.content)} (generated from ${src}; edit ${those ? 'those' : 'that'}, then run node tools/orc.mjs golden)`);
      }
    }
    for (const [k, file] of onDisk) {
      if (!wanted.has(k)) problems.push(`tests/golden/${adapter.id}/${path.relative(dir, file).replace(/\\/g, '/')}: stale (no source generates it; run node tools/orc.mjs golden)`);
    }
  }
  return problems;
}

// The Claude Code plugin compared with .claude-plugin/marketplace.json and plugins/orc/ on disk (the same reader and
// folded names as goldenProblems): one problem per missing, differing or stale file under plugins/orc/, plus a guard
// that the built plugin README has at least MIN_README_WORDS words. Extra files under plugins/ or .claude-plugin/ are
// not stale.
export function pluginProblems(repo, pluginFiles) {
  const problems = [];
  const pluginDir = path.join(repo, ...PLUGIN_DIR.split('/'));
  const pluginPrefix = `${PLUGIN_DIR}/`;
  const metaDir = path.join(repo, '.claude-plugin');
  const readme = pluginFiles.find((f) => f.path === `${PLUGIN_DIR}/README.md`);
  if (!readme) {
    problems.push(`${PLUGIN_DIR}/README.md: missing from plugin build (generated from tools/lib/plugin.mjs)`);
  } else {
    const words = readme.content.split(/\s+/).filter(Boolean).length;
    if (words < MIN_README_WORDS) {
      problems.push(`${PLUGIN_DIR}/README.md: has only ${words} words; must be at least ${MIN_README_WORDS} words (edit tools/lib/plugin.mjs)`);
    }
  }
  const onDiskPlugin = new Map(walkFiles(pluginDir).map((p) => [fileKey(p), p]));
  const onDiskMeta = new Map(walkFiles(metaDir).map((p) => [fileKey(p), p]));
  const wantedPlugin = new Set();
  for (const f of pluginFiles) {
    const target = path.join(repo, ...f.path.split('/'));
    const underPlugin = f.path.startsWith(pluginPrefix);
    if (underPlugin) wantedPlugin.add(fileKey(target));
    const disk = (underPlugin ? onDiskPlugin : onDiskMeta).get(fileKey(target));
    const { src, those } = pluginSourceOf(f);
    if (!disk) problems.push(`${f.path}: missing (generated from ${src}; run node tools/orc.mjs golden)`);
    else if (disk !== target) {
      // A case-insensitive file system found it under another spelling; a case-sensitive checkout (the install) would not.
      problems.push(`${f.path}: on disk as ${path.relative(repo, disk).replace(/\\/g, '/')}, which differs only by case (run node tools/orc.mjs golden)`);
    } else if (!samePluginContent(disk, f.content)) {
      const where = Buffer.isBuffer(f.content) ? '(binary)' : read(disk) === f.content ? '(byte-order mark or UTF-16 encoding)' : `at line ${firstDiffLine(read(disk), f.content)}`;
      problems.push(`${f.path}: differs from the build ${where} (generated from ${src}; edit ${those ? 'those' : 'that'}, then run node tools/orc.mjs golden)`);
    }
  }
  for (const [k, file] of [...onDiskPlugin.entries()].sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))) {
    if (!wantedPlugin.has(k)) {
      problems.push(`${PLUGIN_DIR}/${path.relative(pluginDir, file).replace(/\\/g, '/')}: stale (no source generates it; run node tools/orc.mjs golden)`);
    }
  }
  return problems;
}

// 1-based number of the first line that differs, also when one text is a line-wise prefix of the other.
export function firstDiffLine(a, b) {
  const x = a.split('\n');
  const y = b.split('\n');
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return i + 1;
  return 0;
}

// Local time with its UTC offset, to the second (2026-11-25T12:01:43-05:00): the board's timestamp, `orc now`.
export function isoNow(d = new Date()) {
  const p = (n) => String(Math.abs(n)).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const zone = `${off < 0 ? '-' : '+'}${p(Math.trunc(off / 60))}:${p(off % 60)}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${zone}`;
}

// `--timeout` for poll and dispatch: whole seconds from 1 to 86400; 0 when not given, NaN when invalid.
const parseTimeout = (value) => {
  if (value === undefined) return 0;
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  return n >= 1 && n <= 86400 ? n : NaN;
};
const TIMEOUT_USAGE = (value) => `--timeout needs a whole number of seconds from 1 to 86400, got ${value}`;

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const VALUE_OPTIONS = ['home', 'tool', 'out', 'board', 'board-repo', 'repo', 'profile', 'role', 'base', 'repo-dir', 'session', 'board-export', 'brief', 'timeout', 'logs', 'min-precision', 'workflow', 'transcript', 'log', 'mode', 'version', 'dir', 'prices', 'stack', 'from', 'case', 'report', 'variant', 'models', 'budget-usd', 'runs', 'label', 'author', 'max', 'until', 'model', 'allow', 'state', 'issue', 'family', 'prefer', 'head', 'sensitive', 'max-words', 'max-bytes', 'every', 'shell', 'via', 'new-worktree', 'date', 'base-changelog', 'pr', 'refuter', 'method', 'metrics', 'reviews', 'since', 'include', 'exclude', 'tier'];

// Value options that may repeat; each value may also be comma-separated.
const LIST_OPTIONS = ['profile', 'stack'];

// Value options that may repeat but are never comma-split (paths, case ids, logins, tool rules).
const REPEAT_OPTIONS = ['from', 'case', 'author', 'allow'];

const FLAG_OPTIONS = ['help', 'apply', 'force', 'from-stdin', 'dry-run', 'no-lint', 'node', 'no-profile', 'no-board', 'print', 'json', 'sprint-kit', 'keep', 'keep-output', 'all', 'remove', 'ascii', 'keep-open'];

// The argv index of the command word (the first argument that is neither an option nor an option's value).
function commandIndex(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) return i;
    if (!a.includes('=') && VALUE_OPTIONS.includes(a.slice(2))) i++;
  }
  return -1;
}

// Accepts `--key value` and `--key=value`. An unknown option is an error, never a silent boolean: a mistyped
// `--home=<dir>` once fell through to the real home directory.
export function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (VALUE_OPTIONS.includes(key)) {
      const value = eq < 0 ? argv[++i] : a.slice(eq + 1);
      if (value === undefined || value.trim() === '' || value.startsWith('--')) throw new Error(`--${key} needs a value`);
      if (LIST_OPTIONS.includes(key)) {
        const items = value.split(',').map((s) => s.trim());
        if (items.some((s) => s === '')) throw new Error(`--${key} needs a value`);
        out[key] = [...(out[key] ?? []), ...items];
      } else if (REPEAT_OPTIONS.includes(key)) out[key] = [...(out[key] ?? []), value];
      else out[key] = value;
    } else if (FLAG_OPTIONS.includes(key) && eq < 0) out[key] = true;
    else throw new Error(`unknown option ${a}`);
  }
  return out;
}

export function parseAgyModels(text, family) {
  let re;
  let label;
  if (family === undefined) {
    re = /^\s*(\S*flash\S*-(low|medium|high))\s/;
    label = 'flash';
  } else {
    const name = typeof family === 'string' ? family.trim() : '';
    if (!name) return { error: 'family name must not be empty' };
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`^\\s*((?:\\S*-)?${esc}-(low|medium|high))\\s`);
    label = name;
  }
  const found = {};
  for (const line of normalizeEol(text).split('\n')) {
    const m = re.exec(`${line} `);
    if (m) found[{ low: 'low', medium: 'mid', high: 'high' }[m[2]]] ??= m[1];
  }
  const missing = ['low', 'mid', 'high'].filter((t) => !found[t]);
  if (missing.length) return { error: `cannot tell the ${missing.join(', ')} ${label} slug(s) from this list` };
  if (family !== undefined) {
    const stems = new Set([found.low.slice(0, -'-low'.length), found.mid.slice(0, -'-medium'.length), found.high.slice(0, -'-high'.length)]);
    if (stems.size > 1) {
      // The list was readable, so the caller must not add its "paste the output" hint to this one.
      const example = found.high.slice(0, -'-high'.length).replace(/^gemini-/, '');
      return { error: `--family ${label} picks slugs from more than one model (${found.low}, ${found.mid}, ${found.high}); name one model, for example --family ${example}`, readable: true };
    }
  }
  return { fragment: { antigravity: { headless: { low: found.low, mid: found.mid, high: found.high } } } };
}

// The comparison status prints and doctor summarises: every file install would write, against what is in `home`.
// Prints one line per file through io.out; returns {error} or {adapter, clean, files, missing}, either with
// `manifestError` when the manifest is corrupt (compared as absent; install refuses it).
export async function compareInstall(repo, home, toolId, opt, io, configBoard = undefined, env = process.env) {
  const known = (await loadAdapters(repo)).find((a) => a.id === toolId);
  const loaded = known ? loadManifest(home, known) : {};
  if (loaded.error) io.err(`WARN ${loaded.error}; ignoring it`);
  const flagged = (r) => (loaded.error ? { ...r, manifestError: loaded.error } : r);
  if (configBoard === undefined) {
    const resolved = resolveConfigBoard(repo, opt, loaded.manifest, io, env);
    if (resolved.error) return flagged({ error: resolved.error });
    configBoard = resolved.configBoard;
  }
  const chosen = installOptions(opt, loaded.manifest, io, configBoard, toolId);
  if (artifactRefused(chosen.board, toolId)) return flagged({ error: ARTIFACT_ONLY_CLAUDE });
  let built;
  try {
    [built] = await buildAll(repo, toolId, { shared: true, extraNotes: installNotes(chosen, toolId), profiles: chosen.profiles, env, warn: (w) => io.err(`WARN ${w}`) });
  } catch (e) {
    return flagged({ error: e instanceof Error ? e.message : String(e) });
  }
  const { adapter, errors } = built;
  if (errors.length) return flagged({ error: errors.join('\n') });
  const kit = chosen.sprintKit;
  const installed = installFileList(repo, adapter, built.files, { sprintKit: kit });
  const recorded = loaded.manifest?.files ?? null;
  const ours = new Set();
  let clean = true;
  let missingCount = 0;
  for (const f of installed) {
    const target = path.join(home, ...f.path.split('/'));
    ours.add(target);
    let state = 'same';
    if (!fs.existsSync(target)) state = 'missing';
    else {
      const line = firstDiffLine(read(target), normalizeEol(f.content));
      if (line && recorded?.[f.path] && diskHash(target) !== recorded[f.path].sha256) state = `edited since install, differs (first difference at line ${line})`;
      // A hand-copied hook script, command or skill with no manifest entry is one install keeps: only --force replaces it.
      else if (line && f.handCopyLabel && !recorded?.[f.path] && !isOrcGenerated(read(target))) {
        state = `differs (first difference at line ${line}; a hand-copied ${f.handCopyLabel}, which install --apply keeps: install --apply --force replaces it, with a backup)`;
      } else if (line) state = `differs (first difference at line ${line})`;
    }
    if (state !== 'same') clean = false;
    if (state === 'missing') missingCount++;
    io.out(`${state}: ${target}`);
  }
  // A kit's settings.json must still hold a working guard, every allow rule the kit ever added (all stacks) and the
  // preset for the recorded stacks.
  if (kit) {
    const target = path.join(home, ...SETTINGS_REL.split('/'));
    let missing;
    let example;
    try {
      example = kitHookExample(repo);
    } catch (e) {
      return flagged({ error: `cannot read ${path.join(repo, 'adapters', 'claude-code', 'hooks.node.example.json')} (${e instanceof Error ? e.message : String(e)})` });
    }
    const recordedAllow = Array.isArray(loaded.manifest?.kit?.settings?.allow) ? loaded.manifest.kit.settings.allow.filter((r) => typeof r === 'string') : [];
    try {
      const { settings } = readSettings(target);
      const allow = [...new Set([...presetRules(chosen.stacks ?? []), ...recordedAllow])];
      const p = planKitSettings(settings, { example, allow, home });
      missing = [...p.hooks.map((h) => `${h.event}${h.matcher ? ` [${h.matcher}]` : ''}: ${h.command}`), ...p.allow.map((r) => `permissions.allow: ${r}`)];
    } catch (e) {
      missing = [`unreadable (${e instanceof Error ? e.message : String(e)})`];
    }
    for (const m of missing) io.out(`missing in settings.json: ${m}`);
    if (missing.length) clean = false;
    else io.out(`same: ${target} (sprint kit entries present)`);
  }
  for (const rel of Object.keys(recorded ?? {})) {
    const target = safeRel(home, rel, adapter.home.root);
    if (ours.has(target) || !fs.existsSync(target)) continue;
    ours.add(target);
    clean = false;
    io.out(`stale (role removed): ${target}`);
  }
  // Files in the agents folder that no role generates; install backups (*.orc-backup-*) are not counted.
  const agentsDir = path.join(home, ...adapter.home.agentsDir.split('/'));
  if (fs.existsSync(agentsDir)) {
    for (const e of fs.readdirSync(agentsDir, { withFileTypes: true })) {
      const p = path.join(agentsDir, e.name);
      if (!e.isFile() || ours.has(p) || e.name.includes('.orc-backup-')) continue;
      clean = false;
      io.out(`extra: ${p}${recorded ? ' (not installed by orc)' : ''}`);
    }
  }
  return flagged({ adapter, clean, files: installed.length, missing: missingCount });
}

// The `next:` line some commands print on stderr: what the orchestrator does with this outcome, so the procedure
// lives beside the result instead of only in the rulebook. stdout stays the command's own output.
export const briefNext = (problems, role, routing = null) => {
  if (problems) return 'fix each problem above and lint again; dispatch only after `brief ok`';
  if (!role) return 'lint again with --role <name> before dispatching: the role\'s own items are checked only then';
  const refuterGate = 'for the loop\'s refuter, gate the builder\'s tree (`orc gate`) and put its PASS line under Known (the second reviewer runs the Clean-tree check instead), then ';
  const gate = role === 'refuter' ? refuterGate : '';
  if (routing?.configError) {
    return `${gate}config.json could not be read, so routing is unknown: fix it and lint again, or dispatch the ${role} by its roster name with this brief`;
  }
  const today = `${gate}dispatch the ${role} by its roster name with this brief`;
  if (!routing) return today;
  const list = routing.chain.join(', then ');
  if (!routing.from) {
    return `routing sends the ${role} to ${routing.chain[0]} first, but brief lint cannot tell which tool you are running in: lint again with --from <tool id> before dispatching`;
  }
  if (routing.pick === routing.from) {
    if (!routing.skipped.length) return today;
    const reasons = routing.skipped.map((s) => `${s.tool} unavailable: ${s.reason}`).join('; ');
    return `${today} (routing: ${reasons}; ${routing.from} is the tool you are running in)`;
  }
  if (routing.pick) {
    const where = WRITER_ROLES.includes(role) ? 'from the brief\'s Worktree path' : 'from the folder it should work in';
    const briefArg = routing.brief.includes("'") ? '<the brief\'s absolute path>' : `'${routing.brief}'`;
    const detail = routing.skipped?.length
      ? `${list}; ${routing.pick} runs: ${routing.skipped.map((s) => `${s.tool} unavailable: ${s.reason}`).join('; ')}`
      : list;
    const step = `dispatch the ${role} with \`orc dispatch --role ${role} --brief ${briefArg} --timeout <seconds>\` ${where}, not by its roster name (routing: ${detail}); it is a headless run: see Routed dispatch in orchestration/brief.md`;
    return `${gate}${step}`;
  }
  const reasons = routing.skipped.map((s) => `${s.tool}: ${s.reason}`).join('; ');
  return `${gate}routing names no available tool for the ${role} (${reasons}): tell the user before dispatching it by its roster name`;
};

function briefRouting(repo, adapters, role, briefText, briefArg, fromOpt, io, env = process.env) {
  // Absolute path: the command is run from the brief's Worktree path, not from where the lint ran.
  const briefPath = path.resolve(briefArg);
  let cfg;
  try {
    cfg = loadConfig({ tools: adapters.map((a) => a.id), roles: loadRoles(repo).map((r) => r.name), env });
  } catch (e) {
    io.err(`WARN ${e instanceof Error ? e.message : String(e)}`);
    return { configError: true };
  }
  (cfg.warnings ?? []).forEach((w) => io.err(`WARN ${w}`));
  if (!cfg.config?.routing || !Object.hasOwn(cfg.config.routing, role.name)) return null;
  const chain = routeChain(cfg.config, role.name);
  const from = fromOpt ?? sessionTool(adapters, env);
  if (!from) return { from: null, chain, brief: briefPath };
  if (chain[0] === from) return { from, chain, pick: from, skipped: [], brief: briefPath };
  let models = null;
  let modelsError = null;
  try {
    models = loadModels(repo, { shared: true, env, warn: (w) => io.err(`WARN ${w}`) });
  } catch (e) {
    modelsError = (e instanceof Error ? e.message : String(e)) || 'models could not be read';
    io.err(`WARN ${modelsError}`);
  }
  const bins = { binaries: cfg.config?.binaries ?? null, configFile: cfg.file };
  const choice = chooseTool(chain, {
    inSession: from,
    planOf: (id) => (modelsError === null ? dispatchPlan(adapters.find((a) => a.id === id), role, models, briefText, env, bins) : { error: modelsError }),
    quotaOf: (plan) => planQuota(plan, env),
  });
  choice.warnings.forEach((w) => io.err(`WARN ${w}`));
  return { from, chain, pick: choice.pick, skipped: choice.skipped, brief: briefPath };
}

const planQuota = (plan, env) => readQuota({ toolId: plan.toolId, model: plan.model, exe: plan.exe, env });
const TIER_NEXT = {
  Full: 'run the review panel (review/PROCEDURE.md in the setup checkout), staged 3+3, then the second reviewer (orchestration/wrap-up.md)',
  'Small-eligible': 'if those hold, run the Small review: the review panel with the scope words `code errors comments`, plus your own full diff read and a check of every acceptance criterion against the diff; otherwise run Full (review/PROCEDURE.md)',
  'Light-eligible': 'if those hold, run the Light review: a docs/comment review plus your own full diff read; otherwise run Full (review/PROCEDURE.md)',
};
const gateNext = (r) => {
  if (r.line.startsWith('GATE PASS')) return 'dispatch the refuter with this GATE PASS line under its Known';
  if (r.cannotStart) return 'the gate could not start the command, so the tree was not tested: fix the gate command (an executable, or --shell) and gate again';
  if (r.timedOut || r.signalled) return `the gate ${r.timedOut ? 'timed out' : `was stopped by ${r.signalled}`}, so it proves nothing about the code and its test process may still hold the tree: prove it is gone, then gate again (a longer --timeout) or tell the user; send it to the builder only when the log shows its tests hang`;
  if (r.shellNotFound) return 'the shell may not have found a command (POSIX exit 127, or cmd\'s "not recognized"): if the log shows the gate command itself missing, fix it and gate again; otherwise send this output to the same builder';
  if (/tree changed/.test(r.line)) return 'the test run itself changed the tree: find what wrote to it, and send that to the same builder before any refuter';
  return 'send this output to the same builder, not to a refuter';
};
const runFailure = ({ settingsFailed, startFailed, outcome, denied }) => {
  if (settingsFailed === 'read') return 'could not start (its own settings could not be read)';
  if (settingsFailed) return 'could not start (its run settings could not be written)';
  if (startFailed) return 'could not start';
  return outcome === 'quota' ? 'stopped on its quota' : `was denied ${denied.join(', ')}`;
};
// Only these failures leave the work for another tool to do: a timeout, a signal or any other failure may have a cause
// that the next tool meets too, or an agent that still holds the tree.
const canMoveOn = (ended) => ended.startFailed || ended.outcome === 'quota' || ended.outcome === 'denied';
const NAMED_FILES = 20;
const changedText = ({ files, refs }) => {
  const names = [...files.slice(0, NAMED_FILES), ...(files.length > NAMED_FILES ? [`${files.length - NAMED_FILES} more files`] : []), ...refs];
  return names.length ? `changing ${names.join(', ')}` : 'it may have changed files (the tree could not be compared)';
};
const sameTreeNext = (toolId, ended, tree) =>
  `${toolId} ${runFailure(ended)} after ${changedText(tree)}: do not start over; write a verify-and-finish brief (check what is there, then finish it) and dispatch it on this same tree`;
// Two writers in one tree lose work, so a process of the first run that is alive, or may be, stops the chain.
const stillRunningNext = (toolId, ended, running, tree) =>
  `${toolId} ${runFailure(ended)}${tree.changed ? ` after ${changedText(tree)}` : ''}, but ${running}: start nothing in this tree until you have proved they are not its processes or have ended; then check the tree, and ${tree.changed ? 'dispatch a verify-and-finish brief on it' : 'dispatch the same brief again'}`;
// The folder on the brief's own `Worktree:` line, or null; a line quoted with `>` or in a code fence is a carried report's.
function briefWorktree(briefText) {
  let fenced = false;
  for (const l of briefText.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*```/.test(l)) fenced = !fenced;
    const named = fenced ? null : /^\s*(?:[-*]\s+)?Worktree: `?(\S.*?)`? on `?[^\s`]+`? @ /.exec(l)?.[1];
    if (named) return nativePath(named);
  }
  return null;
}
// A headless run works in the folder it starts in, whatever the brief says. A network path is not looked up.
function wrongFolder(briefText, cwd) {
  const named = briefWorktree(briefText);
  if (!named || !path.isAbsolute(named) || /^[\\/]{2}/.test(named) || !fs.existsSync(named)) return null;
  const top = gitTop(cwd) ?? cwd;
  return realish(named) === realish(top) ? null : `the brief's Worktree is ${named}, but this run works in ${top}`;
}
// The loop's own dispatches retry only once the cause changed (rulebook, Test runs). Two procedures never retry: a
// routed review-* agent falls back in-session (review/PROCEDURE.md), and the second reviewer is recorded as not run
// (orchestration/wrap-up.md). A refuter dispatch may be the loop's refuter or the second reviewer, so its lines name both.
const dispatchNext = (code, role, { timedOut = false, signalled = null, startFailed = false, settingsFailed = null, binVar = 'ORC_TOOL_BIN_<TOOL>' } = {}) => {
  const isReview = /^review-/.test(role ?? '');
  const noRetry = isReview
    ? 'do not retry: run this role in-session and note `<role> ran in-session: <tool> failed (<reason>)` (review/PROCEDURE.md)'
    : null;
  const secondReview = role === 'refuter' ? '; if this was the second reviewer, do not retry: tell the user and record why it did not run (orchestration/wrap-up.md)' : '';
  if (code === 0 && !timedOut && !signalled) {
    if (role === 'refuter') return 'a verdict counts only from one line `VERDICT: ACCEPT` or `VERDICT: REWORK`: handle it as the build loop says (REWORK back to the same builder, SPEC VS INTENT back to your spec); for the second reviewer, record the verdict, or with none tell the user it did not run (orchestration/wrap-up.md)';
    if (role === 'builder') return 'read the report: with no STATUS line it is `no report (exited)`, not DONE, so neither gate nor refute; otherwise gate the tree (`orc gate`) before a refuter';
    if (isReview) return 'read the report; with no report in the expected format, run this role in-session and note `<role> ran in-session: <tool> failed (<reason>)` (review/PROCEDURE.md)';
    return 'read the report';
  }
  if (noRetry) return `the run ${timedOut ? 'timed out' : startFailed ? 'could not start' : signalled ? 'was stopped by a signal' : 'failed'}: ${noRetry}`;
  if (timedOut) return `the run timed out: it may have left changes or may still hold the tree, so check the tree before dispatching again; retry only once the cause changed (rulebook, Test runs)${secondReview}`;
  if (settingsFailed === 'read') return `the tool's own settings could not be read, so nothing started: fix the file named above, then dispatch again${secondReview}`;
  if (settingsFailed) return `the run settings could not be written, so nothing started: make the temp folder (TEMP or TMPDIR) writable, then dispatch again${secondReview}`;
  if (startFailed) return `the tool could not start: fix its executable (${binVar}, or binaries in config.json) before retrying${secondReview}`;
  if (signalled) return `the run was stopped by ${signalled}: it may still hold the tree, so prove it stopped and check the tree before dispatching again${secondReview}`;
  return `the run failed: retry only once its cause changed; the same failure twice goes to the user${secondReview}`;
};
const releaseNext = (version) =>
  `commit package.json and CHANGELOG.md on a branch and open a draft pull request titled "Release v${version}"; merging it to main makes the release workflow create the tag and the GitHub Release`;

// `ctx` is internal. For --all: {configBoard} (the board default from config.json) and {preflight} (a dry run that
// counts files in the way as a refusal). For tests of dispatch: {listProcesses}.
export async function main(argv, io = { out: console.log, err: console.error, stdin: () => fs.readFileSync(0) }, ctx = {}) {
  const fail = (msg) => {
    io.err(msg);
    return 1;
  };
  // `--version` is the version command only when it is the first argument (`metrics capture ... --version <v>` keeps its option).
  const normalized = argv[0] === '--version' ? ['version', ...argv.slice(1)] : argv;
  // `poll ... -- <command> [args...]` and `gate ... -- <command> [args...]`: everything after the first `--` is the
  // command's argv, never parsed as orc options (its own `--help` or `-h` included).
  const dashes = normalized.indexOf('--');
  const polled = dashes < 0 ? null : normalized.slice(dashes + 1);
  let opt;
  try {
    opt = args(dashes < 0 ? normalized : normalized.slice(0, dashes));
  } catch (e) {
    return fail(e.message);
  }
  const cmd = opt._[0];
  if (polled && cmd !== 'poll' && cmd !== 'gate') return fail('`--` applies to poll and gate only (poll --every <seconds> --until <regex> -- <command> [args...]; gate -- <command> [args...])');
  if (opt.help || opt._.includes('-h') || cmd === 'help') {
    const topic = cmd === 'help' || cmd === '-h' ? opt._.find((a, i) => i > 0 && a !== '-h') : cmd;
    if (!topic) {
      io.out(globalHelp());
      return 0;
    }
    const text = commandHelp(topic);
    if (!text) return fail(`unknown command ${topic}\n${USAGE}`);
    io.out(text);
    return 0;
  }
  const repo = path.resolve(opt.repo ?? DEFAULT_REPO);
  // sync is install --all under another name: the same code installs every tool in activeTools (a dry run without
  // --apply). It writes nothing into the checkout.
  if (cmd === 'sync') {
    if (opt.tool) return fail('sync installs every tool in activeTools; --tool does not apply (install --tool <id> installs one tool)');
    if (opt.all || opt['sprint-kit']) return fail('--all and --sprint-kit do not apply to sync (it installs every tool in activeTools)');
    let cfg;
    try {
      cfg = loadConfig({ tools: knownTools(repo), roles: loadRoles(repo).map((r) => r.name) });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    (cfg.warnings ?? []).forEach((w) => io.err(`WARN ${w}`));
    if (!cfg.config?.activeTools?.length) {
      const dropped = (cfg.warnings ?? []).some((w) => w.includes('so activeTools is dropped'));
      const why = dropped
        ? `no tool in activeTools of ${cfg.file} is known to this checkout`
        : `sync needs activeTools in ${cfg.file}${cfg.config ? '' : ' (the file does not exist)'}`;
      return fail(`${why}; to install one tool instead, run install --tool <id> [--home <dir>] --apply`);
    }
    const at = commandIndex(argv);
    return main([...argv.slice(0, at), 'install', ...argv.slice(at + 1), '--all'], io, { ...ctx, cfg });
  }
  const profiles = opt.profile ?? [];
  if (profiles.length && !['build', 'install', 'status'].includes(cmd)) return fail('--profile applies to build, install and status only');
  if ((opt['no-profile'] || opt['no-board']) && !['install', 'status'].includes(cmd)) return fail('--no-profile and --no-board apply to install and status only');
  const kitStack = opt.stack && cmd === 'install' && opt['sprint-kit'];
  if (((opt.stack && !kitStack) || (opt.from && cmd !== 'brief') || (opt.json && !['doctor', 'stack-check', 'quota'].includes(cmd))) && cmd !== 'standards') return fail('--stack, --from and --json apply to standards only (and --stack to install --sprint-kit, --from to brief, --json to doctor, stack-check and quota)');
  if (opt.family !== undefined && cmd !== 'models') return fail('--family applies to models only');
  if (opt.remove && cmd !== 'hooks') return fail('--remove applies to hooks only');
  if (opt.node && cmd !== 'hooks') return fail('--node applies to hooks only');
  if (opt.model !== undefined && !['dispatch', 'queue'].includes(cmd)) return fail('--model applies to dispatch and queue only');
  if (opt.tier !== undefined && cmd !== 'dispatch') return fail('--tier applies to dispatch only');
  if (opt.prefer !== undefined && cmd !== 'dispatch') return fail('--prefer applies to dispatch only');
  if (opt.via !== undefined && cmd !== 'dispatch') return fail('--via applies to dispatch only');
  if ((opt['new-worktree'] !== undefined || opt['keep-open']) && cmd !== 'dispatch') return fail('--new-worktree and --keep-open apply to dispatch --via orca only');
  if (opt.all && !['install', 'status'].includes(cmd)) return fail('--all applies to install and status only');
  if (opt.all && opt.tool) return fail('pass --all or --tool, not both');
  if (opt['sprint-kit'] && !['install', 'status'].includes(cmd)) return fail('--sprint-kit applies to install and status only (uninstall reads the kit from the manifest)');
  if (opt['sprint-kit'] && opt.tool !== 'claude-code') return fail('--sprint-kit is for --tool claude-code only');
  if (opt['sprint-kit'] && (opt.board || opt['board-repo'])) return fail('the sprint kit installs no board: drop --board and --board-repo');
  if (kitStack) {
    const unknown = opt.stack.filter((s) => !KNOWN_STACKS.includes(s));
    if (unknown.length) return fail(`unknown stack(s) ${unknown.join(', ')} for the sprint kit; known: ${KNOWN_STACKS.join(', ')}`);
  }
  const queueOnly = ['label', 'author', 'max', 'allow', 'state', 'issue'].filter((k) => opt[k] !== undefined);
  if (queueOnly.length && cmd !== 'queue') return fail(`${queueOnly.map((k) => `--${k}`).join(', ')} apply to queue only`);
  if (opt.until !== undefined && !['queue', 'poll', 'stats'].includes(cmd)) return fail('--until applies to queue and poll only (and to stats, as a date)');
  const statsOnly = ['metrics', 'reviews', 'since', 'include', 'exclude'].filter((k) => opt[k] !== undefined);
  if (statsOnly.length && cmd !== 'stats') return fail(`${statsOnly.map((k) => `--${k}`).join(', ')} apply to stats only`);
  if (opt.every !== undefined && cmd !== 'poll') return fail('--every applies to poll only');
  if (opt.date !== undefined && cmd !== 'release') return fail('--date applies to release only');
  if (opt['base-changelog'] !== undefined && (cmd !== 'release' || opt._[1] !== 'check')) return fail('--base-changelog applies to release check only');
  if (opt.shell !== undefined && cmd !== 'gate') return fail('--shell applies to gate only');
  if (opt.head !== undefined && cmd !== 'pr-size') return fail('--head applies to pr-size only');
  if (opt.sensitive !== undefined && !['pr-size', 'review-tier'].includes(cmd)) return fail('--sensitive applies to pr-size and review-tier only');
  if ((opt['max-words'] !== undefined || opt['max-bytes'] !== undefined || opt.ascii) && cmd !== 'text-check') return fail('--max-words, --max-bytes and --ascii apply to text-check only');
  const benchOnly = ['variant', 'models', 'runs', 'keep', 'keep-output'].filter((k) => opt[k] !== undefined);
  if (benchOnly.length && cmd !== 'bench') return fail(`${benchOnly.map((k) => `--${k}`).join(', ')} apply to bench only`);
  if (opt['budget-usd'] !== undefined && !['bench', 'queue'].includes(cmd)) return fail('--budget-usd applies to bench and queue only');
  if (opt['dry-run'] && cmd === 'queue') return fail('queue takes no --dry-run: queue run without --apply is the dry run');
  const automergeOnly = ['pr', 'refuter', 'method'].filter((k) => opt[k] !== undefined);
  if (automergeOnly.length && cmd !== 'automerge') return fail(`${automergeOnly.map((k) => `--${k}`).join(', ')} apply to automerge only`);
  if (opt['dry-run'] && cmd === 'automerge') return fail('automerge takes no --dry-run: automerge without --apply is the dry run');
  if (opt['no-profile'] && opt.profile) return fail('pass --profile or --no-profile, not both');
  if (opt['no-board'] && (opt.board || opt['board-repo'])) return fail('pass --board or --no-board, not both');
  try {
    loadProfiles(repo, profiles);
  } catch (e) {
    return fail(e.message);
  }

  // --all: the command once per config.activeTools entry, in order. Every refusal is checked for every tool first.
  if (opt.all) {
    let cfg = ctx.cfg;
    if (!cfg) {
      try {
        cfg = loadConfig({ tools: knownTools(repo), roles: loadRoles(repo).map((r) => r.name) });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
      (cfg.warnings ?? []).forEach((w) => io.err(`WARN ${w}`));
    }
    const tools = cfg.config?.activeTools ?? [];
    if (!tools.length) return fail(`--all needs activeTools in ${cfg.file}`);
    if (cmd === 'install' && !opt.home && !ctx.setupChecked) {
      const mismatch = setupCheckoutMismatch({ file: cfg.file, setupCheckout: cfg.config?.setupCheckout ?? null });
      if (mismatch) {
        if (opt.apply && !opt.force) return fail(`refused: ${mismatch}; pass --force to write from this checkout`);
        io.err(`WARN ${mismatch}`);
      }
    }
    const boardRule = boardDefault(cfg.config, cfg.file, isArtifactBoard);
    const configBoard = boardRule?.error ? null : boardRule;
    const refused = [];
    for (const t of tools) {
      if (artifactRefused(opt.board, t)) refused.push(`${t}: ${ARTIFACT_ONLY_CLAUDE}`);
      if (boardPairError(opt, t)) refused.push(`${t}: pass --board and --board-repo together, or neither (an artifact --board needs no --board-repo)`);
    }
    if (!refused.length && boardRule?.error) {
      const home = path.resolve(opt.home ?? os.homedir());
      const adapters = await loadAdapters(repo);
      const needed = tools.some((t) => {
        const adapter = adapters.find((a) => a.id === t);
        let manifest = null;
        try {
          manifest = loadManifest(home, adapter).manifest ?? null;
        } catch {
          manifest = null;
        }
        return usesConfigBoard(opt, manifest);
      });
      if (needed) return fail(boardRule.error);
    }
    const rest = argv.filter((a) => a !== '--all');
    // install --apply: a dry run of every tool first, so a refusal anywhere (an unsafe path, a file in the way, a bad
    // manifest, the config board on a tool that cannot use it) stops the run before any tool is written.
    if (!refused.length && cmd === 'install' && opt.apply) {
      for (const t of tools) {
        const errs = [];
        const quiet = { ...io, out: () => {}, err: (s) => errs.push(s) };
        let code;
        try {
          code = await main([...rest.filter((a) => a !== '--apply'), '--tool', t], quiet, { configBoard, preflight: true, setupChecked: true });
        } catch (e) {
          refused.push(`${t}: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
        // A non-zero dry run is a refusal even when it printed only WARN lines.
        const said = errs.filter((s) => !s.startsWith('WARN '));
        if (code) refused.push(...(said.length ? said : [`dry run exited ${code}`]).map((s) => `${t}: ${s}`));
      }
    } else if (!refused.length) {
      const home = path.resolve(opt.home ?? os.homedir());
      const adapters = await loadAdapters(repo);
      for (const t of tools) {
        const adapter = adapters.find((a) => a.id === t);
        let manifest = null;
        try {
          manifest = loadManifest(home, adapter).manifest ?? null;
        } catch {
          manifest = null;
        }
        const chosen = installOptions(opt, manifest, { ...io, out: () => {} }, configBoard, t);
        if (artifactRefused(chosen.board, t)) refused.push(`${t}: ${ARTIFACT_ONLY_CLAUDE}`);
      }
    }
    if (refused.length) {
      refused.forEach((r) => io.err(`refused: ${r}`));
      return fail(`nothing ${cmd === 'install' ? 'written' : 'compared'}: ${cmd} --all refused for ${[...new Set(refused.map((r) => r.split(':')[0]))].join(', ')}`);
    }
    // One tool's failure does not stop the rest; the last line names every tool that failed.
    let worst = 0;
    const failed = [];
    for (const t of tools) {
      io.out(`== ${t} ==`);
      let code;
      try {
        code = await main([...rest, '--tool', t], io, { configBoard, setupChecked: true });
      } catch (e) {
        io.err(`${t}: ${e instanceof Error ? e.message : String(e)}`);
        code = 1;
      }
      if (code) failed.push(`${t} (exit ${code})`);
      worst = Math.max(worst, code);
    }
    if (failed.length) io.err(`${cmd} --all: failed for ${failed.join(', ')}`);
    return worst;
  }

  if (cmd === 'build') {
    const outDir = path.resolve(repo, opt.out ?? 'dist');
    const results = await buildAll(repo, opt.tool ?? 'all', { profiles });
    let code = 0;
    for (const { adapter, files, errors, warnings, rulebook } of results) {
      warnings.forEach((w) => io.err(`WARN ${w}`));
      if (errors.length) {
        errors.forEach((e) => io.err(e));
        code = 1;
        continue;
      }
      for (const f of files) {
        const target = path.join(outDir, adapter.id, ...f.path.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, f.content);
        const room = rulebook?.path === f.path ? ` (headroom ${rulebook.headroom} of ${rulebook.limit})` : '';
        io.out(`${adapter.id}/${f.path} ${Buffer.byteLength(f.content)} bytes${room}`);
      }
      for (const g of adapter.gaps) io.out(`  gap: ${g}`);
    }
    return code;
  }

  if (cmd === 'check') {
    try {
      loadModels(repo);
    } catch (e) {
      return fail(`FAIL ${e.message}`);
    }
    const results = await buildAll(repo, 'all', { local: false });
    const problems = results.flatMap((r) => r.errors);
    // The same rulebooks with each profile added, one profile at a time: a rulebook edit can fit on its own and still
    // push a tool over its limit once a profile is installed.
    const withProfile = new Map();
    for (const name of profileNames(repo)) {
      for (const r of await buildAll(repo, 'all', { local: false, profiles: [name] })) {
        if (r.rulebook) withProfile.set(r.adapter.id, [...(withProfile.get(r.adapter.id) ?? []), { name, headroom: r.rulebook.headroom }]);
      }
    }
    for (const r of results) {
      r.warnings.forEach((w) => io.err(`WARN ${w}`));
      if (!r.rulebook) continue;
      const { notes, warnings } = profileHeadroom(r.adapter.id, r.rulebook.path, withProfile.get(r.adapter.id));
      warnings.forEach((w) => io.err(`WARN ${w}`));
      io.out(`${r.adapter.id}: ${r.rulebook.path} ${r.rulebook.size} bytes, headroom ${r.rulebook.headroom}${notes}`);
    }
    problems.push(...goldenProblems(repo, results));
    let pluginFiles = [];
    try {
      pluginFiles = await buildPluginFiles(repo);
      problems.push(...pluginProblems(repo, pluginFiles));
    } catch (e) {
      problems.push(e instanceof Error ? e.message : String(e));
    }
    problems.push(...validateArchive(path.join(repo, 'standards')));
    const pkgFile = path.join(repo, 'package.json');
    if (fs.existsSync(pkgFile)) {
      let pkgText = null;
      let pkg = null;
      let pkgErr = null;
      try {
        pkgText = fs.readFileSync(pkgFile, 'utf8');
        pkg = JSON.parse(pkgText.replace(/^\uFEFF/, ''));
      } catch (e) {
        pkgErr = e instanceof Error ? e.message : String(e);
      }
      if (pkgErr !== null) {
        problems.push(`${pkgFile} could not be read or parsed (${pkgErr})`);
      } else if (pkg && typeof pkg === 'object' && !Array.isArray(pkg) && Object.hasOwn(pkg, 'version')) {
        const changelogFile = path.join(repo, 'CHANGELOG.md');
        const changelogText = fs.existsSync(changelogFile) ? fs.readFileSync(changelogFile, 'utf8') : null;
        problems.push(...releaseProblems({ pkgText, changelogText }));
      }
    }
    if (problems.length) {
      problems.forEach((p) => io.err(`FAIL ${p}`));
      return 1;
    }
    io.out(`check ok: ${results.length} adapters, ${results.reduce((n, r) => n + r.files.length, 0)} files, ${pluginFiles.length} plugin files`);
    return 0;
  }

  if (cmd === 'golden') {
    const toolOpt = opt.tool ?? 'all';
    const withPlugin = toolOpt === 'all' || toolOpt === 'claude-code';
    let results;
    try {
      results = await buildGolden(repo, toolOpt);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    const errors = results.flatMap((r) => r.errors);
    if (errors.length) return fail(errors.join('\n'));
    let pluginFiles = [];
    if (withPlugin) {
      try {
        pluginFiles = await buildPluginFiles(repo);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
    const root = path.join(repo, 'tests', 'golden');
    const pluginDir = path.join(repo, ...PLUGIN_DIR.split('/'));
    const pluginPrefix = `${PLUGIN_DIR}/`;
    const metaDir = path.join(repo, '.claude-plugin');
    // The install containment check: tests, tests/golden, .claude-plugin, plugins, plugins/orc and every folder below must be real folders inside the repo.
    const outsideGolden = results.flatMap(({ adapter, files }) =>
      [path.join(root, adapter.id), ...files.map((f) => path.join(root, adapter.id, ...f.path.split('/')))].map((t) => escapes(repo, 'tests/golden', t)).filter(Boolean),
    );
    const outsidePlugin = [];
    if (withPlugin) {
      for (const top of ['.claude-plugin', 'plugins', PLUGIN_DIR]) {
        const why = escapes(repo, top, path.join(repo, ...top.split('/')));
        if (why) outsidePlugin.push(why);
      }
      for (const f of pluginFiles) {
        const top = f.path.startsWith(pluginPrefix) ? PLUGIN_DIR : '.claude-plugin';
        const why = escapes(repo, top, path.join(repo, ...f.path.split('/')));
        if (why) outsidePlugin.push(why);
      }
      if (!escapes(repo, PLUGIN_DIR, pluginDir) && fs.existsSync(pluginDir)) {
        for (const existing of walkFiles(pluginDir)) {
          const why = escapes(repo, PLUGIN_DIR, existing);
          if (why) outsidePlugin.push(why);
        }
      }
    }
    const outside = [...outsideGolden, ...outsidePlugin];
    if (outside.length) {
      [...new Set(outside)].forEach((u) => io.err(`refused: ${u}`));
      return fail(`nothing written: unsafe ${outsideGolden.length ? 'tests/golden' : 'plugin'} path(s)`);
    }
    // On a case-insensitive file system (win32, darwin) a golden that differs from the built name only by case is
    // the same file: it is renamed, never deleted. A folder that differs only by case is refused before any write.
    const onDiskOf = new Map(results.map(({ adapter }) => [adapter.id, new Map(walkFiles(path.join(root, adapter.id)).map((p) => [fileKey(p), p]))]));
    const onDiskPlugin = withPlugin ? new Map(walkFiles(pluginDir).map((p) => [fileKey(p), p])) : new Map();
    const onDiskMeta = withPlugin ? new Map(walkFiles(metaDir).map((p) => [fileKey(p), p])) : new Map();
    const badDirs = new Map();
    for (const { adapter, files } of results) {
      const dir = path.join(root, adapter.id);
      for (const f of files) {
        const target = path.join(dir, ...f.path.split('/'));
        const disk = onDiskOf.get(adapter.id).get(fileKey(target));
        if (!disk || path.dirname(disk) === path.dirname(target)) continue;
        const [have, want] = [disk, target].map((p) => path.relative(repo, path.dirname(p)).replace(/\\/g, '/'));
        badDirs.set(have, want);
      }
    }
    if (withPlugin) {
      for (const f of pluginFiles) {
        const target = path.join(repo, ...f.path.split('/'));
        const disk = (f.path.startsWith(pluginPrefix) ? onDiskPlugin : onDiskMeta).get(fileKey(target));
        if (!disk || path.dirname(disk) === path.dirname(target)) continue;
        const [have, want] = [disk, target].map((p) => path.relative(repo, path.dirname(p)).replace(/\\/g, '/'));
        badDirs.set(have, want);
      }
    }
    if (badDirs.size) {
      for (const [have, want] of badDirs) io.err(`refused: folder ${have} differs only by case from ${want}; rename it by hand`);
      return fail('nothing written: golden folder name(s) differ only by case');
    }
    for (const { adapter, files } of results) {
      const dir = path.join(root, adapter.id);
      const wanted = new Set();
      const onDisk = onDiskOf.get(adapter.id);
      for (const f of files) {
        const target = path.join(dir, ...f.path.split('/'));
        wanted.add(fileKey(target));
        const rel = `tests/golden/${adapter.id}/${f.path}`;
        const disk = onDisk.get(fileKey(target));
        if (disk && disk !== target) {
          const tmp = `${disk}.orc-rename-${process.pid}`;
          fs.renameSync(disk, tmp);
          fs.renameSync(tmp, target);
          io.out(`renamed tests/golden/${adapter.id}/${path.relative(dir, disk).replace(/\\/g, '/')} -> tests/golden/${adapter.id}/${f.path}`);
        }
        if (fs.existsSync(target) && read(target) === f.content) {
          io.out(`unchanged ${rel}`);
          continue;
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, f.content);
        io.out(`wrote ${rel}`);
      }
      for (const file of walkFiles(dir)) {
        if (wanted.has(fileKey(file))) continue;
        fs.rmSync(file);
        io.out(`deleted tests/golden/${adapter.id}/${path.relative(dir, file).replace(/\\/g, '/')}`);
      }
    }
    if (withPlugin) {
      const wantedPlugin = new Set();
      for (const f of pluginFiles) {
        const target = path.join(repo, ...f.path.split('/'));
        const underPlugin = f.path.startsWith(pluginPrefix);
        if (underPlugin) wantedPlugin.add(fileKey(target));
        const disk = (underPlugin ? onDiskPlugin : onDiskMeta).get(fileKey(target));
        if (disk && disk !== target) {
          const tmp = `${disk}.orc-rename-${process.pid}`;
          fs.renameSync(disk, tmp);
          fs.renameSync(tmp, target);
          io.out(`renamed ${path.relative(repo, disk).replace(/\\/g, '/')} -> ${f.path}`);
        }
        if (fs.existsSync(target) && samePluginContent(target, f.content)) {
          io.out(`unchanged ${f.path}`);
          continue;
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, f.content);
        io.out(`wrote ${f.path}`);
      }
      for (const file of walkFiles(pluginDir).sort()) {
        if (wantedPlugin.has(fileKey(file))) continue;
        fs.rmSync(file);
        io.out(`deleted ${PLUGIN_DIR}/${path.relative(pluginDir, file).replace(/\\/g, '/')}`);
      }
    }
    return 0;
  }

  if (cmd === 'install') {
    const toolId = opt.tool;
    if (!toolId || toolId === 'all') return fail('install needs --tool <id>');
    if (artifactRefused(opt.board, toolId)) return fail(ARTIFACT_ONLY_CLAUDE);
    if (boardPairError(opt, toolId)) return fail('pass --board and --board-repo together, or neither (an artifact --board needs no --board-repo)');
    const home = path.resolve(opt.home ?? os.homedir());
    const known = (await loadAdapters(repo)).find((a) => a.id === toolId);
    const early = known ? loadManifest(home, known) : {};
    if (early.error) return fail(`${early.error}; remove or fix the manifest by hand`);
    let configBoard = ctx.configBoard;
    let setupInfo = null;
    if (!Object.hasOwn(ctx, 'configBoard')) {
      const resolved = resolveConfigBoard(repo, opt, early.manifest, io);
      if (resolved.error) return fail(resolved.error);
      configBoard = resolved.configBoard;
      setupInfo = resolved.config ? { file: resolved.file, setupCheckout: resolved.config.setupCheckout ?? null } : readSetupCheckout();
    }
    if (!opt.home && !ctx.setupChecked) {
      const mismatch = setupCheckoutMismatch(setupInfo ?? readSetupCheckout());
      if (mismatch) {
        if (opt.apply && !opt.force) return fail(`refused: ${mismatch}; pass --force to write from this checkout`);
        io.err(`WARN ${mismatch}`);
      }
    }
    const chosen = installOptions(opt, early.manifest, io, configBoard, toolId);
    if (artifactRefused(chosen.board, toolId)) return fail(ARTIFACT_ONLY_CLAUDE);
    const kit = chosen.sprintKit;
    if (kit && (opt.board || opt['board-repo'])) return fail('the sprint kit installs no board: drop --board and --board-repo');
    // A kit over a full install would delete that install's hook scripts while its settings.json still runs them, and
    // its uninstall would remove the whole earlier install. (The reverse cannot happen: a recorded kit stays a kit.)
    if (kit && early.manifest && early.manifest.options?.sprintKit !== true) {
      return fail(
        `refused: ${early.file} records a full orc install, not a sprint kit; nothing written. The full install already has the roster agents and the hook scripts (hooks --node --apply wires the guard); a full install made before skill generation gets the sprint skill by running install --tool claude-code --apply again (delete a hand-copied skills/sprint/SKILL.md first, or install keeps it). ` +
          `To switch to a sprint kit, run uninstall --tool claude-code --home <dir> --apply first.`,
      );
    }
    const extraNotes = installNotes(chosen, toolId);
    if (!chosen.board && !kit && !chosen.artifactSkipped) io.err('WARN the board address is not set: pass --board <address> (with --board-repo <path> for a local board) so the rulebook names it');
    let stacks = chosen.stacks ?? [];
    if (kit && !chosen.stacks) {
      // Detection reads the current folder; the checkout itself (which has a package.json) is never the project.
      const cwd = path.resolve(io.cwd ? io.cwd() : process.cwd());
      const isCheckout = fs.existsSync(cwd) && fs.realpathSync.native(cwd) === fs.realpathSync.native(repo);
      stacks = isCheckout ? [] : detectStacks(cwd);
      if (isCheckout) io.out(`sprint kit: no stack detected (the current folder is the Orc-istration checkout); pass --stack ${KNOWN_STACKS.join('|')} for a permission preset`);
      else if (!stacks.length) io.out(`sprint kit: no stack detected in ${cwd}; no permission preset (pass --stack ${KNOWN_STACKS.join('|')})`);
      else io.out(`sprint kit: stack ${stacks.join(',')} (detected in ${cwd})`);
    } else if (kit) io.out(`sprint kit: stack ${stacks.join(',')}`);
    let built;
    try {
      [built] = await buildAll(repo, toolId, { shared: true, extraNotes, profiles: chosen.profiles, warn: (w) => io.err(`WARN ${w}`) });
    } catch (e) {
      return fail(e.message);
    }
    const { adapter, errors } = built;
    if (errors.length) return fail(errors.join('\n'));
    const installTargets = installFileList(repo, adapter, built.files, { sprintKit: kit });
    for (const c of adapter.conflicts ?? []) {
      const other = path.join(home, ...c.path.split('/'));
      if (!fs.existsSync(other) || !fs.statSync(other).isFile()) continue;
      if (isGenerated(read(other))) {
        io.err(`WARN ${other} is an orc-generated ${c.tool} rulebook in the same folder: ${c.warning}. Remove ${other} unless you also use ${c.tool}.`);
      } else {
        io.err(`WARN ${other} exists in the same folder (${c.tool} rulebook): ${c.handWrittenWarning ?? c.warning}. Review both files so their rules do not conflict.`);
      }
    }
    const when = stamp(io.now ? io.now() : new Date());
    const loaded = loadManifest(home, adapter);
    if (loaded.error) return fail(`${loaded.error}; remove or fix the manifest by hand`);
    const manifest = loaded.manifest;
    const recorded = manifest?.files ?? {};
    const root = adapter.home.root;
    // Every install target and every manifest path is checked on the real file system before anything is read or
    // written: a symlink or junction below the tool root refuses the whole install.
    const unsafe = [];
    for (const f of installTargets) {
      const why = escapes(home, root, path.join(home, ...f.path.split('/')));
      if (why) unsafe.push(why);
    }
    // Only the --all preflight checks the paths first: one tool's failure there would leave the others installed. A
    // single-tool install stops at the failure and records what it wrote, so uninstall undoes it.
    if (ctx.preflight) unsafe.push(...targetPathProblems(home, installTargets));
    for (const rel of Object.keys(recorded)) {
      const t = safeRel(home, rel, root);
      const why = escapes(home, root, t);
      if (why) unsafe.push(why);
      else if (fs.existsSync(t) && !fs.lstatSync(t).isFile()) unsafe.push(`${t} (in the manifest) is not a regular file`);
    }
    const priorKit = manifest?.kit;
    const settingsTarget = path.join(home, ...SETTINGS_REL.split('/'));
    if (kit) {
      const problem = kitRecordProblem(priorKit);
      if (problem) return fail(`${loaded.file}: ${problem}; remove or fix the manifest by hand`);
      unsafe.push(...kitPathProblems(home, root, priorKit));
    }
    if (unsafe.length) {
      unsafe.forEach((u) => io.err(`refused: ${u}`));
      return fail('nothing written: unsafe target path(s)');
    }
    // The kit's settings.json additions are planned before any write: an unreadable file refuses the whole install.
    let settingsPlan = null;
    if (kit) {
      let example;
      try {
        example = kitHookExample(repo);
      } catch (e) {
        return fail(`cannot read ${path.join(repo, 'adapters', 'claude-code', 'hooks.node.example.json')} (${e instanceof Error ? e.message : String(e)}); nothing written`);
      }
      // The guard.mjs the kit is about to write counts as on disk.
      const kitGuard = path.join(home, ...root.split('/'), ...KIT_HOOK_SCRIPTS[0].split('/'));
      const guardExists = (p) => fs.existsSync(p) || samePath(p, kitGuard);
      try {
        const current = readSettings(settingsTarget);
        // Every rule the kit added before (an earlier --stack) is put back when missing, as status asks for it.
        const kitAllow = [...new Set([...presetRules(stacks), ...(priorKit?.settings?.allow ?? []).filter((r) => typeof r === 'string')])];
        settingsPlan = { ...current, ...planKitSettings(current.settings, { example, allow: kitAllow, home, guardExists }) };
        for (const s of guardStatus(current.settings, { exists: guardExists }).stale) {
          io.err(`WARN ${settingsTarget}: the PreToolUse hook${s.matcher ? ` [${s.matcher}]` : ''} "${s.command}" runs ${s.script}, which is not on disk, so it guards nothing; left as it is (remove it by hand)`);
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const why = e instanceof SyntaxError ? `${settingsTarget} is not valid JSON (${msg})` : (msg.startsWith(settingsTarget) ? msg : `${settingsTarget}: ${msg}`).replace(/; nothing written$/, '');
        return fail(`refused: ${why}; nothing written (fix or move that file, then run again)`);
      }
    }
    // Plan every target first: one refused file refuses the whole install, so it is never half applied.
    const plan = installTargets.map((f) => {
        const target = path.join(home, ...f.path.split('/'));
        const exists = fs.existsSync(target);
        const current = exists ? read(target) : null;
        let state = !exists ? 'create' : current === normalizeEol(f.content) ? 'unchanged' : 'replace';
        if (state === 'replace') {
          const m = recorded[f.path];
          // In the manifest the hash decides: untouched since install replaces, edited by hand is refused. With no
          // manifest entry only rulebooks, TOML agents and generated skills and commands carry a marker; any other differing
          // file is hand-written.
          if (m && diskHash(target) !== m.sha256) state = 'REPLACE EDITED';
          else if (!m && !isOrcGenerated(current)) state = 'REPLACE HAND-WRITTEN';
          // A hook script, command or skill copied by hand before install shipped them is kept, so it never refuses the whole install.
          if (state === 'REPLACE HAND-WRITTEN' && f.handCopyLabel && !opt.force) state = 'KEEP';
          // On a borrowed machine the kit replaces the owner's own file after a backup, and uninstall puts it back.
          if (state === 'REPLACE HAND-WRITTEN' && kit) state = KIT_RESTORABLE;
        }
        return { f, target, exists, state };
      });
    const generated = new Set(plan.map((p) => p.f.path));
    const stale = Object.entries(recorded)
      .filter(([rel]) => !generated.has(rel))
      .map(([rel, m]) => {
        const target = safeRel(home, rel, adapter.home.root);
        if (!fs.existsSync(target)) return { rel, target, state: 'gone' };
        return { rel, target, m, state: diskHash(target) === m.sha256 ? 'delete' : 'keep' };
      });
    const refusedStates = ['REPLACE HAND-WRITTEN', 'REPLACE EDITED'];
    const blocked = opt.force ? [] : plan.filter((p) => refusedStates.includes(p.state));
    const kind = blocked.some((p) => p.state === 'REPLACE EDITED') ? 'hand-written or edited' : 'hand-written';
    if ((opt.apply || ctx.preflight) && blocked.length) {
      for (const p of blocked) {
        const why = p.state === 'REPLACE EDITED' ? 'edited since install' : 'hand-written';
        io.err(`refused (${why}; pass --force to replace it, with a backup): ${p.target}`);
      }
      return fail(`nothing written: ${blocked.length} ${kind} file(s) in the way`);
    }
    const next = {
      tool: adapter.id,
      version: 1,
      installedAt: new Date().toISOString(),
      options: { profiles: chosen.profiles, board: chosen.board, boardRepo: chosen.boardRepo, ...(chosen.noBoard ? { noBoard: true } : {}) },
      files: {},
      dirs: [...(manifest?.dirs ?? [])],
    };
    // The first backup of each file the kit replaced is the one uninstall restores; a re-install keeps it.
    const restore = { ...(priorKit?.restore ?? {}) };
    const copies = [...(priorKit?.copies ?? [])];
    const prior = priorKit?.settings ?? {};
    // The kit's settings record: the prior one until this run's settings.json write succeeds.
    let settingsRecord = priorKit?.settings;
    const withKit = (m) => ({ ...m, options: { ...m.options, sprintKit: true, stacks }, kit: { ...(settingsRecord ? { settings: settingsRecord } : {}), restore, copies } });
    try {
      for (const { f, target, exists, state } of plan) {
        if (state === 'KEEP') {
          io.out(`${opt.apply ? 'kept' : 'would keep'} (hand-copied ${f.handCopyLabel}, differs; --force replaces it, with a backup): ${target}`);
          continue;
        }
        // A file any install finds already in place, identical and in no manifest, is the owner's: not recorded, so
        // uninstall leaves it (#30).
        const ownerCopy = state === 'unchanged' && !recorded[f.path];
        if (opt.apply && state !== 'unchanged') {
          for (let d = path.dirname(target), rel = path.posix.dirname(f.path); !fs.existsSync(d); d = path.dirname(d), rel = path.posix.dirname(rel)) {
            if (safeRel(home, rel, adapter.home.root) && !next.dirs.includes(rel)) next.dirs.push(rel);
          }
          fs.mkdirSync(path.dirname(target), { recursive: true });
          if (exists) {
            const backup = backupPath(target, when);
            fs.copyFileSync(target, backup);
            const backupRel = f.path + backup.slice(target.length);
            // The owner's file gets a restore entry; a backup of the kit's own earlier copy is recorded as a copy.
            if (kit && !recorded[f.path] && !restore[f.path]) restore[f.path] = backupRel;
            else if (kit) copies.push(backupRel);
          }
          const bytes = Buffer.from(f.content, 'utf8');
          fs.writeFileSync(target, bytes);
          next.files[f.path] = { sha256: sha256(bytes) };
        } else if (opt.apply && !ownerCopy) next.files[f.path] = { sha256: diskHash(target) };
        const sep = refusedStates.includes(state) ? '' : ':';
        io.out(`${opt.apply ? 'applied' : 'would'} ${state}${sep} ${target}${ownerCopy ? ' (already there and in no orc manifest: not recorded, uninstall leaves it)' : ''}`);
      }
      for (const s of stale) {
        if (s.state === 'gone') continue;
        if (s.state === 'delete') {
          if (opt.apply) fs.rmSync(s.target);
          io.out(`${opt.apply ? 'deleted' : 'would delete'} (role removed): ${s.target}`);
        } else {
          if (opt.apply) next.files[s.rel] = { sha256: s.m.sha256 };
          io.out(`${opt.apply ? 'kept' : 'would keep'} (role removed, edited since install): ${s.target}`);
        }
      }
      if (kit) {
        const s = settingsPlan;
        for (const h of s.hooks) io.out(`${opt.apply ? 'added' : 'would add'} to settings.json ${h.event}${h.matcher ? ` [${h.matcher}]` : ''}: ${h.command}`);
        for (const r of s.allow) io.out(`${opt.apply ? 'added' : 'would add'} to settings.json permissions.allow: ${r}`);
        const changed = s.hooks.length + s.allow.length > 0;
        // One backup, before the kit's first change to the file; a file the kit created needs none.
        const firstChange = changed && s.original !== null && !prior.backup && !prior.fileCreated;
        let backupRel = prior.backup ?? null;
        if (!changed) io.out(`settings.json: nothing to add (${settingsTarget})`);
        else if (s.original !== null && formatLike(s.original, s.settings) !== s.original) {
          io.err(`WARN ${settingsTarget} is not in plain indented JSON layout; writing it re-indents the existing content (values and order unchanged)`);
        }
        if (changed && opt.apply) {
          let backup = null;
          if (firstChange) {
            backup = backupPath(settingsTarget, when);
            backupRel = SETTINGS_REL + backup.slice(settingsTarget.length);
          }
          writeSettings(settingsTarget, s.bom + formatLike(s.original, s.merged), backup);
          io.out(`${s.original === null ? 'created' : 'updated'} ${settingsTarget}${backup ? ` (backed up: ${backup})` : ''}`);
        } else if (changed) io.out(`would ${s.original === null ? 'create' : 'update'} ${settingsTarget}${firstChange ? ', after a backup' : ''}`);
        const uniq = (list, key) => [...new Map(list.map((x) => [key(x), x])).values()];
        settingsRecord = {
          fileCreated: Boolean(prior.fileCreated) || (changed && s.original === null),
          backup: backupRel,
          containers: uniq([...(prior.containers ?? []), ...s.containers], (c) => c),
          hooks: uniq([...(prior.hooks ?? []), ...s.hooks], (h) => JSON.stringify([h.event, h.matcher ?? null, h.command])),
          allow: uniq([...(prior.allow ?? []), ...s.allow], (r) => r),
        };
      }
    } catch (e) {
      if (!opt.apply) throw e;
      // An install stopped part way still leaves a manifest naming every file written so far (and, for a kit, each
      // owner file's backup), so uninstall can undo it; a kit's settings record is the new one only if settings.json
      // was written.
      const partial = { ...next, files: { ...recorded, ...next.files } };
      writeManifest(loaded.file, kit ? withKit(partial) : partial);
      return fail(`install stopped: ${e instanceof Error ? e.message : String(e)}; ${loaded.file} records what was written, so uninstall --apply undoes it`);
    }
    if (opt.apply) {
      try {
        writeManifest(loaded.file, kit ? withKit(next) : next);
      } catch (e) {
        return fail(`the files were written but not recorded: cannot write ${loaded.file} (${e instanceof Error ? e.message : String(e)}), so uninstall cannot undo this install`);
      }
    }
    if (adapter.installNote) io.out(adapter.installNote);
    if (!opt.apply) {
      io.out(`dry run for ${adapter.id}; add --apply to write`);
      if (blocked.length) io.out(`--apply would refuse: ${blocked.length} ${kind} file(s) in the way (use --force to replace them, with backups)`);
    }
    io.out(`${opt.apply ? 'Next' : 'After --apply, next'}: ${kit ? KIT_NEXT : STANDARDS_NEXT}`);
    return 0;
  }

  if (cmd === 'uninstall') {
    const toolId = opt.tool;
    if (!toolId || toolId === 'all') return fail('uninstall needs --tool <id>');
    const home = path.resolve(opt.home ?? os.homedir());
    const adapter = (await loadAdapters(repo)).find((a) => a.id === toolId);
    if (!adapter) return fail(`unknown tool ${toolId}`);
    if (!opt.home) {
      const mismatch = setupCheckoutMismatch(readSetupCheckout());
      if (mismatch) {
        if (opt.apply && !opt.force) return fail(`refused: ${mismatch}; pass --force to proceed from this checkout`);
        io.err(`WARN ${mismatch}`);
      }
    }
    // Antigravity: orc-guard lives in hooks.json, which no manifest records. It is removed when this uninstall deletes
    // the guard script it runs, and named otherwise; an unreadable hooks.json is a WARN and never blocks the uninstall.
    const hooksFile = path.join(home, '.gemini', 'config', 'hooks.json');
    const removeGuardCmd = `node tools/orc.mjs hooks --tool antigravity --home ${/\s/.test(home) ? `"${home}"` : home} --remove --apply`;
    const readGuardHook = () => {
      if (adapter.id !== 'antigravity' || !fs.existsSync(hooksFile)) return null;
      try {
        const read = readSettings(hooksFile);
        return Object.hasOwn(read.settings, ANTIGRAVITY_GUARD_KEY) ? read : null;
      } catch (e) {
        const why = e instanceof SyntaxError ? `not valid JSON: ${e.message}` : e instanceof Error ? e.message : String(e);
        io.err(`WARN cannot read ${hooksFile} (${why}); if it still has ${ANTIGRAVITY_GUARD_KEY}, fix the file and run ${removeGuardCmd}`);
        return null;
      }
    };
    const guardNote = () => io.out(`note: ${hooksFile} still has ${ANTIGRAVITY_GUARD_KEY}; run ${removeGuardCmd} to remove it`);
    const { manifest, file, error } = loadManifest(home, adapter);
    if (error) return fail(error);
    if (!manifest) {
      if (readGuardHook()) guardNote();
      return fail(`no install manifest at ${file}: remove ${adapter.id}'s files by hand`);
    }
    const when = stamp(io.now ? io.now() : new Date());
    // Validate every entry and build the whole plan before deleting anything.
    const root = adapter.home.root;
    const steps = [];
    const bad = [];
    for (const [rel, m] of Object.entries(manifest.files)) {
      const target = safeRel(home, rel, root);
      const why = escapes(home, root, target);
      if (why) {
        bad.push(why);
        continue;
      }
      if (!fs.existsSync(target)) continue;
      if (!fs.lstatSync(target).isFile()) {
        bad.push(`${target} (in the manifest) is not a regular file`);
        continue;
      }
      try {
        steps.push({ rel, sha: m.sha256, target, edited: diskHash(target) !== m.sha256 });
      } catch (e) {
        bad.push(`${target}: cannot read (${e.message})`);
      }
    }
    for (const rel of manifest.dirs) {
      const why = escapes(home, root, safeRel(home, rel, root));
      if (why) bad.push(why);
    }
    // A sprint kit: its settings.json entries are removed first (a failed write then leaves the home and the manifest
    // as they were), then the kit's files are deleted and the files it replaced are restored.
    const kitRec = manifest.kit;
    const settingsTarget = path.join(home, ...SETTINGS_REL.split('/'));
    let settingsStep = null;
    if (kitRec !== undefined) {
      const problem = kitRecordProblem(kitRec);
      if (problem) bad.push(`${file}: ${problem}`);
      else bad.push(...kitPathProblems(home, root, kitRec));
      const rec = kitRec?.settings;
      if (!problem && rec && ((rec.hooks ?? []).length || (rec.allow ?? []).length)) {
        try {
          settingsStep = planSettingsUndo(rec, settingsTarget, rec.backup ? safeRel(home, rec.backup, root) : null);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          bad.push(`${settingsTarget}: cannot remove the sprint kit's entries (${e instanceof SyntaxError ? `not valid JSON: ${msg}` : msg})`);
        }
      }
    }
    if (bad.length) {
      bad.forEach((b) => io.err(`refused: ${b}`));
      return fail('nothing deleted: the manifest names unsafe or invalid paths');
    }
    // Backups this run leaves behind, with why: listed at the end, so none is left unexplained.
    const left = new Map();
    if (settingsStep) {
      const s = settingsStep;
      const removing = !['restore-missing', 'none'].includes(s.action);
      for (const h of removing ? (s.rec.hooks ?? []) : []) io.out(`${opt.apply ? 'removed' : 'would remove'} from settings.json ${h.event}${h.matcher ? ` [${h.matcher}]` : ''}: ${h.command}`);
      for (const r of removing ? (s.rec.allow ?? []) : []) io.out(`${opt.apply ? 'removed' : 'would remove'} from settings.json permissions.allow: ${r}`);
      if (s.warn) io.err(`WARN ${s.warn}`);
      try {
        if (s.action === 'delete') {
          if (opt.apply) fs.rmSync(settingsTarget);
          io.out(`${opt.apply ? 'deleted' : 'would delete'} (created by the sprint kit, now empty): ${settingsTarget}`);
        } else if (s.action === 'restore' || s.action === 'restore-missing') {
          // The backup's bytes go back, layout and BOM included.
          if (opt.apply) fs.renameSync(s.backup, settingsTarget);
          io.out(`${opt.apply ? 'restored' : 'would restore'} ${settingsTarget} from ${s.backup}${s.action === 'restore-missing' ? ' (settings.json was gone)' : ''}`);
        } else if (s.action === 'write') {
          if (opt.apply) writeSettings(settingsTarget, s.bom + formatLike(s.original, s.cleaned));
          io.out(`${opt.apply ? 'updated' : 'would update'} ${settingsTarget} (${s.reason}, so only the kit's entries are removed)`);
          if (s.backup && fs.existsSync(s.backup)) left.set(s.backup, `the settings.json from before the kit, kept because ${s.reason}; compare, then delete it`);
        }
        // The settings step is done: drop it from the manifest, so a rerun after a later failure does not redo it.
        if (opt.apply) writeManifest(file, { ...manifest, kit: { ...kitRec, settings: undefined } });
      } catch (e) {
        return fail(`nothing deleted: ${settingsTarget}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const kept = {};
    const gone = new Set();
    for (const { rel, sha, target, edited } of steps) {
      if (edited && !opt.force) {
        kept[rel] = { sha256: sha };
        io.out(`${opt.apply ? 'kept' : 'would keep'} (edited since install; --force deletes it after a backup): ${target}`);
        continue;
      }
      if (opt.apply) {
        if (edited) {
          // Never over an existing backup: it may be the original a sprint kit restores next.
          const backup = backupPath(target, when);
          fs.copyFileSync(target, backup);
          left.set(backup, `a copy of the kit file ${target}, edited since install, made by this uninstall; safe to delete`);
        }
        fs.rmSync(target);
      }
      gone.add(rel);
      io.out(`${opt.apply ? 'deleted' : 'would delete'}${edited ? ' (edited, backed up)' : ''}: ${target}`);
    }
    const keptRestore = {};
    for (const [rel, backupRel] of Object.entries(kitRec?.restore ?? {})) {
      const target = safeRel(home, rel, root);
      const backup = safeRel(home, backupRel, root);
      if (kept[rel]) {
        keptRestore[rel] = backupRel;
        left.set(backup, `the original of ${target}, not restored because the installed file is kept; uninstall --apply --force restores it`);
        io.out(`${opt.apply ? 'not restored' : 'would not restore'} (the installed file is kept): ${target}; the original is ${backup}`);
      } else if (!fs.existsSync(backup)) io.err(`WARN cannot restore ${target}: its backup ${backup} is gone`);
      else if (fs.existsSync(target) && !gone.has(rel)) {
        left.set(backup, `the original of ${target}, not restored because ${target} exists`);
        io.err(`WARN not restored: ${target} exists; the original is ${backup}`);
      } else {
        if (opt.apply) fs.renameSync(backup, target);
        io.out(`${opt.apply ? 'restored' : 'would restore'} ${target} from ${backup}`);
      }
    }
    if (opt.apply && kitRec !== undefined) {
      // Every other .orc-backup- file beside a file the kit touched: a copy of a kit file a re-install made (recorded
      // in kit.copies) or not the kit's at all.
      const touched = [...Object.keys(manifest.files), ...Object.keys(kitRec?.restore ?? {}), SETTINGS_REL];
      const dirsSeen = new Set(touched.map((rel) => path.dirname(safeRel(home, rel, root))));
      for (const d of dirsSeen) {
        if (!fs.existsSync(d)) continue;
        for (const name of fs.readdirSync(d).filter((n) => n.includes('.orc-backup-')).sort()) {
          const p = path.join(d, name);
          if (left.has(p)) continue;
          const copy = (kitRec?.copies ?? []).some((rel) => samePath(safeRel(home, rel, root), p));
          left.set(p, copy ? 'a copy of a kit file, made when a re-install replaced it; safe to delete' : 'not made by this kit (it may be the owner\'s); left alone');
        }
      }
      for (const [p, why] of left) io.out(`left: ${p} (${why})`);
    }
    // Only when this uninstall undoes nothing at all: a kit's settings.json step or restores are work it does.
    if (!Object.keys(manifest.files).length && !settingsStep && !Object.keys(kitRec?.restore ?? {}).length) {
      io.out('nothing recorded to delete: files that were already in place at install are not in the manifest; delete them by hand if they are orc\'s');
    }
    if (opt.apply) {
      const keep = Object.keys(kept).length > 0;
      if (!keep) fs.rmSync(file);
      // Only directories install created, deepest first, and only when empty.
      for (const rel of [...manifest.dirs].sort((x, y) => y.length - x.length)) {
        const d = safeRel(home, rel, adapter.home.root);
        // A recorded directory something else has since replaced (a file) is left alone, not read.
        if (fs.existsSync(d) && fs.lstatSync(d).isDirectory() && !fs.readdirSync(d).length) {
          fs.rmdirSync(d);
          io.out(`removed empty directory: ${d}`);
        }
      }
      if (keep) {
        // The kept files stay listed, so `uninstall --apply --force` can still remove them.
        const dirs = manifest.dirs.filter((rel) => fs.existsSync(safeRel(home, rel, adapter.home.root)));
        const rest = { ...manifest, files: kept, dirs };
        if (kitRec !== undefined) rest.kit = { restore: keptRestore };
        writeManifest(file, rest);
        io.out(`kept manifest listing ${Object.keys(kept).length} kept file(s): ${file}`);
      } else io.out(`removed manifest: ${file}`);
    } else io.out(`dry run for ${adapter.id}; add --apply to delete`);
    const guardHook = readGuardHook();
    if (guardHook) {
      // Only an orc-guard that runs the guard script deleted above goes: it would run a missing file from now on.
      const guardRel = `${root}/tools/guard.mjs`;
      const script = antigravityGuardScript(guardHook.settings[ANTIGRAVITY_GUARD_KEY]).script;
      const scriptPath = !script ? null : /^~[\\/]/.test(script) ? path.join(home, script.slice(2)) : path.resolve(path.dirname(hooksFile), script);
      const unsafe = escapes(home, root, hooksFile);
      if (!gone.has(guardRel) || !scriptPath || !samePath(scriptPath, safeRel(home, guardRel, root)) || unsafe) guardNote();
      else {
        const layout = layoutWarning(hooksFile, guardHook);
        if (layout) io.err(layout);
        if (!opt.apply) io.out(`would remove ${ANTIGRAVITY_GUARD_KEY} from ${hooksFile} (it runs ${script}, which this uninstall deletes; other hooks are kept, with a backup)`);
        else {
          try {
            const backup = writeGuardRemoval(hooksFile, guardHook, when);
            io.out(`backed up: ${backup}`);
            io.out(`removed ${ANTIGRAVITY_GUARD_KEY} from ${hooksFile} (it ran ${script}, deleted above)`);
          } catch (e) {
            io.err(`WARN cannot remove ${ANTIGRAVITY_GUARD_KEY} from ${hooksFile} (${e instanceof Error ? e.message : String(e)}); run ${removeGuardCmd}`);
          }
        }
      }
    }
    return 0;
  }

  if (cmd === 'status') {
    const toolId = opt.tool;
    if (!toolId || toolId === 'all') return fail('status needs --tool <id>');
    if (artifactRefused(opt.board, toolId)) return fail(ARTIFACT_ONLY_CLAUDE);
    if (boardPairError(opt, toolId)) return fail('pass --board and --board-repo together, or neither (an artifact --board needs no --board-repo)');
    const home = path.resolve(opt.home ?? os.homedir());
    const r = await compareInstall(repo, home, toolId, opt, io, Object.hasOwn(ctx, 'configBoard') ? ctx.configBoard : undefined);
    if (r.error) return fail(r.error);
    const { adapter, clean } = r;
    io.out(clean ? `status ${adapter.id}: all same` : `status ${adapter.id}: out of date (install --apply updates it)`);
    return clean ? 0 : 1;
  }

  if (cmd === 'models') {
    if (opt.tool !== 'antigravity' || !opt['from-stdin']) return fail('usage: models --tool antigravity --from-stdin [--family <name>]');
    const { fragment, error, readable } = parseAgyModels(decodeText(io.stdin()), opt.family);
    if (error) return fail(readable ? error : `${error}; paste the output of "agy models"`);
    io.out(JSON.stringify(fragment, null, 2));
    return 0;
  }

  // Writes `text` to --out, or prints it.
  const emit = (text) => {
    if (opt.out) {
      if (fs.existsSync(path.resolve(opt.out)) && !opt.force) throw new Error(`refusing to overwrite ${path.resolve(opt.out)}; pass --force to replace it`);
      fs.writeFileSync(path.resolve(opt.out), text);
      io.out(`wrote ${path.resolve(opt.out)}`);
    } else io.out(text.replace(/\n$/, ''));
  };
  const marchingOrders = () => parseMarchingOrders(read(path.join(repo, 'core', 'AGENTS.md')));
  const knownRole = (name) => {
    const roles = loadRoles(repo);
    const role = roles.find((r) => r.name === name);
    if (!role) throw new Error(`unknown role ${name}; known: ${roles.map((r) => r.name).join(', ')}`);
    return role;
  };

  if (cmd === 'brief') {
    const sub = opt._[1];
    try {
      const role = opt.role ? knownRole(opt.role) : null;
      if (sub === 'new' && opt._.length === 2) {
        if (opt.from) return fail('--from applies to brief lint only');
        emit(briefTemplate(marchingOrders(), opt.role));
        return 0;
      }
      if (sub === 'lint' && opt._.length === 3) {
        if (opt.from && opt.from.length > 1) return fail('pass --from once');
        const fromOpt = opt.from?.[0];
        let adapters = null;
        if (fromOpt) {
          adapters = await loadAdapters(repo);
          if (!adapters.some((a) => a.id === fromOpt)) return fail(`unknown tool ${fromOpt}`);
        }
        const briefText = read(path.resolve(opt._[2]));
        const problems = lintBrief(briefText, marchingOrders(), opt.role);
        problems.forEach((p) => io.err(p));
        if (!problems.length) io.out(`brief ok: ${opt._[2]}`);
        const routing = !problems.length && role
          ? briefRouting(repo, adapters ?? await loadAdapters(repo), role, briefText, opt._[2], fromOpt, io)
          : null;
        io.err(`next: ${briefNext(problems.length, opt.role, routing)}`);
        return problems.length ? 1 : 0;
      }
    } catch (e) {
      return fail(e.message);
    }
    return fail('usage: brief new [--role <name>] [--out <file>] | brief lint <file> [--role <name>] [--from <tool id>]');
  }

  if (cmd === 'review-tier') {
    const base = opt.base ?? 'origin/main';
    try {
      const { tier, reason, warning } = reviewTier(path.resolve(opt['repo-dir'] ?? process.cwd()), base, opt.sensitive);
      if (warning) io.err(`WARN ${warning}`);
      io.out(`${tier}: ${reason}`);
      if (tier === 'Light-eligible') {
        io.out("Light also needs a refuter ACCEPT after mutation checks, with the repo's test conventions as its checklist (orchestration/wrap-up.md step 3; not computable here).");
      }
      if (tier === 'Small-eligible') io.out('Small also needs a refuter ACCEPT after mutation checks and no money, security or data-schema change that the paths do not show (not computable here).');
      io.err(`next: ${TIER_NEXT[tier]}`);
      return 0;
    } catch (e) {
      return fail(e.message);
    }
  }

  if (cmd === 'automerge') {
    if (opt._.length !== 1 || opt.pr === undefined || opt.refuter === undefined) return fail(AUTOMERGE_USAGE);
    if (!/^[1-9]\d*$/.test(opt.pr) || !Number.isSafeInteger(Number(opt.pr))) {
      return fail(`automerge: --pr must be a positive integer, got ${opt.pr}`);
    }
    const method = opt.method ?? 'merge';
    if (!AUTOMERGE_METHODS.includes(method)) {
      return fail(`automerge: --method must be ${AUTOMERGE_METHODS.join(', ')}, got ${method}`);
    }
    const refuter = typeof opt.refuter === 'string' ? sanitizeRefuter(opt.refuter) : '';
    if (!refuter) {
      return fail('automerge: --refuter must not be empty');
    }
    const settleMs = parseSettleMs(process.env);
    if (Number.isNaN(settleMs)) {
      return fail(`automerge: ORC_AUTOMERGE_SETTLE_MS must be a whole number from 0 to ${MAX_SETTLE_MS}, got ${process.env.ORC_AUTOMERGE_SETTLE_MS}`);
    }
    let cfg;
    try {
      cfg = loadConfig({ tools: knownTools(repo), roles: loadRoles(repo).map((r) => r.name) });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    (cfg.warnings ?? []).forEach((w) => io.err(`WARN ${w}`));
    const r = await runAutomerge({
      pr: Number(opt.pr),
      refuter,
      base: opt.base ?? 'origin/main',
      repoDir: path.resolve(opt['repo-dir'] ?? process.cwd()),
      method,
      apply: Boolean(opt.apply),
      cfg,
      settleMs,
      now: () => isoNow(io.now ? io.now() : new Date()),
    });
    io.out(r.line);
    io.err(`next: ${r.next}`);
    return r.code;
  }

  if (cmd === 'stack-check') {
    if (opt._.length !== 1) return fail(STACKCHECK_USAGE);
    const r = runStackCheck({
      repoDir: path.resolve(opt['repo-dir'] ?? process.cwd()),
      base: opt.base ?? null,
      env: process.env,
      runGh: io.runGh ?? null,
    });
    if (r.code === 2) {
      io.err(r.err);
      return 2;
    }
    if (opt.json) {
      io.out(JSON.stringify(r.problems, null, 2));
    } else if (!r.problems.length) {
      io.out('stack-check: no stacked pull requests');
    } else {
      for (const p of r.problems) io.out(formatProblem(p));
    }
    if (r.truncated) io.err(`WARN stack-check read only the newest ${PR_LIST_LIMIT} pull requests; an older base pull request is not seen`);
    io.err(`next: ${r.truncated && !r.problems.length ? 'the list was cut, so this is not a clean result: check the base pull request of each open stacked pull request by hand' : stackCheckNext(r.problems, r.defaultBranch)}`);
    return r.code;
  }

  if (cmd === 'pr-size') {
    if (!opt.base || !opt.head || opt._.length !== 1) return fail('usage: pr-size --base <ref> --head <ref> [--sensitive <regex>] [--repo-dir <dir>]');
    try {
      prSize(path.resolve(opt['repo-dir'] ?? process.cwd()), opt.base, opt.head, opt.sensitive).forEach((l) => io.out(l));
      return 0;
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  }

  if (cmd === 'text-check') {
    const usage = 'usage: text-check <file> [--max-words <n>] [--max-bytes <n>] [--ascii]';
    if (opt._.length !== 2) return fail(usage);
    const limit = (key) => {
      if (opt[key] === undefined) return undefined;
      if (!/^\d+$/.test(opt[key])) throw new Error(`--${key} needs a whole number, got ${opt[key]}`);
      return Number(opt[key]);
    };
    let checked;
    try {
      const file = path.resolve(opt._[1]);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return fail(`text-check: no file at ${file}`);
      checked = textCheck(fs.readFileSync(file), { maxWords: limit('max-words'), maxBytes: limit('max-bytes'), ascii: Boolean(opt.ascii) });
    } catch (e) {
      return fail(`text-check: ${e instanceof Error ? e.message : String(e)}`);
    }
    checked.out.forEach((l) => io.out(l));
    return checked.problems.length ? fail(`text-check: ${checked.problems.join('; ')}`) : 0;
  }

  if (cmd === 'poll') {
    const usage = 'usage: poll --every <seconds> --until <regex> [--timeout <seconds>] -- <command> [args...]';
    if (!polled?.length || opt._.length !== 1 || opt.every === undefined || opt.until === undefined) return fail(usage);
    const every = /^\d+$/.test(opt.every) ? Number(opt.every) : NaN;
    if (!(every >= 1 && every <= 3600)) return fail(`--every needs a whole number of seconds from 1 to 3600, got ${opt.every}`);
    const timeoutSec = parseTimeout(opt.timeout);
    if (Number.isNaN(timeoutSec)) return fail(TIMEOUT_USAGE(opt.timeout));
    let until;
    try {
      until = new RegExp(opt.until);
    } catch (e) {
      return fail(`--until is not a valid regular expression: ${e instanceof Error ? e.message : String(e)}`);
    }
    const r = await pollUntil({ argv: polled, everyMs: every * 1000, until, timeoutMs: timeoutSec * 1000, log: io.err });
    if (r.out !== undefined) io.out(r.out);
    if (r.err) io.err(r.err);
    return r.code;
  }

  // gate's usage errors exit 2, not 1, so they cannot pass for a FAIL; a FAIL exits with the command's own code.
  if (cmd === 'gate') {
    const usage = 'usage: gate [--dir <dir>] [--out <file>] [--timeout <seconds>] (-- <command> [args...] | --shell "<command line>")';
    const bad = (msg) => {
      io.err(msg);
      return 2;
    };
    if (opt._.length !== 1 || Boolean(polled) === (opt.shell !== undefined) || (polled && !polled.length)) return bad(usage);
    const timeoutSec = parseTimeout(opt.timeout);
    if (Number.isNaN(timeoutSec)) return bad(TIMEOUT_USAGE(opt.timeout));
    let r;
    try {
      r = await runGate({ argv: polled, shellLine: opt.shell ?? null, dir: path.resolve(opt.dir ?? '.'), out: opt.out, timeoutSec, iso: isoNow, err: io.err });
    } catch (e) {
      return fail(`gate: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (r.line) io.out(r.line);
    if (r.err) io.err(r.err);
    if (r.line) io.err(`next: ${gateNext(r)}`);
    return r.code;
  }

  if (cmd === 'now') {
    if (opt._.length !== 1) return fail('usage: now');
    io.out(isoNow());
    return 0;
  }

  if (cmd === 'costlog' && opt._[1] === 'check') {
    if (opt._.length !== 3) return fail('usage: costlog check <file>');
    try {
      const problems = checkCostLog(read(path.resolve(opt._[2])));
      problems.forEach((p) => io.err(p));
      if (!problems.length) io.out(`cost log ok: ${opt._[2]}`);
      return problems.length ? 1 : 0;
    } catch (e) {
      return fail(e.message);
    }
  }

  if (cmd === 'costlog') {
    if (!opt.session) return fail('costlog needs --session <id>');
    const viaCli = Boolean(opt.board || opt['board-repo']);
    if (Boolean(opt['board-export']) === viaCli) return fail('pass --board-export <file>, or --board <http://localhost:port> --board-repo <dir>');
    if (viaCli && (!opt.board || !opt['board-repo'])) return fail('pass --board and --board-repo together');
    try {
      const data = readBoardExport({
        file: opt['board-export'] && path.resolve(opt['board-export']),
        board: opt.board,
        boardRepo: opt['board-repo'] && path.resolve(opt['board-repo']),
      });
      // Usage comes from the transcript of the Claude Code session running this, or the one --transcript names, and from
      // the dispatch ledger, which is read on every tool.
      let transcript = opt.transcript ? path.resolve(opt.transcript) : null;
      if (!transcript && process.env.CLAUDE_CODE_SESSION_ID) {
        try {
          transcript = findTranscript(process.env.CLAUDE_CODE_SESSION_ID);
        } catch (e) {
          io.err(`WARN costlog: only the dispatch ledger was read (${e.message})`);
        }
      }
      const found = taskUsage(transcript, sessionWindow(data, opt.session));
      found.warnings.forEach((w) => io.err(`WARN costlog: ${w}`));
      const usage = transcript || found.rows.length || found.unplaced.length ? found : null;
      emit(costlog(data, opt.session, usage));
      return 0;
    } catch (e) {
      return fail(e.message);
    }
  }

  if (cmd === 'calibration') {
    const min = opt['min-precision'] === undefined ? DEFAULT_MIN_PRECISION : Number(opt['min-precision']);
    if (!(min >= 0 && min <= 1)) return fail(`calibration: --min-precision must be a number from 0 to 1, got ${opt['min-precision']}`);
    try {
      const logs = orcDir(process.cwd(), 'reviews', opt.logs);
      emit(calibrationReport(logs, min));
      return 0;
    } catch (e) {
      return fail(e.message);
    }
  }

  if (cmd === 'stats') {
    if (opt._.length !== 1) return fail('usage: stats [--logs <dir>] [--board-export <file> | --board <url>] [--metrics <dir>] [--reviews <dir>] [--since <yyyy-mm-dd>] [--until <yyyy-mm-dd>] [--include <regex>] [--exclude <regex>] [--out <file>] [--force]');
    for (const k of ['since', 'until']) if (opt[k] !== undefined && !isValidDate(opt[k])) return fail(`stats: invalid --${k} "${opt[k]}"; expected YYYY-MM-DD`);
    if (opt.since && opt.until && opt.since > opt.until) return fail('stats: --since is after --until');
    if (opt['board-export'] && opt.board) return fail('stats: pass --board-export or --board, not both');
    if (opt['board-repo']) return fail('stats: --board-repo does not apply (the board repo comes from board.repo in config.json)');
    // The board: --board-export, else --board or config.json's board.url, exported through config.json's board.repo.
    const statsBoard = () => {
      if (opt['board-export']) return { file: path.resolve(opt['board-export']) };
      let rule = null;
      try {
        const cfg = loadConfig({ tools: knownTools(repo), roles: loadRoles(repo).map((r) => r.name) });
        rule = boardDefault(cfg.config, cfg.file, isArtifactBoard);
      } catch {
        return { skip: 'no --board-export, and config.json could not be read' };
      }
      const board = opt.board ?? rule?.board;
      if (!board && !rule?.error) return { skip: 'no --board-export, and no board in config.json' };
      if (board && isArtifactBoard(board)) return { skip: 'an artifact board cannot be exported here; pass --board-export <file>' };
      if (!rule?.boardRepo) return { skip: 'no board.repo in config.json to export the board with; pass --board-export <file>' };
      return { board, boardRepo: rule.boardRepo };
    };
    try {
      const sources = {
        logs: path.resolve(opt.logs ?? path.join(orcHome(), 'log')),
        board: statsBoard(),
        metrics: orcDir(process.cwd(), 'metrics', opt.metrics),
        reviews: orcDir(process.cwd(), 'reviews', opt.reviews),
      };
      emit(statsReport(sources, { include: opt.include, exclude: opt.exclude, since: opt.since, until: opt.until }));
      return 0;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return fail(msg.startsWith('stats:') ? msg : `stats: ${msg}`);
    }
  }

  if (cmd === 'corpus') {
    const sub = opt._[1];
    const root = path.join(repo, 'tests', 'fixtures', 'corpus');
    try {
      if (sub === 'list' && opt._.length === 2 && !opt.case && !opt.report) {
        const warnings = [];
        const cases = listCases(root, warnings);
        for (const w of warnings) io.err(`WARN ${w}`);
        io.out(cases.map((c) => `${c.id}  [${c.lanes.join(', ')}]  ${c.title}`).join('\n'));
        return 0;
      }
      if (sub === 'score' && opt._.length === 2) {
        if (!opt.case || !opt.report) return fail('corpus: score needs --case <id> and --report <file>');
        // --case may repeat (bench takes several); corpus score keeps the last one, as before.
        const { text, missed } = scoreReport(root, opt.case.at(-1), path.resolve(opt.report));
        io.out(text.replace(/\n$/, ''));
        return missed ? 1 : 0;
      }
    } catch (e) {
      return fail(e.message);
    }
    return fail('usage: corpus list | corpus score --case <id> --report <file>');
  }

  if (cmd === 'bench') {
    const sub = opt._[1];
    const root = path.join(repo, 'tests', 'fixtures', 'bench');
    try {
      if (sub === 'list' && opt._.length === 2) {
        const warnings = [];
        const cases = listBenchCases(root, warnings);
        for (const w of warnings) io.err(`WARN ${w}`);
        io.out(cases.map((c) => `${c.id}  ${c.kind || '?'}  ${c.title}`).join('\n'));
        return 0;
      }
      if (sub === 'run' && opt._.length === 2) {
        const toolId = opt.tool ?? 'claude-code';
        const adapters = await loadAdapters(repo);
        const adapter = adapters.find((a) => a.id === toolId);
        if (toolId !== 'claude-code' || !adapter) return fail(`bench: no bench recipe for ${toolId} (bench runs Claude Code only)`);
        const roles = loadRoles(repo);
        let cfg;
        try {
          cfg = loadConfig({ tools: adapters.map((a) => a.id), roles: roles.map((r) => r.name) });
        } catch (e) {
          io.err(`WARN ${e instanceof Error ? e.message : String(e)} (bench run goes on without its binaries)`);
          cfg = { file: configFile(), config: null };
        }
        (cfg.warnings ?? []).forEach((w) => io.err(`WARN ${w}`));
        const models = loadModels(repo, { local: false, extra: opt.models ? path.resolve(opt.models) : null });
        return await runBench({ repo, root, adapter, roles, models, opt, cwd: io.cwd ? io.cwd() : process.cwd(), binaries: cfg.config?.binaries ?? null, configFile: cfg.file }, io);
      }
      if (sub === 'report' && opt._.length === 2) {
        const dir = orcDir(process.cwd(), 'bench', opt.dir);
        const { results, skipped } = loadBenchResults(dir);
        emit(benchReport(results, skipped));
        return 0;
      }
    } catch (e) {
      return fail(e.message.startsWith('bench:') ? e.message : `bench: ${e.message}`);
    }
    return fail(BENCH_USAGE);
  }

  if (cmd === 'queue') {
    const sub = opt._[1];
    if (!['list', 'run'].includes(sub) || opt._.length !== 2) return fail(QUEUE_USAGE);
    try {
      let cfg = { file: configFile(), config: null };
      if (sub === 'run') {
        try {
          cfg = loadConfig({ tools: knownTools(repo), roles: loadRoles(repo).map((r) => r.name) });
        } catch (e) {
          io.err(`WARN ${e instanceof Error ? e.message : String(e)} (queue run goes on without its binaries)`);
        }
        (cfg.warnings ?? []).forEach((w) => io.err(`WARN ${w}`));
      }
      const models = loadModels(repo, { shared: true, warn: (w) => io.err(`WARN ${w}`) });
      return await runQueue({ sub, models, opt, cwd: io.cwd ? io.cwd() : process.cwd(), binaries: cfg.config?.binaries ?? null, configFile: cfg.file }, io);
    } catch (e) {
      return fail(e.message.startsWith('queue:') ? e.message : `queue: ${e.message}`);
    }
  }

  if (cmd === 'metrics') {
    const sub = opt._[1];
    try {
      if (sub === 'capture' && opt._.length === 2) {
        if (opt.mode && !['lite', 'full'].includes(opt.mode)) return fail(`metrics: --mode must be lite or full, got ${opt.mode}`);
        const captured = capture({
          cwd: process.cwd(),
          workflow: opt.workflow,
          session: opt.session ?? process.env.CLAUDE_CODE_SESSION_ID,
          transcript: opt.transcript,
          log: opt.log,
          mode: opt.mode,
          version: opt.version,
          out: opt.out,
          inClaudeCode: Boolean(process.env.CLAUDECODE),
        });
        if (captured.skipped) {
          io.out(captured.skipped);
          return 0;
        }
        const { report, file, warnings } = captured;
        warnings.forEach((w) => io.err(`WARN ${w}`));
        const json = JSON.stringify(report, null, 2);
        if (opt.print) {
          io.out(json);
          return 0;
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${json}\n`);
        io.out(file);
        return 0;
      }
      if (sub === 'report' && opt._.length === 2) {
        const prices = opt.prices ? JSON.parse(read(path.resolve(opt.prices))) : DEFAULT_PRICES;
        const dir = orcDir(process.cwd(), 'metrics', opt.dir);
        emit(metricsReport(loadRuns(dir), prices));
        return 0;
      }
    } catch (e) {
      return fail(e.message.startsWith('metrics:') ? e.message : `metrics: ${e.message}`);
    }
    return fail('usage: metrics capture --workflow <name> [--session <id> | --transcript <path>] [--log <run log>] [--mode lite|full] [--version <v>] [--out <dir>] [--print] | metrics report [--dir <dir>] [--prices <file>] [--out <file>] [--force]');
  }

  if (cmd === 'dispatch') {
    if (opt.via !== undefined && opt.via !== 'orca') return fail(`unknown --via backend ${opt.via}; supported: orca`);
    const viaOrca = opt.via === 'orca';
    if (!viaOrca && (opt['new-worktree'] !== undefined || opt['keep-open'])) {
      return fail('--new-worktree and --keep-open apply to dispatch --via orca only');
    }
    if (!opt.role || !opt.brief) {
      return fail('usage: dispatch [--tool <id> | --prefer <id>] --role <name> --brief <file> [--model <slug> | --tier <low|mid|high>] [--via orca [--new-worktree <name>] [--keep-open]] [--dry-run] [--timeout <seconds>] [--no-lint]');
    }
    if (viaOrca && opt.timeout !== undefined) {
      return fail(`--timeout does not apply with --via orca: the worker is not a child process; stop it with ${orcaDisplayCommand(process.env)} orchestration worker-stop --dispatch <id>`);
    }
    const timeoutSec = parseTimeout(opt.timeout);
    if (Number.isNaN(timeoutSec)) return fail(TIMEOUT_USAGE(opt.timeout));
    let plan;
    let briefText;
    let role;
    let chain;
    let planOf;
    let inSession;
    try {
      if (opt.tier !== undefined && !['low', 'mid', 'high'].includes(opt.tier)) return fail(`--tier must be low, mid or high, got ${opt.tier}`);
      if (opt.tier && opt.model) return fail('pass --tier or --model, not both');
      const known = knownRole(opt.role);
      role = opt.tier ? { ...known, tier: opt.tier } : known;
      if (viaOrca && role.name !== 'builder') return fail('dispatch --via orca runs the builder role only (issue 64)');
      const adapters = await loadAdapters(repo);
      // A Claude Code session dispatches its own roles: a headless Claude Code run cannot get its edits approved. Only an
      // explicit --tool claude-code starts one from inside a session.
      inSession = opt.tool ? null : sessionTool(adapters);
      if (opt.tool && opt.prefer) return fail('pass --tool or --prefer, not both (--tool has no fallback)');
      if (opt.tool) {
        const adapter = adapters.find((a) => a.id === opt.tool);
        if (!adapter) return fail(`unknown tool ${opt.tool}`);
        if (viaOrca) {
          if (!adapter.orcaAgent) return fail(`no Orca agent id for ${adapter.id}`);
        } else if (typeof adapter.headless !== 'function') {
          return fail(`no headless recipe for ${adapter.id}`);
        }
      }
      if (opt.prefer && !adapters.some((a) => a.id === opt.prefer)) return fail(`unknown tool ${opt.prefer}`);
      // With --tool only `binaries` is used, so a config.json still invalid after its unknown entries are skipped is
      // one WARN and the run goes on without it; routing and --prefer need it and fail.
      let cfg;
      try {
        cfg = loadConfig({ tools: adapters.map((a) => a.id), roles: loadRoles(repo).map((r) => r.name) });
      } catch (e) {
        if (!opt.tool) throw e;
        io.err(`WARN ${e instanceof Error ? e.message : String(e)} (dispatch --tool goes on without its binaries)`);
        cfg = { file: configFile(), config: null };
      }
      (cfg.warnings ?? []).forEach((w) => io.err(`WARN ${w}`));
      // An explicit --tool is the whole chain (no fallback); otherwise the role's routing entry, then the fallback,
      // with --prefer moved to the front.
      chain = opt.tool ? [opt.tool] : [...new Set([...(opt.prefer ? [opt.prefer] : []), ...routeChain(cfg.config, role.name)])];
      if (!chain.length) return fail(`dispatch needs --tool, or a routing entry for ${role.name} (or a fallback) in ${cfg.file}`);
      const briefPath = path.resolve(opt.brief);
      if (!fs.existsSync(briefPath)) return fail(`no brief at ${briefPath}`);
      briefText = read(briefPath);
      if (!opt['no-lint']) {
        const problems = lintBrief(briefText, marchingOrders(), role.name);
        if (problems.length) {
          problems.forEach((p) => io.err(p));
          return fail(`dispatch refused: the brief fails lint (${problems.length} problem(s)); fix it or pass --no-lint`);
        }
      }
      const models = loadModels(repo, { shared: true, warn: (w) => io.err(`WARN ${w}`) });
      // --model belongs to the first tool in the chain: dropped when another tool runs.
      const bins = { binaries: cfg.config?.binaries ?? null, configFile: cfg.file };
      const orcaExe = viaOrca ? resolveOrcaExecutable(process.env) : null;
      planOf = (id) => {
        const adapter = adapters.find((a) => a.id === id);
        const model = id === chain[0] ? opt.model : undefined;
        return viaOrca
          ? orcaPlan(adapter, role, models, briefPath, briefText, process.env, {
              ...bins,
              model,
              newWorktree: opt['new-worktree'],
              keepOpen: Boolean(opt['keep-open']),
              exe: orcaExe,
            })
          : dispatchPlan(adapter, role, models, briefText, process.env, { ...bins, model });
      };
      // Orca's worker is chosen once, before it starts; a headless run chooses below, and again when a run fails.
      if (viaOrca && opt.tool) plan = planOf(opt.tool);
      else if (viaOrca) {
        const plans = chain.map(planOf);
        const reasonOf = (p) => p.error ?? p.agentUnavailable ?? null;
        const pick = plans.findIndex((p) => !reasonOf(p));
        if (pick < 0) {
          chain.forEach((id, i) => io.err(`dispatch: ${id} unavailable (${reasonOf(plans[i])})`));
          return fail(`dispatch: no tool available for ${role.name} (${chain.join(', ')}); nothing started`);
        }
        for (let i = 0; i < pick; i++) io.err(`dispatch: ${chain[i]} unavailable (${reasonOf(plans[i])}); falling back to ${chain[i + 1]}`);
        if (pick > 0 && opt.model) io.err(`dispatch: --model ${opt.model} dropped (it was for ${chain[0]}); ${chain[pick]} runs its ${role.tier} model`);
        plan = plans[pick];
      }
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    if (viaOrca) {
      if (plan.error) return fail(plan.error);
      // Printed for a preview and for a real start, never when Orca itself is refused below.
      const warnAgent = () => {
        if (opt.tool && plan.agentUnavailable) io.err(`WARN ${opt.tool} CLI not found by orc (${plan.agentUnavailable}); Orca decides whether it can start it`);
      };
      if (opt['dry-run']) {
        warnAgent();
        io.out(formatCommand(plan));
        return 0;
      }
      const orcaWhy = unavailable(plan);
      if (orcaWhy) return fail(`dispatch: orca unavailable (${orcaWhy}); nothing started`);
      warnAgent();
      return startOrcaWorker(plan, { out: io.out, err: io.err });
    }
    const cwd = process.cwd();
    const elsewhere = wrongFolder(briefText, cwd);
    if (elsewhere) io.err(`WARN dispatch: ${elsewhere}`);
    const quotaOf = (p) => planQuota(p, process.env);
    let rest = chain;
    let last = null; // the run that failed before this one: {toolId, ended, code}
    for (;;) {
      if (opt.tool) {
        plan = planOf(opt.tool);
        if (plan.error) return fail(plan.error);
        const tooBig = argvProblem(plan);
        if (tooBig) return fail(`dispatch refused: ${tooBig}; nothing started`);
        const quota = unavailable(plan) ? null : quotaOf(plan);
        if (quota && (quota.state === 'low' || quota.failed)) io.err(`WARN ${plan.toolId}: ${quota.reason}`);
      } else {
        const choice = chooseTool(rest, { planOf, quotaOf, inSession });
        if (!choice.pick) {
          choice.skipped.forEach((s) => io.err(`dispatch: ${s.tool} unavailable (${s.reason})`));
          if (!last) return fail(`dispatch: no tool available for ${role.name} (${chain.join(', ')}); nothing started`);
          io.err(`next: ${dispatchNext(last.code, role.name, { ...last.ended, binVar: binEnv(last.toolId) })}`);
          return last.code;
        }
        choice.skipped.forEach((s, i) => io.err(`dispatch: ${s.tool} unavailable (${s.reason}); falling back to ${choice.skipped[i + 1]?.tool ?? choice.pick}`));
        choice.warnings.forEach((w) => io.err(`WARN ${choice.pick}: ${w}`));
        if (last) io.err(`dispatch: ${last.toolId} ${runFailure(last.ended)}; going on to ${choice.pick}`);
        if (choice.pick !== chain[0] && opt.model) io.err(`dispatch: --model ${opt.model} dropped (it was for ${chain[0]}); ${choice.pick} runs its ${role.tier} model`);
        if (choice.pick === inSession) {
          const at = opt.tier ? ` at the ${opt.tier} tier` : opt.model && inSession === chain[0] ? ` on ${opt.model}` : '';
          io.err(`next: dispatch the ${role.name} in-session by its roster name with this same brief${at}: routing reached ${inSession}, the tool you are running in, and a headless run of it cannot get its edits approved`);
          return 3;
        }
        plan = choice.plan;
      }
      // The last run's output may not end its line, and a reader finds this run's report by its `command:` line.
      if (last) io.out('');
      io.out(formatCommand(plan));
      if (opt['dry-run']) {
        const run = plan.settings?.forRun(cwd);
        if (run?.error) return fail(`cannot run ${plan.toolId}: ${run.error}`);
        run?.warnings.forEach((w) => io.err(`WARN ${w}`));
        if (run) io.out(formatSettings(plan, run));
        return 0;
      }
      if (plan.refused ?? plan.exe.reason) return fail(`cannot run ${plan.toolId}: ${plan.refused ?? plan.exe.reason}`);
      if (plan.exe.missing) return fail(`cannot run ${plan.command}: not found${plan.exe.shim ? ' (only a .cmd/.bat shim)' : ''}; set ${binEnv(plan.toolId)} to its full path`);
      const writes = role.access !== 'read-only';
      const before = treeState(cwd);
      const ended = {};
      const started = Date.now();
      const code = await runDispatch(plan, { timeoutSec, err: io.err, ended, cwd });
      // The record is a by-product: a failure to write it is one WARN and never changes how the run ended.
      if (!ended.startFailed) {
        try {
          appendLedger({
            startedUtc: new Date(started).toISOString(),
            endedUtc: new Date().toISOString(),
            sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null,
            card: briefCard(briefText),
            role: opt.role,
            tool: plan.toolId,
            model: plan.model,
            effort: plan.effort,
            tokens: headlessTokens({ toolId: plan.toolId, briefText, since: started, result: ended.result }),
            exit: code,
            outcome: ended.outcome,
            denied: ended.denied,
            brief: path.basename(opt.brief),
          });
        } catch (e) {
          io.err(`WARN dispatch: the run was not recorded for the cost log (${e instanceof Error ? e.message : String(e)})`);
        }
      }
      if (canMoveOn(ended)) {
        rest = opt.tool ? [] : chain.slice(chain.indexOf(plan.toolId) + 1);
        // A run that never started changed nothing; any other may have left a writer's work half done, or a process that
        // is still at it.
        if (writes && !ended.startFailed) {
          const compare = () => treeChanges(before, treeState(cwd));
          let tree = compare();
          if (tree.changed || rest.length) {
            const running = stillRunning(ended.proc, { list: ctx.listProcesses });
            // Again, for what was written up to the moment nothing was left to write.
            tree = compare();
            if (running || tree.changed) {
              io.err(`next: ${running ? stillRunningNext(plan.toolId, ended, running, tree) : sameTreeNext(plan.toolId, ended, tree)}`);
              return code;
            }
          }
        }
        // A read-only role goes on all the same, but what it left is in the tree the next run reads.
        if (!writes && before && !ended.startFailed) {
          const tree = treeChanges(before, treeState(cwd));
          if (tree.changed) io.err(`WARN dispatch: ${plan.toolId} ${runFailure(ended)} after ${changedText(tree)}, though a ${role.name} only reads: check what it left`);
        }
        if (rest.length) {
          last = { toolId: plan.toolId, ended, code };
          continue;
        }
      }
      io.err(`next: ${dispatchNext(code, opt.role, { ...ended, binVar: binEnv(plan.toolId) })}`);
      return code;
    }
  }

  if (cmd === 'quota') {
    if (opt._.length !== 1) return fail('usage: quota [--tool <id>] [--json]');
    try {
      const adapters = await loadAdapters(repo);
      if (opt.tool && !adapters.some((a) => a.id === opt.tool)) return fail(`unknown tool ${opt.tool}`);
      let binaries = null;
      try {
        const cfg = loadConfig({ tools: adapters.map((a) => a.id), roles: loadRoles(repo).map((r) => r.name) });
        binaries = cfg.config?.binaries ?? null;
      } catch (e) {
        io.err(`WARN ${e instanceof Error ? e.message : String(e)} (quota goes on without its binaries)`);
      }
      const models = loadModels(repo, { shared: true, warn: (w) => io.err(`WARN ${w}`) });
      // The model group that counts is the one builders and refuters run on.
      const role = { ...knownRole('refuter'), tier: 'high' };
      const rows = adapters.filter((a) => (opt.tool ? a.id === opt.tool : typeof a.headless === 'function')).map((a) => {
        const plan = dispatchPlan(a, role, models, '', process.env, { binaries, configFile: configFile() });
        const { state, windows, reason } = readQuota({ toolId: a.id, model: plan.model ?? null, exe: plan.exe ?? null });
        return { tool: a.id, model: plan.model ?? null, state, windows, reason };
      });
      if (opt.json) io.out(JSON.stringify(rows, null, 2));
      else for (const r of rows) io.out(quotaLine(r.tool, r.model, r));
      return opt.tool && rows[0].state === 'low' ? 3 : 0;
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  }

  if (cmd === 'hooks') {
    const tool = opt.tool ?? 'claude-code';
    if (!['claude-code', 'antigravity'].includes(tool)) {
      return fail(`hooks: unsupported tool ${tool}; supported: claude-code, antigravity`);
    }
    if (opt.remove && tool !== 'antigravity') return fail('hooks: --remove is for --tool antigravity only');
    if (opt.node && tool !== 'claude-code') return fail('hooks: --node is for --tool claude-code only');
    if (!opt.home) return fail('hooks needs --home <dir> (no default)');
    const home = path.resolve(opt.home);
    if (tool === 'antigravity') {
      const target = path.join(home, '.gemini', 'config', 'hooks.json');
      const unsafe = escapes(home, '.gemini', target);
      if (unsafe) return fail(`hooks: ${unsafe}; nothing written`);
      try {
        const read = readSettings(target);
        const { original, bom, settings } = read;
        // Antigravity's hooks.json is keyed by hook name: a Claude-style `{"hooks": {...}}` wrapper loads as one hook
        // named "hooks". It is not ours, so it is left alone.
        if (settings && typeof settings === 'object' && Object.hasOwn(settings, 'hooks')) {
          io.err(`WARN ${target} has a top-level key named "hooks", which Antigravity loads as a hook named "hooks" (a Claude Code-style wrapper?); orc leaves it alone`);
        }
        if (opt.remove) {
          if (!Object.hasOwn(settings, ANTIGRAVITY_GUARD_KEY)) {
            io.out(`nothing to remove: ${ANTIGRAVITY_GUARD_KEY} is not in ${target}`);
            return 0;
          }
          const layout = layoutWarning(target, read);
          if (layout) io.err(layout);
          if (!opt.apply) {
            io.out(`would remove ${ANTIGRAVITY_GUARD_KEY} from ${target}`);
            io.out(`dry run: would update ${target}; add --apply to write`);
            return 0;
          }
          const backup = writeGuardRemoval(target, read, stamp(io.now ? io.now() : new Date()));
          io.out(`backed up: ${backup}`);
          io.out(`removed ${ANTIGRAVITY_GUARD_KEY} from ${target}`);
          io.out(`updated ${target}`);
          return 0;
        }
        const scriptFs = path.join(home, '.gemini', 'tools', 'guard.mjs');
        const scriptFwd = antigravityGuardPath(home);
        const { status, merged, entry, diff } = setAntigravityGuard(settings, home);
        if (!fs.existsSync(scriptFs)) {
          io.err(`WARN hook script not found: ${scriptFwd}; run install --tool antigravity --apply first`);
        }
        if (status === 'unchanged') {
          io.out(`already wired: ${ANTIGRAVITY_GUARD_KEY} in ${target}`);
          return 0;
        }
        if (status === 'added') {
          io.out(`${opt.apply ? 'added' : 'would add'} ${ANTIGRAVITY_GUARD_KEY} (PreToolUse [run_command]: ${entry.PreToolUse[0].hooks[0].command})`);
        } else {
          io.out(`${opt.apply ? 'replaced' : 'would replace'} ${ANTIGRAVITY_GUARD_KEY} (${diff})`);
        }
        if (original !== null && formatLike(original, settings) !== original) {
          io.err(`WARN ${target} is not in plain indented JSON layout; writing it re-indents the existing content (values and order unchanged)`);
        }
        if (!opt.apply) {
          io.out(`dry run: ${original === null ? 'would create' : 'would update'} ${target}; add --apply to write`);
          return 0;
        }
        const backup = original === null ? null : backupPath(target, stamp(io.now ? io.now() : new Date()));
        writeSettings(target, bom + formatLike(original, merged), backup);
        if (backup) io.out(`backed up: ${backup}`);
        io.out(`${original === null ? 'created' : 'updated'} ${target}`);
        return 0;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const detail = e instanceof SyntaxError ? `${target} is not valid JSON (${msg}); nothing written` : msg;
        return fail(`hooks: ${detail}`);
      }
    }
    const source = path.join(repo, 'adapters', 'claude-code', opt.node ? 'hooks.node.example.json' : 'settings.example.json');
    const target = path.join(home, '.claude', 'settings.json');
    const unsafe = escapes(home, '.claude', target);
    if (unsafe) return fail(`hooks: ${unsafe}; nothing written`);
    const hooksMismatch = setupCheckoutMismatch(readSetupCheckout());
    if (hooksMismatch) io.err(`WARN ${hooksMismatch}`);
    try {
      const { original, bom, settings } = readSettings(target);
      const { merged, added, stale } = mergeHooks(settings, JSON.parse(read(source)), home, SETUP);
      for (const s of stale) {
        io.out(`stale ${s.event}${s.matcher ? ` [${s.matcher}]` : ''} (replace by hand; not duplicated): ${s.oldCommand}`);
        io.out(`  -> ${s.command}`);
      }
      if (!added.length) {
        io.out(
          stale.length
            ? `nothing added: ${stale.length} stale hook(s) still point at .claude/tools/worklog or .claude/tools/peon in ${target}; replace them with the paths above`
            : `nothing to add: every hook in ${path.basename(source)} is already in ${target}`,
        );
        return 0;
      }
      for (const a of added) {
        io.out(`${opt.apply ? 'added' : 'would add'} ${a.event}${a.matcher ? ` [${a.matcher}]` : ''}: ${a.command}`);
        if (a.otherMatchers?.length) io.out(`  note: the same command already runs under matcher ${a.otherMatchers.map((m) => JSON.stringify(m)).join(', ')}; that entry is left as it is`);
      }
      // A hook whose script is not at the path it names fails on every call; say so before it is wired.
      const scripts = [...new Set(added.map((a) => /"([^"]+\.(?:ps1|mjs))"/.exec(a.command)?.[1]).filter(Boolean))];
      for (const s of scripts.filter((p) => !fs.existsSync(p))) {
        io.err(`WARN hook script not found: ${s} (install --tool claude-code --apply copies the guard and board-reminder scripts; copy any other by hand)`);
      }
      if (original !== null && formatLike(original, settings) !== original) {
        io.err(`WARN ${target} is not in plain indented JSON layout; writing it re-indents the existing content (values and order unchanged)`);
      }
      if (!opt.apply) {
        io.out(`dry run: ${original === null ? 'would create' : 'would update'} ${target}; add --apply to write`);
        return 0;
      }
      const backup = original === null ? null : `${target}.orc-backup-${stamp(io.now ? io.now() : new Date())}`;
      writeSettings(target, bom + formatLike(original, merged), backup);
      if (backup) io.out(`backed up: ${backup}`);
      io.out(`${original === null ? 'created' : 'updated'} ${target}`);
      return 0;
    } catch (e) {
      return fail(`hooks: ${e.message}`);
    }
  }

  if (cmd === 'doctor') {
    const home = path.resolve(opt.home ?? os.homedir());
    return runDoctor({ repo, home, json: Boolean(opt.json), io }, { loadAdapters, loadRoles, loadModels, compareInstall, isArtifactBoard, loadProcedures, isOrcGenerated });
  }

  if (cmd === 'standards') {
    return runStandards(opt, io, { archiveDir: path.join(DEFAULT_REPO, 'standards'), when: stamp(io.now ? io.now() : new Date()), cap: io.standardsCap, readdir: io.standardsReaddir });
  }

  if (cmd === 'version') {
    if (opt._.length !== 1) return fail('usage: version');
    const pkgFile = path.join(repo, 'package.json');
    if (!fs.existsSync(pkgFile)) return fail(`version: ${pkgFile} does not exist`);
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
      return fail(`version: ${pkgFile} is not valid JSON (${e instanceof Error ? e.message : String(e)})`);
    }
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg) || typeof pkg.version !== 'string' || !parseVersion(pkg.version)) {
      return fail(`version: ${pkgFile} has missing or invalid version (expected strict X.Y.Z)`);
    }
    io.out(pkg.version);
    return 0;
  }

  if (cmd === 'release') {
    const RELEASE_USAGE = 'usage: release check [--base-changelog <file>] | release notes [<version>] | release <patch|minor|major|X.Y.Z> [--date YYYY-MM-DD] [--apply]';
    const sub = opt._[1];
    const pkgFile = path.join(repo, 'package.json');
    const changelogFile = path.join(repo, 'CHANGELOG.md');
    const readRawOptional = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
    const localDate = (d) => {
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    };
    try {
      if (sub === 'check') {
        if (opt._.length !== 2 || opt.date !== undefined || opt.apply) return fail(RELEASE_USAGE);
        let baseChangelogText = null;
        if (opt['base-changelog'] !== undefined) {
          const baseFile = opt['base-changelog'] ? path.resolve(opt['base-changelog']) : '';
          if (!baseFile || !fs.existsSync(baseFile) || !fs.statSync(baseFile).isFile()) {
            return fail(`release check: --base-changelog file does not exist: ${opt['base-changelog']}`);
          }
          baseChangelogText = fs.readFileSync(baseFile, 'utf8');
        }
        const pkgText = readRawOptional(pkgFile);
        const changelogText = readRawOptional(changelogFile);
        const problems = releaseProblems({ pkgText, changelogText });
        if (baseChangelogText !== null && changelogText !== null) {
          problems.push(...baseChangelogProblems(changelogText, baseChangelogText));
        }
        if (problems.length) {
          problems.forEach((p) => io.err(`FAIL ${p}`));
          return 1;
        }
        const version = JSON.parse(pkgText.replace(/^\uFEFF/, '')).version;
        io.out(`release ok: ${version}`);
        return 0;
      }
      if (sub === 'notes') {
        if (opt._.length > 3 || opt.date !== undefined || opt.apply) return fail(RELEASE_USAGE);
        let target = opt._[2];
        if (target === undefined) {
          if (!fs.existsSync(pkgFile)) return fail(`release notes: ${pkgFile} does not exist`);
          let pkg;
          try {
            pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8').replace(/^\uFEFF/, ''));
          } catch (e) {
            return fail(`release notes: ${pkgFile} is not valid JSON (${e instanceof Error ? e.message : String(e)})`);
          }
          if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg) || typeof pkg.version !== 'string' || !parseVersion(pkg.version)) {
            return fail(`release notes: ${pkgFile} has missing or invalid version (expected strict X.Y.Z)`);
          }
          target = pkg.version;
        }
        if (!fs.existsSync(changelogFile)) return fail(`release notes: ${changelogFile} does not exist`);
        const notes = releaseNotes(fs.readFileSync(changelogFile, 'utf8'), target);
        if (notes === null) return fail(`release notes: no section for ${target} in ${changelogFile}`);
        io.out(notes);
        return 0;
      }
      if ((sub === 'patch' || sub === 'minor' || sub === 'major' || parseVersion(sub)) && opt._.length === 2) {
        const date = opt.date ?? localDate(io.now ? io.now() : new Date());
        if (!isValidDate(date)) return fail(`release: invalid --date "${date}"; expected YYYY-MM-DD`);
        const pkgText = readRawOptional(pkgFile);
        const changelogText = readRawOptional(changelogFile);
        const cut = cutRelease({ pkgText, changelogText, bump: sub, date });
        if (cut.error) return fail(cut.error);
        const notes = releaseNotes(cut.changelogText, cut.version);
        if (!opt.apply) {
          io.out(`would release ${cut.version} (was ${cut.previous})`);
          if (notes) {
            io.out('');
            io.out(notes);
            io.out('');
          }
          io.out('dry run; add --apply to write package.json and CHANGELOG.md');
          return 0;
        }
        // Both new files are staged beside the originals first, so a write that fails part-way (a full disk) never
        // truncates package.json or CHANGELOG.md; the renames then swap them in.
        const writeFile = io.writeFile ?? fs.writeFileSync;
        const rename = io.rename ?? fs.renameSync;
        const staged = (file) => `${file}.orc-tmp`;
        const remove = io.remove ?? ((file) => fs.rmSync(file, { force: true }));
        // Best-effort: a staged file that cannot be removed (a lock) must not hide the real error or stop the restore.
        const dropStaged = () => {
          for (const file of [changelogFile, pkgFile]) {
            try {
              remove(staged(file));
            } catch {
              io.err(`WARN could not remove ${staged(file)}; delete it by hand`);
            }
          }
        };
        const message = (e) => (e instanceof Error ? e.message : String(e));
        const untouched = 'release was not applied and package.json and CHANGELOG.md are as before';
        try {
          writeFile(staged(changelogFile), cut.changelogText, 'utf8');
          writeFile(staged(pkgFile), cut.pkgText, 'utf8');
          rename(staged(changelogFile), changelogFile);
        } catch (e) {
          dropStaged();
          return fail(`release: failed writing the release (${message(e)}); ${untouched}`);
        }
        try {
          rename(staged(pkgFile), pkgFile);
        } catch (e) {
          // Restore first: the changelog is the one original already replaced.
          try {
            writeFile(changelogFile, changelogText, 'utf8');
          } catch (re) {
            dropStaged();
            return fail(
              `release: failed writing ${pkgFile} (${message(e)}) and could not restore ${changelogFile} (${message(re)}); CHANGELOG.md was changed while package.json was not — run \`git checkout -- CHANGELOG.md\` to restore it`,
            );
          }
          dropStaged();
          return fail(`release: failed writing ${pkgFile} (${message(e)}); ${untouched}`);
        }
        io.out(`released ${cut.version} in package.json and CHANGELOG.md`);
        io.err(`next: ${releaseNext(cut.version)}`);
        return 0;
      }
    } catch (e) {
      return fail(`release: ${e instanceof Error ? e.message : String(e)}`);
    }
    return fail(RELEASE_USAGE);
  }

  return fail(USAGE);
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e.message);
      process.exit(1);
    },
  );
}
