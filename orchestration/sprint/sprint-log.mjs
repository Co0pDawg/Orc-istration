#!/usr/bin/env node
// Records a sprint's local files (sprint-events.json and story-meta.json) and mirrors the sprint
// to the user's local board when configured in ~/.orc/config.json (or ORC_DATA_DIR/config.json).
// Usage: node orchestration/sprint/sprint-log.mjs <command> ... [--dir <folder>]
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { KINDS, isObject, checkEvents, checkMeta } from './make-story.mjs';
import { loadConfig } from '../../tools/lib/config.mjs';
import { knownTools } from '../../tools/lib/models.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

export const SPRINT_KINDS = ['build', 'bug-hunt'];
export const STAGE_STATES = ['pending', 'active', 'rework', 'done', 'skipped'];
export const STAGES_BY_KIND = {
  build: ['Build', 'Review', 'Commit'],
  'bug-hunt': ['Reproduce', 'Cause', 'Fix', 'Review'],
};
export const BOARD_TIMEOUT_MS = 6000;
// After a slow failure the board is left alone this long, so a hung board costs one wait and not one per command.
// The board CLI has its own, shorter limits, so a failure is slow by the time it took, not by who gave up.
export const BOARD_BACKOFF_MS = 120_000;
const SLOW_FAILURE_MS = 1000;
const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 10_000;

const BOARD_ID_RE = /^[A-Za-z0-9_.~:@+-]{1,200}$/;
const LOCAL_BOARD_RE = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d+)\/?$/i;
const NON_NEG_INT_RE = /^\d+$/;

const HELP = `usage: node sprint-log.mjs <command> ... [--dir <folder>]

Commands:
  start   --title <t> --minutes <n> [--kind build|bug-hunt] [--branch <b>]
  acs     --from <REQUIREMENTS.md>
  met     <AC-id>...
  unmet   <AC-id>...
  event   <requirement|decision|build|review|correction|milestone> "<title>"
          [--detail t] [--caught-by t] [--fix t] [--guard t] [--ref r]... [--late]
  item    <id> [--title t] [--stage <label> --state <pending|active|rework|done|skipped>]
          [--commit sha] [--note t]
  item    <id> --cut --note <why>
  tests   <passed> <total>
  core
  hidden  <found> <total>
  finish  [--now <text>]
  sync

  start, event, item and finish also take --stdin: a JSON object on standard input whose keys are
  the option names, plus "title" ({"title": "...", "caught-by": "...", "ref": ["AC-1"]}). Use it for
  free text, which a shell can change on the way in (backticks, quotes, a leading /).

Options:
  --dir <folder>   Record folder for sprint-events.json and story-meta.json (default: .)
  --help, -h       Show this help
`;

const VALUE_FLAGS = new Set([
  '--dir', '--title', '--minutes', '--kind', '--branch', '--from',
  '--detail', '--caught-by', '--fix', '--guard', '--ref',
  '--stage', '--state', '--commit', '--note', '--now',
]);
const BOOL_FLAGS = new Set(['--late', '--cut', '--stdin']);
const REPEAT_FLAGS = new Set(['--ref']);

const COMMAND_FLAGS = {
  start: new Set(['--dir', '--stdin', '--title', '--minutes', '--kind', '--branch']),
  acs: new Set(['--dir', '--from']),
  met: new Set(['--dir']),
  unmet: new Set(['--dir']),
  event: new Set(['--dir', '--stdin', '--detail', '--caught-by', '--fix', '--guard', '--ref', '--late']),
  item: new Set(['--dir', '--stdin', '--title', '--stage', '--state', '--commit', '--note', '--cut']),
  tests: new Set(['--dir']),
  core: new Set(['--dir']),
  hidden: new Set(['--dir']),
  finish: new Set(['--dir', '--stdin', '--now']),
  sync: new Set(['--dir']),
};

class CliError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliError';
  }
}

// Local time as ISO 8601 with explicit offset (e.g. 2026-12-23T18:08:48-05:00).
export function formatIso(d = new Date()) {
  const pad = (n) => String(Math.abs(n)).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off < 0 ? '-' : '+';
  const hh = pad(Math.trunc(off / 60));
  const mm = pad(off % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${hh}:${mm}`;
}

function localDateStamp(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const slugify = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// Lowercase board session id (<= 60 chars, valid board doc id) with a short random suffix.
export function makeSessionId(nowDate, title, dir, suffix = crypto.randomBytes(2).toString('hex')) {
  const date = localDateStamp(nowDate);
  const rawSlug = slugify(title) || slugify(path.basename(path.resolve(dir))) || 'work';
  const tail = `-sprint-${suffix}`;
  const head = `${date}-`;
  const maxSlug = 60 - head.length - tail.length;
  const trimmed = rawSlug.slice(0, Math.max(0, maxSlug)).replace(/-+$/, '');
  return trimmed ? `${head}${trimmed}${tail}` : `${date}${tail}`;
}

function isValidBoardId(id) {
  return typeof id === 'string' && BOARD_ID_RE.test(id) && id !== '.' && id !== '..' && id !== '__proto__';
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Writes JSON to a temp file in the same folder and renames it into place, retrying brief Windows locks.
export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmp = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const content = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmp, content, 'utf8');
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (e) {
      const code = e && typeof e === 'object' && 'code' in e ? e.code : '';
      if (i >= 9 || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort temp cleanup */ }
        throw e;
      }
      sleep(20 * (i + 1));
    }
  }
}

function readJsonFile(filePath, label) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    throw new CliError(`cannot read ${label} file ${filePath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    return JSON.parse(stripBom(text));
  } catch (e) {
    throw new CliError(`${label} file ${filePath} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function checkItems(items) {
  if (items === undefined) return null;
  if (!Array.isArray(items)) return 'meta.items must be an array';
  for (const [i, item] of items.entries()) {
    const at = `meta.items[${i}]`;
    if (!isObject(item)) return `${at} must be an object`;
    if (typeof item.id !== 'string' || !item.id.trim()) return `${at}.id must be a non-empty string`;
    if (typeof item.title !== 'string' || !item.title.trim()) return `${at}.title must be a non-empty string`;
    if (!Array.isArray(item.stages)) return `${at}.stages must be an array`;
    for (const [j, s] of item.stages.entries()) {
      if (!isObject(s) || typeof s.label !== 'string' || !STAGE_STATES.includes(s.state)) {
        return `${at}.stages[${j}] must have label and state (${STAGE_STATES.join('|')})`;
      }
    }
  }
  return null;
}

function loadRecord(dir) {
  const eventsPath = path.join(dir, 'sprint-events.json');
  const metaPath = path.join(dir, 'story-meta.json');
  const events = readJsonFile(eventsPath, 'events');
  const eventError = checkEvents(events, []);
  if (eventError) throw new CliError(`events file ${eventsPath}: ${eventError}`);
  const meta = readJsonFile(metaPath, 'meta');
  const metaError = checkMeta(meta) || checkItems(meta.items);
  if (metaError) throw new CliError(`meta file ${metaPath}: ${metaError}`);
  if (meta.kind !== undefined && !SPRINT_KINDS.includes(meta.kind)) {
    throw new CliError(`meta file ${metaPath}: meta.kind must be ${SPRINT_KINDS.join(' or ')}`);
  }
  return { eventsPath, metaPath, events, meta };
}

// Matches AC-<n> at the start of a list item or heading body. Accepts optional bold/code around AC-<n>;
// requires separator punctuation (: . - — – |) unless wrapped in bold/code, where whitespace also separates.
function matchAcPrefix(raw) {
  const s = raw.trimStart();
  const m = /^(\*\*|__|`)?(AC-\d+)([:.])?/.exec(s);
  if (!m) return null;
  const delim = m[1] || '';
  const id = m[2];
  const innerPunct = m[3] || '';
  let rest = s.slice(m[0].length);
  if (delim) {
    if (!rest.startsWith(delim)) return matchBoldTitle(s);
    rest = rest.slice(delim.length);
  }
  let text;
  if (innerPunct) {
    if (innerPunct === '.' && rest.length > 0 && !/^\s/.test(rest)) return null;
    text = rest.trim();
  } else {
    const sepRe = delim
      ? /^(?:\s*[:|—–]\s*|\s*-\s+|\s*\.\s+|\s+)/
      : /^(?:\s*[:|—–]\s*|\s*-\s+|\s*\.\s+)/;
    const sep = sepRe.exec(rest);
    if (!sep) return null;
    text = rest.slice(sep[0].length).trim();
  }
  return text ? { id, text } : null;
}

// Bold that covers a title as well as the id: **AC-2: Title.** text
function matchBoldTitle(s) {
  const m = /^(\*\*|__)(AC-\d+)(?:\s*[:—–]\s*|\s*-\s+|\.\s+|\s+)(\S.*?)\1(.*)$/.exec(s);
  if (!m) return null;
  const title = m[3].trim();
  const rest = m[4].trim();
  if (!rest) return { id: m[2], text: title };
  if (rest.startsWith(':')) return { id: m[2], text: `${title}${rest}` };
  return { id: m[2], text: `${title}${/[.:!?]$/.test(title) || /^[-–—]/.test(rest) ? '' : ':'} ${rest}` };
}

function parseAcLine(line) {
  const tableMatch = /^\s*\|(.+)$/.exec(line);
  if (tableMatch) {
    const cells = tableMatch[1].split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
    const first = cells[0] ?? '';
    const m = /^(\*\*|__|`)?(AC-\d+)(?:[:.\-–—])?(\*\*|__|`)?$/.exec(first);
    if (!m || (m[1] || '') !== (m[3] || '') || cells.length < 2) return null;
    const text = (cells[1] ?? '').trim();
    return text ? { id: m[2], text } : null;
  }
  const bareTableMatch = /^\s*(\*\*|__|`)?(AC-\d+)(?:[:.\-–—])?(\*\*|__|`)?\s*\|(.+)$/.exec(line);
  if (bareTableMatch && (bareTableMatch[1] || '') === (bareTableMatch[3] || '')) {
    const firstCell = bareTableMatch[4].split(/(?<!\\)\|/)[0].replace(/\\\|/g, '|').trim();
    return firstCell ? { id: bareTableMatch[2], text: firstCell } : null;
  }
  const headingMatch = /^\s*#{1,6}\s+(.*)$/.exec(line);
  if (headingMatch) return matchAcPrefix(headingMatch[1]);
  const listMatch = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line);
  if (listMatch) return matchAcPrefix(listMatch[1]);
  return null;
}

// Extracts numbered AC-<n> requirements from a REQUIREMENTS.md string.
// Returns { acs: [{id, text}], duplicates: [id], skipped: [id] }; skipped ids begin a line but no text could be read.
export function parseAcs(markdown) {
  const lines = stripBom(markdown).replace(/\r\n/g, '\n').split('\n');
  let fence = null;
  const found = [];
  const byId = new Map();
  const duplicates = [];
  const skipped = new Set();
  let open = null; // the list item a wrapped line would continue
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence) fence = null;
      open = null;
      continue;
    }
    if (fence) continue;
    const parsed = parseAcLine(line);
    if (!parsed) {
      const missed = /^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|\|\s*)?(?:\[[ xX]\]\s+)?(?:\*\*|__|`)?(AC-\d+)(?!\w|-\w)/.exec(line);
      const wrapped = !missed && /^\s*(?![-*+]\s|\d+[.)]\s|[|#>]|[-=*_]{3,}\s*$)(\S.*)$/.exec(line);
      if (open && wrapped) open.text += ` ${wrapped[1].trim()}`;
      else open = null;
      if (missed) skipped.add(missed[1]);
      continue;
    }
    if (byId.has(parsed.id)) {
      // A later mention is usually a note about the requirement (a change request), so the first text stands.
      duplicates.push(parsed.id);
      open = null;
      continue;
    }
    const entry = { id: parsed.id, text: parsed.text };
    byId.set(parsed.id, entry);
    found.push(entry);
    open = /^\s*(?:[-*+]|\d+[.)])\s/.test(line) ? entry : null;
  }
  return { acs: found, duplicates, skipped: [...skipped].filter((id) => !byId.has(id)) };
}

function parseNonNegInt(raw, label) {
  if (typeof raw !== 'string' || !NON_NEG_INT_RE.test(raw)) {
    throw new CliError(`${label} must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new CliError(`${label} is out of range: ${raw}`);
  return n;
}

function parseArgs(argv) {
  if (!argv.length) throw new CliError('a command is required (run with --help for usage)');
  const help = { command: 'help', opts: {}, refs: [], pos: [] };
  if (argv[0] === 'help') return help;
  const opts = {};
  const refs = [];
  const pos = [];
  let command = null;
  let stopFlags = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!stopFlags && arg === '--') {
      stopFlags = true;
      continue;
    }
    if (!stopFlags && (arg === '--help' || arg === '-h')) return help;
    if (!stopFlags && arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (BOOL_FLAGS.has(flag)) {
        if (eq >= 0) throw new CliError(`${flag} takes no value`);
        opts[flag] = true;
        continue;
      }
      if (!VALUE_FLAGS.has(flag)) throw new CliError(`unknown option ${flag}`);
      let value;
      if (eq >= 0) {
        value = inline;
      } else {
        const next = argv[i + 1];
        if (next === undefined || VALUE_FLAGS.has(next) || BOOL_FLAGS.has(next) || next === '--') {
          throw new CliError(`${flag} needs a value`);
        }
        value = next;
        i++;
      }
      if (typeof value !== 'string' || value.trim() === '') {
        throw new CliError(`${flag} needs a non-empty value`);
      }
      if (REPEAT_FLAGS.has(flag)) {
        refs.push(value.trim());
      } else {
        if (Object.hasOwn(opts, flag)) throw new CliError(`${flag} may only be passed once`);
        opts[flag] = value;
      }
      continue;
    }
    if (command === null) command = arg;
    else pos.push(arg);
  }
  if (!command) throw new CliError('a command is required (run with --help for usage)');
  if (!Object.hasOwn(COMMAND_FLAGS, command)) {
    throw new CliError(`unknown command "${command}" (known: ${Object.keys(COMMAND_FLAGS).join(', ')})`);
  }
  const allowed = COMMAND_FLAGS[command];
  for (const flag of Object.keys(opts)) {
    if (!allowed.has(flag)) throw new CliError(`${flag} is not valid for "${command}"`);
  }
  if (refs.length && !allowed.has('--ref')) throw new CliError(`--ref is not valid for "${command}"`);
  return { command, opts, refs, pos };
}

function sessionStatus(meta) {
  if (meta.completed) return 'Done';
  if (meta.coreComplete) return 'Polishing';
  const begun = (meta.items || []).some((it) => it.stages.some((s) => s.state !== 'pending'));
  return begun ? 'In progress' : 'Planning';
}

function sessionNow(meta, events) {
  if (meta.completed) return meta.now || 'Sprint finished';
  const items = Array.isArray(meta.items) ? meta.items : [];
  for (let i = items.length - 1; i >= 0; i--) {
    const active = items[i].stages.find((s) => s.state === 'active' || s.state === 'rework');
    if (active) return `${items[i].id}: ${active.label} (${active.state})`;
  }
  if (events.length) return events[events.length - 1].title;
  return `${meta.clock}-minute ${meta.kind === 'bug-hunt' ? 'bug hunt' : 'sprint'} started`;
}

// Builds the board batch payload strictly following the frozen sprint-on-board contract.
export function buildBoardBatch(meta, events, { sessionOp = 'update', nowIso }) {
  const kind = meta.kind || 'build';
  const sprint = {
    kind,
    clock: meta.clock,
    start: meta.start,
    deadline: meta.deadline,
  };
  if (meta.coreComplete) sprint.coreComplete = meta.coreComplete;
  if (Array.isArray(meta.acs) && meta.acs.length > 0) {
    sprint.acs = meta.acs.map(({ id, text, status }) => ({ id, text, status }));
  }
  if (meta.tests) sprint.tests = { passed: meta.tests.passed, total: meta.tests.total };
  // Never expose hidden criteria before core complete.
  if (meta.coreComplete && meta.hidden) {
    sprint.hidden = { found: meta.hidden.found, total: meta.hidden.total };
  }
  const catches = events
    .filter((e) => e.kind === 'correction')
    .map((e) => {
      const c = { at: e.at, title: e.title };
      if (e.detail) c.detail = e.detail;
      if (e.caughtBy) c.caughtBy = e.caughtBy;
      if (e.fix) c.fix = e.fix;
      if (e.guard) c.guard = e.guard;
      return c;
    });
  if (catches.length > 0) sprint.catches = catches;

  // Session events carry {at, text, kind}, the kind for the board's Timeline view; never a `card` key.
  const sessionData = {
    title: meta.title,
    ...(meta.branch ? { branch: meta.branch } : {}),
    status: sessionStatus(meta),
    started: meta.start,
    updated: nowIso,
    now: sessionNow(meta, events),
    ...(meta.completed ? { completed: meta.completed } : {}),
    events: events.map((e) => ({ at: e.at, text: e.title, kind: e.kind })),
    sprint,
  };

  const writes = [
    { op: sessionOp, collection: 'sessions', id: meta.session, data: sessionData },
  ];

  const cardKind = kind === 'bug-hunt' ? 'Bug' : 'Slice';
  for (const [i, item] of (meta.items || []).entries()) {
    writes.push({
      op: 'set',
      collection: 'cards',
      id: `${meta.session}-${item.id.toLowerCase()}`,
      data: {
        session: meta.session,
        order: item.order ?? (i + 1),
        task: item.id,
        kind: cardKind,
        title: item.title,
        updated: item.updated || nowIso,
        stages: item.stages.map((s) => ({
          label: s.label,
          state: s.state,
          ...(s.started ? { started: s.started } : {}),
        })),
        ...(item.commit ? { commit: item.commit } : {}),
        ...(item.note ? { note: item.note } : {}),
      },
    });
  }
  return { writes };
}

function repoRoles() {
  const dir = path.join(REPO, 'core', 'roles');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort();
}

function resolveBoardTarget(env) {
  let loaded;
  try {
    loaded = loadConfig({ tools: knownTools(REPO), roles: repoRoles(), env });
  } catch (e) {
    return { kind: 'error', message: e instanceof Error ? e.message : String(e) };
  }
  if (!loaded.config || !loaded.config.board) return { kind: 'none' };
  const { url, repo } = loaded.config.board;
  const m = LOCAL_BOARD_RE.exec(url.trim());
  if (!m) return { kind: 'unsupported', url };
  const port = Number(m[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { kind: 'unsupported', url };
  if (!repo) return { kind: 'error', message: `board.repo is missing in ${loaded.file}` };
  const cli = path.join(repo, 'local', 'board.js');
  if (!fs.existsSync(cli)) return { kind: 'error', message: `board CLI not found at ${cli}` };
  return { kind: 'local', url, port, cli };
}

function runBoardBatch(cli, payload, port, timeoutMs, env) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [cli, 'batch', '--stdin'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...env, ORC_BOARD_PORT: String(port) },
      });
    } catch (e) {
      resolve({ ok: false, stderr: e instanceof Error ? e.message : String(e) });
      return;
    }

    let settled = false;
    let stderr = '';
    let exitTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(mainTimer);
      if (exitTimer) clearTimeout(exitTimer);
      try { child.stdin.destroy(); } catch { /* ignore */ }
      try { child.stdout.destroy(); } catch { /* ignore */ }
      try { child.stderr.destroy(); } catch { /* ignore */ }
      child.unref();
      resolve(result);
    };

    const mainTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({ ok: false, timedOut: true, stderr: `timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
    mainTimer.unref();

    child.stdout.on('data', () => {});
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2048) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => finish({ ok: false, stderr: err.message }));
    child.on('close', (code, signal) => {
      if (code === 0) finish({ ok: true, stderr });
      else finish({ ok: false, stderr: stderr.trim() || `exit ${code ?? signal}` });
    });
    // If a grandchild inherited a pipe and holds it open after the child exits, do not hang waiting for 'close'.
    child.on('exit', (code, signal) => {
      if (settled || exitTimer) return;
      exitTimer = setTimeout(() => {
        if (code === 0) finish({ ok: true, stderr });
        else finish({ ok: false, stderr: stderr.trim() || `exit ${code ?? signal}` });
      }, 100);
      exitTimer.unref();
    });
    child.stdin.on('error', () => {});
    child.stdin.end(payload, 'utf8');
  });
}

const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);

async function mirrorToBoard(meta, events, { dir, isStart, command, now, env, err, timeoutMs }) {
  if (!meta.session) return;
  const target = resolveBoardTarget(env);
  if (target.kind === 'none') return;
  if (target.kind === 'unsupported') {
    if (isStart || command === 'sync') {
      err(`sprint-log: board ${target.url} is not updated by the logger; recording locally only`);
    }
    return;
  }
  if (target.kind === 'error') {
    err(`sprint-log: board skipped (${oneLine(target.message)})`);
    return;
  }

  // `finish` and `sync` always try: nothing after them would bring the board up to date.
  const backoffFile = path.join(os.tmpdir(), `orc-${meta.session}.board-backoff`);
  if (!isStart && command !== 'finish' && command !== 'sync' && Date.now() - fileTime(backoffFile) < BOARD_BACKOFF_MS) return;

  const began = Date.now();
  const left = () => timeoutMs - (Date.now() - began);
  const send = async (rec, sessionOp) => {
    const payload = JSON.stringify(buildBoardBatch(rec.meta, rec.events, { sessionOp, nowIso: formatIso(now()) }));
    return runBoardBatch(target.cli, payload, target.port, left(), env);
  };

  // The board write runs outside the record's lock, so another command's older write can land after a newer one.
  // Whoever writes last therefore checks that the record is still what it sent, and sends it again when it is not.
  let sent = { meta, events };
  let res = await send(sent, isStart ? 'set' : 'update');
  for (;;) {
    // An update fails when the session doc is not on the board yet (404 / not found): create it.
    if (!res.ok && !res.timedOut && /\b404\b|not\s*found/i.test(res.stderr) && left() > 150) res = await send(sent, 'set');
    if (!res.ok) break;
    let latest;
    try {
      latest = withLock(dir, () => loadRecord(dir), Math.max(0, left()));
    } catch (e) {
      res = { ok: false, stderr: `could not check it is up to date: ${e instanceof Error ? e.message : String(e)}` };
      break;
    }
    if (JSON.stringify([latest.meta, latest.events]) === JSON.stringify([sent.meta, sent.events])) break;
    sent = latest;
    res = left() > 150 ? await send(sent, 'update') : { ok: false, stderr: 'the record changed meanwhile and there was no time to send it again' };
  }

  const slow = !res.ok && (res.timedOut || Date.now() - began > SLOW_FAILURE_MS);
  try {
    if (slow) fs.writeFileSync(backoffFile, '');
    else fs.rmSync(backoffFile, { force: true });
  } catch { /* only costs another wait */ }
  if (!res.ok) {
    const last = sent.meta.completed ? '; run sync once the board is back' : '';
    const pause = slow && !last ? `; not tried again for ${BOARD_BACKOFF_MS / 60_000} minutes` : '';
    err(`sprint-log: record saved, board not updated (${oneLine(res.stderr)})${last}${pause}`);
  }
}

// Last write time in ms, or 0 when there is no such file.
function fileTime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

// Runs fn while holding a lock folder in dir, so two commands started together cannot drop each other's change.
export function withLock(dir, fn, waitMs = LOCK_WAIT_MS) {
  if (!fs.existsSync(dir)) return fn(); // the command names the missing folder, or creates it (start)
  if (!fs.statSync(dir).isDirectory()) throw new CliError(`--dir ${dir} exists and is not a folder`);
  const lock = path.join(dir, '.sprint-log.lock');
  const giveUp = Date.now() + waitMs;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e) {
      const code = e && typeof e === 'object' && 'code' in e ? e.code : '';
      // Windows reports a lock folder that is just being removed as EPERM.
      if (code !== 'EEXIST' && code !== 'EPERM') throw e;
      const since = fileTime(lock);
      if (since && Date.now() - since > LOCK_STALE_MS) fs.rmSync(lock, { recursive: true, force: true });
      else if (Date.now() > giveUp) throw new CliError(`another sprint-log command holds ${lock}; nothing was saved, try again`);
      else sleep(25);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

// Reads the --stdin object into the parsed arguments, as if each key had been typed as an option.
function applyStdin(parsed, text) {
  let data;
  try {
    data = JSON.parse(stripBom(text));
  } catch (e) {
    throw new CliError(`--stdin: not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!isObject(data)) throw new CliError('--stdin needs a JSON object');
  const allowed = COMMAND_FLAGS[parsed.command];
  for (const [key, value] of Object.entries(data)) {
    const flag = `--${key}`;
    if (parsed.command === 'event' && key === 'title') {
      if (typeof value !== 'string') throw new CliError('--stdin: "title" must be text');
      parsed.pos.push(value);
    } else if (REPEAT_FLAGS.has(flag) && allowed.has(flag)) {
      const list = Array.isArray(value) ? value : [value];
      if (!list.every((v) => typeof v === 'string' && v.trim())) throw new CliError(`--stdin: "${key}" must be text or a list of text`);
      parsed.refs.push(...list.map((v) => v.trim()));
    } else if (BOOL_FLAGS.has(flag) && allowed.has(flag) && flag !== '--stdin') {
      if (typeof value !== 'boolean') throw new CliError(`--stdin: "${key}" must be true or false`);
      if (value) parsed.opts[flag] = true;
    } else if (!VALUE_FLAGS.has(flag) || !allowed.has(flag) || flag === '--dir') {
      throw new CliError(`--stdin: "${key}" is not valid for "${parsed.command}"`);
    } else if (Object.hasOwn(parsed.opts, flag)) {
      throw new CliError(`${flag} was given twice`);
    } else if (!['string', 'number'].includes(typeof value) || String(value).trim() === '') {
      throw new CliError(`--stdin: "${key}" must be text`);
    } else {
      parsed.opts[flag] = String(value);
    }
  }
}

function handleStart(opts, pos, dir, nowDate) {
  if (pos.length) throw new CliError(`start takes no positional arguments, got ${JSON.stringify(pos[0])}`);
  const title = opts['--title'];
  if (!title) throw new CliError('start requires --title <t>');
  const minutesRaw = opts['--minutes'];
  if (!minutesRaw) throw new CliError('start requires --minutes <n>');
  const minutes = parseNonNegInt(minutesRaw, '--minutes');
  if (minutes < 1) throw new CliError('--minutes must be a positive integer');
  const kind = opts['--kind'] ?? 'build';
  if (!SPRINT_KINDS.includes(kind)) {
    throw new CliError(`--kind must be ${SPRINT_KINDS.join(' or ')}, got ${JSON.stringify(kind)}`);
  }
  const branch = opts['--branch']?.trim();

  const deadlineDate = new Date(nowDate.getTime() + minutes * 60_000);
  if (Number.isNaN(deadlineDate.getTime()) || deadlineDate.getFullYear() > 9999) {
    throw new CliError(`--minutes is out of range: ${minutesRaw}`);
  }

  if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) {
    throw new CliError(`--dir ${dir} exists and is not a folder`);
  }
  const metaPath = path.join(dir, 'story-meta.json');
  const eventsPath = path.join(dir, 'sprint-events.json');
  const elsewhere = 'start this one with --dir <a new folder> and pass that --dir on every command';
  if (fs.existsSync(metaPath)) {
    throw new CliError(`${metaPath} already exists, from an earlier sprint; ${elsewhere}`);
  }
  if (fs.existsSync(eventsPath)) {
    let raw;
    try {
      raw = fs.readFileSync(eventsPath, 'utf8');
    } catch (e) {
      throw new CliError(`${eventsPath} already exists and cannot be read: ${e instanceof Error ? e.message : String(e)}`);
    }
    const clean = stripBom(raw).trim();
    if (!/^\[\s*\]$/.test(clean)) {
      throw new CliError(`${eventsPath} already exists and is not empty []; ${elsewhere}`);
    }
  }

  const startIso = formatIso(nowDate);
  const deadlineIso = formatIso(deadlineDate);
  const session = makeSessionId(nowDate, title, dir);
  const meta = {
    title: title.trim(),
    kind,
    clock: minutes,
    start: startIso,
    deadline: deadlineIso,
    session,
    ...(branch ? { branch } : {}),
    acs: [],
    items: [],
  };
  const events = [];

  fs.mkdirSync(dir, { recursive: true });
  // Write sprint-events.json first: if writing story-meta.json fails, sprint-events.json is [] and start stays retryable.
  writeJsonAtomic(eventsPath, events);
  writeJsonAtomic(metaPath, meta);
  return {
    meta,
    events,
    isStart: true,
    summary: `sprint-log: started ${kind} sprint "${meta.title}" (${minutes} min, session ${session})`,
  };
}

function handleAcs(opts, pos, dir, err) {
  if (pos.length) throw new CliError(`acs takes no positional arguments, got ${JSON.stringify(pos[0])}`);
  const from = opts['--from'];
  if (!from) throw new CliError('acs requires --from <file>');
  let markdown;
  try {
    markdown = fs.readFileSync(from, 'utf8');
  } catch (e) {
    throw new CliError(`cannot read ${from}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const { acs: parsed, duplicates, skipped } = parseAcs(markdown);
  for (const id of skipped) err(`sprint-log: warning: ${id} in ${from} was not read; write it as "- ${id}: <text>"`);
  if (!parsed.length) throw new CliError(`no AC-<n> requirements found in ${from}`);

  const { metaPath, meta, events } = loadRecord(dir);
  for (const id of duplicates) err(`sprint-log: warning: ${id} appears again in ${from}; kept its first text`);

  const existing = new Map((meta.acs || []).map((a) => [a.id, a]));
  const parsedIds = new Set(parsed.map((a) => a.id));
  let added = 0;
  let updated = 0;
  const nextAcs = [];
  for (const p of parsed) {
    const prev = existing.get(p.id);
    if (prev) {
      nextAcs.push({ id: p.id, text: p.text, status: prev.status });
      updated++;
    } else {
      nextAcs.push({ id: p.id, text: p.text, status: 'not met' });
      added++;
    }
  }
  for (const prev of meta.acs || []) {
    if (!parsedIds.has(prev.id)) {
      err(`sprint-log: warning: ${prev.id} is no longer in ${from}; kept`);
      nextAcs.push(prev);
    }
  }

  const nextMeta = { ...meta, acs: nextAcs };
  const errMsg = checkMeta(nextMeta);
  if (errMsg) throw new CliError(errMsg);
  writeJsonAtomic(metaPath, nextMeta);
  return {
    meta: nextMeta,
    events,
    summary: `sprint-log: loaded ${nextAcs.length} ACs (${added} new, ${updated} updated)`,
  };
}

function handleAcStatus(status, pos, dir) {
  if (!pos.length) throw new CliError(`${status === 'met' ? 'met' : 'unmet'} requires at least one AC id`);
  const { metaPath, meta, events } = loadRecord(dir);
  const known = (meta.acs || []).map((a) => a.id);
  const knownSet = new Set(known);
  const unknown = pos.filter((id) => !knownSet.has(id));
  if (unknown.length) {
    throw new CliError(`unknown AC id ${unknown.map((x) => JSON.stringify(x)).join(', ')} (known: ${known.join(', ') || 'none'})`);
  }
  const target = new Set(pos);
  const nextAcs = (meta.acs || []).map((a) => (target.has(a.id) ? { ...a, status } : a));
  const nextMeta = { ...meta, acs: nextAcs };
  writeJsonAtomic(metaPath, nextMeta);
  const metCount = nextAcs.filter((a) => a.status === 'met').length;
  return {
    meta: nextMeta,
    events,
    summary: `sprint-log: marked ${pos.join(', ')} as ${status} (${metCount}/${nextAcs.length} met)`,
  };
}

function handleEvent(opts, refs, pos, dir, nowIso, err) {
  if (pos.length !== 2) {
    throw new CliError(`event requires <kind> "<title>" (got ${pos.length} positional argument(s))`);
  }
  const [kind, title] = pos;
  if (!KINDS.includes(kind)) {
    throw new CliError(`event kind must be one of ${KINDS.join(', ')}, got ${JSON.stringify(kind)}`);
  }
  if (!title.trim()) throw new CliError('event title must be a non-empty string');

  const { eventsPath, meta, events } = loadRecord(dir);
  const entry = {
    at: nowIso,
    kind,
    title: title.trim(),
    ...(opts['--detail'] ? { detail: opts['--detail'].trim() } : {}),
    ...(opts['--caught-by'] ? { caughtBy: opts['--caught-by'].trim() } : {}),
    ...(opts['--fix'] ? { fix: opts['--fix'].trim() } : {}),
    ...(opts['--guard'] ? { guard: opts['--guard'].trim() } : {}),
    ...(refs.length ? { refs } : {}),
    ...(opts['--late'] ? { late: true } : {}),
  };
  const nextEvents = [...events, entry];
  const warnings = [];
  const evErr = checkEvents(nextEvents, warnings);
  if (evErr) throw new CliError(evErr);
  // Emit only warnings for the newly appended event so earlier entries are not re-warned on every command.
  const ownPrefix = `events[${nextEvents.length - 1}]`;
  for (const w of warnings) {
    if (w.startsWith(ownPrefix)) err(`sprint-log: warning: ${w}`);
  }
  writeJsonAtomic(eventsPath, nextEvents);
  return {
    meta,
    events: nextEvents,
    summary: `sprint-log: recorded ${kind} event "${entry.title}" (${nextEvents.length} total)`,
  };
}

function handleItem(opts, pos, dir, nowIso) {
  if (pos.length !== 1) throw new CliError('item requires exactly one <id>');
  const id = pos[0].trim();
  if (!isValidBoardId(id)) {
    throw new CliError(`invalid item id ${JSON.stringify(id)} (letters, digits and _. ~:@+- only)`);
  }
  const hasStage = Object.hasOwn(opts, '--stage');
  const hasState = Object.hasOwn(opts, '--state');
  if (hasStage !== hasState) throw new CliError('--stage and --state must be passed together');
  if (opts['--cut'] && hasStage) throw new CliError('--cut cannot be combined with --stage/--state');
  if (opts['--cut'] && !opts['--note']) throw new CliError('--cut requires --note <why>');
  if (hasState && !STAGE_STATES.includes(opts['--state'])) {
    throw new CliError(`--state must be one of ${STAGE_STATES.join(', ')}, got ${JSON.stringify(opts['--state'])}`);
  }

  const { metaPath, meta, events } = loadRecord(dir);
  const cardId = `${meta.session || 'sprint'}-${id.toLowerCase()}`;
  if (cardId.length > 200) throw new CliError(`item id "${id}" is too long for a board card id`);

  const items = Array.isArray(meta.items) ? meta.items.map((it) => ({ ...it, stages: it.stages.map((s) => ({ ...s })) })) : [];
  let item = items.find((it) => it.id === id);
  if (!item) {
    const collision = items.find((it) => it.id.toLowerCase() === id.toLowerCase());
    if (collision) throw new CliError(`item id "${id}" conflicts with existing item "${collision.id}"`);
    if (!opts['--title']) throw new CliError(`first call for item "${id}" requires --title <t>`);
    const kind = meta.kind || 'build';
    const labels = STAGES_BY_KIND[kind] || STAGES_BY_KIND.build;
    item = {
      id,
      order: items.length + 1,
      title: opts['--title'].trim(),
      stages: labels.map((label) => ({ label, state: 'pending' })),
      updated: nowIso,
    };
    items.push(item);
  } else {
    const anyUpdate = opts['--title'] || hasStage || opts['--commit'] || opts['--note'] || opts['--cut'];
    if (!anyUpdate) {
      throw new CliError(`item "${id}": pass at least one of --title, --stage/--state, --commit, --note or --cut`);
    }
    if (opts['--title']) item.title = opts['--title'].trim();
    item.updated = nowIso;
  }

  let updatedStageLabel = null;
  if (hasStage) {
    const want = opts['--stage'].trim().toLowerCase();
    const stage = item.stages.find((s) => s.label.toLowerCase() === want);
    if (!stage) {
      throw new CliError(`item "${id}" has no stage ${JSON.stringify(opts['--stage'])} (stages: ${item.stages.map((s) => s.label).join(', ')})`);
    }
    stage.state = opts['--state'];
    updatedStageLabel = stage.label;
    if (stage.state === 'active' || stage.state === 'rework') stage.started = nowIso;
    else if (stage.state === 'pending') delete stage.started;
  }
  if (opts['--cut']) {
    for (const stage of item.stages) {
      if (stage.state !== 'done') stage.state = 'skipped';
    }
  }
  if (opts['--commit']) item.commit = opts['--commit'].trim();
  if (opts['--note']) item.note = opts['--note'].trim();

  const nextMeta = { ...meta, items };
  writeJsonAtomic(metaPath, nextMeta);
  let action = 'updated';
  if (opts['--cut']) action = 'cut';
  else if (updatedStageLabel) action = `${updatedStageLabel} -> ${opts['--state']}`;
  else if (opts['--commit']) action = `commit ${item.commit}`;
  return {
    meta: nextMeta,
    events,
    summary: `sprint-log: item ${item.id} (${action})`,
  };
}

function handleTests(pos, dir) {
  if (pos.length !== 2) throw new CliError('tests requires <passed> <total>');
  const passed = parseNonNegInt(pos[0], 'passed');
  const total = parseNonNegInt(pos[1], 'total');
  if (passed > total) throw new CliError(`tests passed (${passed}) must not exceed total (${total})`);
  const { metaPath, meta, events } = loadRecord(dir);
  const nextMeta = { ...meta, tests: { passed, total } };
  writeJsonAtomic(metaPath, nextMeta);
  return {
    meta: nextMeta,
    events,
    summary: `sprint-log: tests ${passed}/${total}`,
  };
}

function handleCore(pos, dir, nowIso) {
  if (pos.length) throw new CliError(`core takes no arguments, got ${JSON.stringify(pos[0])}`);
  const { eventsPath, metaPath, meta, events } = loadRecord(dir);
  if (meta.coreComplete !== undefined) {
    throw new CliError(`core is already complete (${meta.coreComplete})`);
  }
  // A first try that saved the event but not the meta leaves the event last: take its time, do not add a second one.
  const last = events.at(-1);
  const at = last?.kind === 'milestone' && last.title === 'Core complete' ? last.at : null;
  const nextEvents = at ? events : [...events, { at: nowIso, kind: 'milestone', title: 'Core complete' }];
  const nextMeta = { ...meta, coreComplete: at ?? nowIso };
  writeJsonAtomic(eventsPath, nextEvents);
  writeJsonAtomic(metaPath, nextMeta);
  return {
    meta: nextMeta,
    events: nextEvents,
    summary: `sprint-log: core complete at ${nextMeta.coreComplete}`,
  };
}

function handleHidden(pos, dir) {
  if (pos.length !== 2) throw new CliError('hidden requires <found> <total>');
  const found = parseNonNegInt(pos[0], 'found');
  const total = parseNonNegInt(pos[1], 'total');
  if (found > total) throw new CliError(`hidden found (${found}) must not exceed total (${total})`);
  const { metaPath, meta, events } = loadRecord(dir);
  if (!meta.coreComplete) {
    throw new CliError('hidden cannot be recorded before core complete (run "core" first)');
  }
  const nextMeta = { ...meta, hidden: { found, total } };
  writeJsonAtomic(metaPath, nextMeta);
  return {
    meta: nextMeta,
    events,
    summary: `sprint-log: hidden ${found}/${total}`,
  };
}

function handleFinish(opts, pos, dir, nowIso) {
  if (pos.length) throw new CliError(`finish takes no positional arguments, got ${JSON.stringify(pos[0])}`);
  const { eventsPath, metaPath, meta, events } = loadRecord(dir);
  const nowText = opts['--now']?.trim();
  const title = nowText ? `Sprint finished: ${nowText}` : 'Sprint finished';
  // A first try that saved the event but not the meta leaves its milestone last: replace that one only.
  const last = events.at(-1);
  const halfSaved = last?.kind === 'milestone' && /^Sprint finished(?:: |$)/.test(last.title);
  const kept = halfSaved ? events.slice(0, -1) : events;
  const nextEvents = [...kept, { at: nowIso, kind: 'milestone', title }];
  const nextMeta = { ...meta, completed: nowIso, ...(nowText ? { now: nowText } : {}) };
  writeJsonAtomic(eventsPath, nextEvents);
  writeJsonAtomic(metaPath, nextMeta);
  return {
    meta: nextMeta,
    events: nextEvents,
    summary: `sprint-log: finished sprint at ${nowIso}`,
  };
}

// Without this, a new sprint in the same folder would quietly write into the last one's record.
function refuseFinished(dir) {
  const { meta } = loadRecord(dir);
  if (meta.completed) {
    throw new CliError(`the sprint in ${dir} finished at ${meta.completed}; start a new one with --dir <a new folder>`);
  }
}

function handleSync(pos, dir) {
  if (pos.length) throw new CliError(`sync takes no arguments, got ${JSON.stringify(pos[0])}`);
  const { meta, events } = loadRecord(dir);
  if (typeof meta.session !== 'string' || !isValidBoardId(meta.session)) {
    throw new CliError(`story-meta.json in ${dir} has no valid session id; sync requires a sprint created with "sprint-log start"`);
  }
  if (typeof meta.title !== 'string' || !meta.title.trim()) {
    throw new CliError(`story-meta.json in ${dir} is missing title`);
  }
  if (typeof meta.clock !== 'number' || !Number.isFinite(meta.clock) || meta.clock <= 0) {
    throw new CliError(`story-meta.json in ${dir} must have a positive clock`);
  }
  if (!meta.start || !meta.deadline) {
    throw new CliError(`story-meta.json in ${dir} must have start and deadline`);
  }
  return {
    meta,
    events,
    summary: `sprint-log: synced session ${meta.session}`,
  };
}

export async function run(argv, {
  env = process.env,
  cwd = process.cwd(),
  now = () => new Date(),
  out = (s) => process.stdout.write(`${s}\n`),
  err = (s) => process.stderr.write(`${s}\n`),
  timeoutMs = BOARD_TIMEOUT_MS,
  readStdin = () => fs.readFileSync(0, 'utf8'),
} = {}) {
  try {
    const parsed = parseArgs(argv);
    if (parsed.opts['--stdin']) applyStdin(parsed, readStdin());
    const { command, opts, refs, pos } = parsed;
    if (command === 'help') {
      out(HELP.trimEnd());
      return 0;
    }
    const dir = path.resolve(cwd, opts['--dir'] ?? '.');
    const nowDate = now();
    const nowIso = formatIso(nowDate);

    const handlers = {
      start: () => handleStart(opts, pos, dir, nowDate),
      acs: () => handleAcs(opts, pos, dir, err),
      met: () => handleAcStatus('met', pos, dir),
      unmet: () => handleAcStatus('not met', pos, dir),
      event: () => handleEvent(opts, refs, pos, dir, nowIso, err),
      item: () => handleItem(opts, pos, dir, nowIso),
      tests: () => handleTests(pos, dir),
      core: () => handleCore(pos, dir, nowIso),
      hidden: () => handleHidden(pos, dir),
      finish: () => handleFinish(opts, pos, dir, nowIso),
      sync: () => handleSync(pos, dir),
    };
    const result = withLock(dir, () => {
      if (command !== 'start' && command !== 'sync') refuseFinished(dir);
      return handlers[command]();
    });

    await mirrorToBoard(result.meta, result.events, {
      isStart: Boolean(result.isStart),
      dir,
      command,
      now,
      env,
      err,
      timeoutMs,
    });
    out(result.summary);
    return 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    err(`sprint-log: ${msg}`);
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

if (isMain()) {
  const code = await run(process.argv.slice(2));
  process.exit(code);
}
