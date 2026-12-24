// Headless dispatch: one role on one tool at the role's tier. The brief goes to the tool as one argv element or on
// stdin, never through a shell. ORC_TOOL_BIN_<TOOL> (e.g. ORC_TOOL_BIN_CLAUDE_CODE), then `binaries` in
// ~/.orc/config.json, override the executable; a .js/.mjs override runs under this Node, which is how the tests
// inject a stub.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

export const binEnv = (toolId) => `ORC_TOOL_BIN_${toolId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

export const isRegularFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

// Finds a real executable: ORC_TOOL_BIN_<TOOL>, then `binaries[toolId]` from config.json, then PATH. `source` says
// which. A Windows .cmd/.bat shim cannot be started without a shell, so it is not accepted (in `binaries` either). An
// ORC_TOOL_BIN_* that names a path which does not exist or is not a regular file, or a .cmd/.bat shim, carries
// `unusable` (routing skips it; an explicit --tool still tries, and the failure names the override). A `binaries` entry
// that does not exist, is not a file or is a shim is `missing` with a `reason` instead, so neither routing nor --tool
// starts it.
export function resolveExecutable(name, toolId, env = process.env, { binaries = null, configFile = null } = {}) {
  const override = env[binEnv(toolId)];
  if (override) {
    const isShim = /\.(cmd|bat)$/i.test(override);
    const hasSep = /[\\/]/.test(override);
    const unusable = isShim ? `${binEnv(toolId)} names ${override}, a .cmd/.bat shim, which cannot be started without a shell`
      : hasSep && !fs.existsSync(override) ? `${binEnv(toolId)} names ${override}, which does not exist`
      : hasSep && !isRegularFile(override) ? `${binEnv(toolId)} names ${override}, which is not a regular file` : undefined;
    const extra = { source: 'env', ...(unusable ? { unusable } : {}), ...(isShim ? { shim: override } : {}) };
    if (/\.(c|m)?js$/i.test(override)) return { command: process.execPath, pre: [override], ...extra };
    return { command: override, pre: [], ...extra };
  }
  const configured = binaries?.[toolId];
  if (configured) {
    const where = `binaries.${toolId} in ${configFile}`;
    if (!fs.existsSync(configured) || !fs.statSync(configured).isFile()) return { command: configured, pre: [], source: 'config', missing: true, reason: `${configured} (${where}) does not exist` };
    if (/\.(cmd|bat)$/i.test(configured)) return { command: configured, pre: [], source: 'config', missing: true, shim: configured, reason: `${configured} (${where}) is a .cmd/.bat shim, which cannot be started without a shell` };
    if (/\.(c|m)?js$/i.test(configured)) return { command: process.execPath, pre: [configured], source: 'config' };
    return { command: configured, pre: [], source: 'config' };
  }
  const win = process.platform === 'win32';
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  if (win && toolId === 'antigravity' && env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, 'agy', 'bin'));
  let shim = null;
  for (const d of dirs) {
    const exe = path.join(d, win ? `${name}.exe` : name);
    if (fs.existsSync(exe) && fs.statSync(exe).isFile()) return { command: exe, pre: [], source: 'PATH' };
    if (win && !shim && ['.cmd', '.bat'].some((x) => fs.existsSync(path.join(d, name + x)))) shim = path.join(d, name);
  }
  return { command: name, pre: [], source: 'PATH', missing: true, shim };
}

// The first line of `text` that says something, shortened to fit a message, or null.
export function firstLine(text) {
  const line = (text ?? '').split('\n').map((l) => l.trim()).find(Boolean);
  return line ? (line.length > 160 ? `${line.slice(0, 157)}...` : line) : null;
}

// The tool this process runs inside, by the environment variable its adapter names (`sessionEnv`), or null.
export const sessionTool = (adapters, env = process.env) => adapters.find((a) => a.sessionEnv && env[a.sessionEnv]?.trim())?.id ?? null;

// Why a planned tool cannot run, or null: no headless recipe, no model for the role's tier, settings of the user's it
// must honour and cannot read (`refused`), or no executable.
export function unavailable(plan) {
  if (plan.error) return plan.error;
  if (plan.refused) return plan.refused;
  const exe = plan.exe;
  if (exe.missing) return exe.reason ?? (exe.shim ? `only a .cmd/.bat shim at ${exe.shim}` : `${plan.command} not found on PATH`);
  return exe.unusable ?? null;
}

// The one choice of tool, shared by `brief lint` and `dispatch` so the `next:` line and the run agree: the first tool of
// the chain that is available, can take the brief and has quota left. `inSession` (the tool the caller is running in,
// or null) is picked as soon as it is reached, with no plan. `planOf(id)` gives a dispatchPlan and `quotaOf(plan)` a
// quota (tools/lib/quota.mjs). Returns {pick, plan, skipped: [{tool, reason}], warnings}; `pick` is null with none left.
export function chooseTool(chain, { planOf, quotaOf, inSession = null }) {
  const skipped = [];
  for (const id of chain) {
    if (id === inSession) return { pick: id, plan: null, skipped, warnings: [] };
    const plan = planOf(id);
    let reason = unavailable(plan) ?? argvProblem(plan);
    if (!reason) {
      const quota = quotaOf(plan);
      if (quota.state !== 'low') return { pick: id, plan, skipped, warnings: quota.failed ? [quota.reason] : [] };
      reason = quota.reason;
    }
    skipped.push({ tool: id, reason });
  }
  return { pick: null, plan: null, skipped, warnings: [] };
}

// The model and effort for one tool and tier: the tier's headless slug first, then its model; the role's effort
// first, then the tier's. Shared by dispatch and the queue.
export function tierSettings(models, toolId, tier, roleEffort) {
  const tiers = models[toolId] ?? {};
  const base = tiers[tier] ?? {};
  return { model: tiers.headless?.[tier] ?? base.model, effort: roleEffort ?? base.effort };
}

// `briefText` is the decoded brief (tools/lib/text.mjs), read once by the caller. `model` (--model) replaces the
// tier's model; `binaries` and `configFile` come from config.json. A tool that takes per-run settings (the adapter's
// headlessSettings) gets `settings: {file, forRun}`: the path is fixed here, so the printed command is the one that
// runs, and runDispatch writes the file and removes it.
export function dispatchPlan(adapter, role, models, briefText, env = process.env, { binaries = null, configFile = null, model = undefined, home = os.homedir() } = {}) {
  if (typeof adapter.headless !== 'function') return { error: `no headless recipe for ${adapter.id}` };
  const tierModel = tierSettings(models, adapter.id, role.tier, role.effort);
  if (model) tierModel.model = model;
  if (!tierModel.model) return { error: `no ${role.tier} model for ${adapter.id} in the models files (models.json, ~/.orc/models.json, models.local.json)` };
  if (tierModel.effort && adapter.headlessEfforts && !adapter.headlessEfforts.includes(tierModel.effort)) return { error: `effort "${tierModel.effort}" (the ${role.tier} tier) is not one ${adapter.id} takes (${adapter.headlessEfforts.join(', ')})` };
  const own = typeof adapter.headlessSettings === 'function' ? adapter.headlessSettings(briefText, home, { env }) : null;
  const settings = own && !own.error ? { file: path.join(os.tmpdir(), `orc-${adapter.id}-${randomBytes(6).toString('hex')}`, 'settings.json'), forRun: own.forRun } : null;
  const spec = adapter.headless(role, tierModel, briefText, ...(settings ? [{ settingsFile: settings.file }] : []));
  const exe = resolveExecutable(spec.command, adapter.id, env, { binaries, configFile });
  // What stdin carries, for the dry-run line: the brief alone (Claude Code) or the role body before it (Codex).
  const stdinHolds = spec.stdin == null ? null
    : spec.stdin === briefText ? 'the brief'
    : spec.stdin.startsWith(role.body) && spec.stdin.endsWith(briefText) ? 'the role body, then the brief'
    : 'not the brief alone';
  const reader = typeof adapter.headlessResult === 'function' ? { headlessResult: adapter.headlessResult } : {};
  return { ...spec, toolId: adapter.id, model: tierModel.model, effort: tierModel.effort ?? null, exe, argv: [...exe.pre, ...spec.args], stdinHolds, ...reader, ...(settings ? { settings } : {}), ...(own?.error ? { refused: own.error } : {}) };
}

// How much of stdout and stderr runDispatch keeps: the result object, or the reason a run failed, comes last.
export const RESULT_TAIL_BYTES = 256 * 1024;

// Why a finished headless run did no work, from the adapter's reading of its result object, or null. The adapter
// returns null when there is no result object, else {ok, status, response, error, denied, tokens} (denied: the names of
// the refused actions; tokens: a number or null).
export function headlessFailure(toolId, result) {
  if (!result) return null;
  if (!result.ok) {
    const reason = firstLine(`${result.response ?? ''}\n${result.error ?? ''}`) ?? 'no response';
    return `dispatch: ${toolId} reported ${result.status}: ${reason}${result.denied?.length ? `; denied: ${result.denied.join(', ')}` : ''}`;
  }
  if (!(result.response ?? '').trim() && result.denied?.length) return `dispatch: ${toolId} ended with a denied permission (${result.denied.join(', ')}) and no report`;
  return null;
}

// A spent quota, in the tools' own words. "You've hit your usage limit" (Codex, Claude Code) starts its line; the
// other form is Antigravity's 429 and counts only for a tool with a result object, because Codex copies its whole
// transcript to stderr and an agent's own text can hold any of these words.
const LIMIT_LINE = /^[ \t]*(?:error:[ \t]*)?you['’]ve hit your [^\n]{0,40}\blimit\b/im;
const QUOTA_LINE = /\bquota (?:reached|exceeded|exhausted)\b|\bRESOURCE_EXHAUSTED\b/i;
const lastLines = (text, n) => (text ?? '').trimEnd().split('\n').slice(-n).join('\n');

// How a run ended, for the ledger and for moving on to another tool: ok, quota, denied, error, timeout or signal. Text
// is read only when the run failed, and a timeout or signal always wins.
export function runOutcome({ code, timedOut, signalled, result = null, hasResult = false, stdoutTail = '', stderrTail = '' }) {
  if (signalled) return 'signal';
  if (timedOut) return 'timeout';
  if (code === 0) return 'ok';
  // A full report with a non-zero exit: whatever stopped the run, the work may be done, so no other tool starts over.
  if (result?.ok && result.response.trim()) return 'error';
  const said = hasResult ? [result?.error, result && !result.ok ? result.response.trim().split('\n')[0] : '', lastLines(stderrTail, 20)] : [lastLines(stdoutTail, 20), lastLines(stderrTail, 20)];
  if (said.some((t) => t && (LIMIT_LINE.test(t) || (hasResult && QUOTA_LINE.test(t))))) return 'quota';
  // An action refused earlier in a run that then failed for another reason did not end it.
  return result?.ok && result.denied.length ? 'denied' : 'error';
}

// An argv recipe cannot carry a NUL byte, and Windows caps the whole command line near 32,767 characters.
export const ARGV_LIMIT = 32000;
export function argvProblem(plan) {
  if (plan.stdin != null) return null;
  if (plan.argv.some((a) => a.includes('\0'))) return 'the brief contains a NUL byte; this tool takes the brief as a command-line argument, which cannot carry one';
  const bytes = plan.argv.reduce((n, a) => n + Buffer.byteLength(a) + 1, Buffer.byteLength(plan.exe.command));
  if (bytes > ARGV_LIMIT) return `brief is ${bytes} bytes; this tool takes the brief as a command-line argument, limit about 32,000 on Windows`;
  return null;
}

export const quote = (a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : JSON.stringify(a));
export function formatCommand(plan) {
  const lines = [`command: ${quote(plan.exe.command)} ${plan.argv.map(quote).join(' ')}`];
  lines.push(`stdin: ${plan.stdin === null || plan.stdin === undefined ? 'none' : `${Buffer.byteLength(plan.stdin)} bytes (${plan.stdinHolds})`}`);
  if (plan.refused) lines.push(`note: ${plan.refused}`);
  if (plan.exe.reason) lines.push(`note: ${plan.exe.reason}`);
  else if (plan.exe.missing) lines.push(`note: ${plan.command} not found on PATH${plan.exe.shim ? ` (only a .cmd/.bat shim at ${plan.exe.shim}; set ${binEnv(plan.toolId)} to the real executable)` : ''}`);
  else if (plan.exe.unusable) lines.push(`note: ${plan.exe.unusable}`);
  return lines.join('\n');
}

// The per-run settings, for --dry-run: where the file would be, each grant, and how many of the user's own rules it holds.
export function formatSettings(plan, run) {
  const kept = Object.entries(run.kept).map(([k, n]) => `${n} ${k}`).join(', ');
  return [`settings: ${plan.settings.file} (written for the run only, then removed; your own rules in it: ${kept})`, ...run.grants.map((g) => `grant: ${g}`)].join('\n');
}

// taskkill exit status 128 means the process was already gone.
export function killTree(child, { platform = process.platform, runSync = spawnSync, killProcess = process.kill, err = () => {} } = {}) {
  if (platform === 'win32') {
    let ok = false;
    let why;
    try {
      const r = runSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', shell: false });
      if (r?.error) why = r.error.code ?? r.error.message;
      else if (r?.status === 0 || r?.status === 128) ok = true;
      else why = `exit status ${r?.status}`;
    } catch (e) {
      why = e.code ?? e.message;
    }
    if (ok) return;
    child.kill();
    err(`dispatch: taskkill failed (${why}); killed only pid ${child.pid}, its child processes may still be running`);
  } else {
    try {
      killProcess(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

// Windows: every process as {pid, ppid, started (ms since 1970), name}, or null when they cannot be listed.
export function listProcesses({ runSync = spawnSync, env = process.env } = {}) {
  const powershell = path.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate, Name | ForEach-Object { $at = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 'none' }; '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, $at, $_.Name }";
  const r = runSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null;
  return r.stdout.split(/\r?\n/).filter(Boolean).map((l) => {
    const [pid, ppid, started, ...name] = l.split(' ');
    return { pid: Number(pid), ppid: Number(ppid), started: Number(started), name: name.join(' ') };
  });
}

// Process start times and orc's own clock readings differ by a few milliseconds.
const CLOCK_SLACK_MS = 100;

// Linux: the pids of the processes that carry `marker` in the environment they started with, or null when /proc cannot be
// read. One that belongs to another user, or hides its environment, cannot be told from a process of another program.
export function markedProcesses(marker, { procDir = '/proc' } = {}) {
  let names;
  try {
    names = fs.readdirSync(procDir).filter((n) => /^\d+$/.test(n));
    // Orc's own entry shows that this is a working /proc.
    fs.readFileSync(path.join(procDir, String(process.pid), 'environ'));
  } catch {
    return null;
  }
  return names.filter((n) => {
    try {
      const vars = fs.readFileSync(path.join(procDir, n, 'environ'), 'utf8').split('\0');
      return vars.some((v) => v.startsWith(`${RUN_VAR}=`) && v.slice(RUN_VAR.length + 1).split(':').includes(marker));
    } catch {
      return false;
    }
  }).map(Number);
}

// What may still be running of a finished run (`proc`: {pid, began, exited, marker}, times in ms), as text for a `next:` line, or
// null when nothing is. Nothing is killed: a process found here may be one the user needs.
// On Windows a child keeps its dead parent's pid, so one listing gives the tree below the run. A pid is reused, so a
// parent must also be older than its child, and the run's own children must have started while it ran. A process that
// started since then and whose parent is gone may come from a shell the run started: that is "cannot tell". Elsewhere the
// run is its own process group, and a process that started a group of its own is found by the run's marker, which every
// child inherits. Only Linux shows other processes' environments, so elsewhere an empty group is "cannot tell" too.
export function stillRunning(proc, { platform = process.platform, list = listProcesses, marked = markedProcesses, killProcess = process.kill } = {}) {
  if (platform !== 'win32') {
    try {
      killProcess(-proc.pid, 0);
      return `processes it started are still running (process group ${proc.pid})`;
    } catch (e) {
      if (e.code === 'EPERM') return `processes it started are still running (process group ${proc.pid})`;
      if (e.code !== 'ESRCH') return `orc cannot tell whether its processes have ended (${e.code ?? e.message})`;
    }
    const left = platform === 'linux' && proc.marker ? marked(proc.marker) : null;
    if (!left) return 'orc cannot tell whether its processes have ended (one may have left its process group)';
    return left.length ? `processes it started are still running (pid ${left.join(', ')})` : null;
  }
  const all = list();
  // A listing without orc itself is not a full one.
  if (!all?.some((p) => p.pid === process.pid)) return 'orc cannot tell whether its processes have ended (they could not be listed)';
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const since = proc.began - CLOCK_SLACK_MS;
  const origin = (start) => {
    const seen = new Set();
    for (let p = start; ; ) {
      if (p.pid === process.pid || p.started < since) return 'other';
      if (p.ppid === proc.pid && p.started <= proc.exited + CLOCK_SLACK_MS) return 'run';
      const parent = byPid.get(p.ppid);
      if (seen.has(p) || !parent || !(parent.started <= p.started)) return 'unknown';
      seen.add(p);
      p = parent;
    }
  };
  const named = (which) => {
    const found = all.filter((p) => origin(p) === which).map((p) => `${p.name} ${p.pid}`);
    return found.length > 10 ? `${found.slice(0, 10).join(', ')} and ${found.length - 10} more` : found.join(', ');
  };
  const own = named('run');
  if (own) return `processes it started are still running (${own})`;
  const unknown = named('unknown');
  return unknown ? `orc cannot tell whether its processes have ended (started during the run by a process that is gone: ${unknown})` : null;
}

// Marks every process of a run: the ids of this run and of the runs it was started in, joined by `:`.
const RUN_VAR = 'ORC_RUN';

// Streams the tool's output through; resolves to its exit code, or 124 after a timeout kill.
// ORC_HEADLESS=1 tells a hook the tool runs (the git guard) that nobody can answer a prompt in this run.
// Both streams are passed through unchanged while their last RESULT_TAIL_BYTES are kept. When the adapter can read its
// result object (headlessResult), a run that ends with one saying it did no work exits 1 with one stderr line. A timeout
// or signal code always wins, and output with no result object keeps the process exit code.
// `ended`, when given, is filled with how the run ended ({timedOut, signalled, startFailed, settingsFailed, outcome, denied,
// proc}, and `result`, the adapter's reading of the result object when it has one; `proc` is for stillRunning;
// `settingsFailed` is 'read' when the user's own settings could not be read for the run and 'written' when the run settings
// could not be written, so nothing started), so a caller can tell a tool's own exit code from orc's 124, 127 and 128+signal.
export async function runDispatch(plan, { timeoutSec, err = console.error, env = process.env, out = process.stdout, errOut = process.stderr, ended = null, cwd = process.cwd() } = {}) {
  const tee = { out, bytes: RESULT_TAIL_BYTES, broken: false };
  const teeErr = { out: errOut, bytes: RESULT_TAIL_BYTES, broken: false };
  const dir = plan.settings ? path.dirname(plan.settings.file) : null;
  const marker = randomBytes(8).toString('hex');
  // Only a folder this run made is removed.
  let made = false;
  let r;
  try {
    if (dir) {
      const run = plan.settings.forRun(cwd);
      if (run.error) {
        err(`dispatch: ${run.error}, so ${plan.toolId} was not started`);
        r = { code: 127, startFailed: true, settingsFailed: 'read' };
      } else {
        run.warnings.forEach((w) => err(`WARN ${w}`));
        try {
          // A new private folder: it must not exist yet, so nothing planted in the temp folder is used.
          fs.mkdirSync(dir, { mode: 0o700 });
          made = true;
          fs.writeFileSync(plan.settings.file, JSON.stringify(run.settings, null, 2), { mode: 0o600, flag: 'wx' });
        } catch (e) {
          err(`dispatch: cannot write the run settings ${plan.settings.file} (${e.code ?? e.message}), so ${plan.toolId} was not started`);
          r = { code: 127, startFailed: true, settingsFailed: 'written' };
        }
      }
    }
    const runs = [env[RUN_VAR], marker].filter(Boolean).join(':');
    r ??= await runTool(plan, { timeoutSec, err, env: { ...env, ORC_HEADLESS: '1', [RUN_VAR]: runs }, tee, teeErr });
  } finally {
    if (made) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch (e) {
        err(`WARN dispatch: could not remove ${dir} (${e.code ?? e.message}); delete it`);
      }
    }
  }
  const reads = typeof plan.headlessResult === 'function';
  let result = null;
  try {
    result = reads ? plan.headlessResult(r.tail) : null;
  } catch {
    result = null;
  }
  // isMain exits as soon as this resolves: let the passed-through output drain first (not once its reader is gone).
  for (const t of [tee, teeErr]) {
    if (!t.onError || t.broken) continue;
    await new Promise((resolve) => t.out.write('', () => resolve()));
    // A broken reader keeps the handler, so a late error cannot end orc with a stack trace.
    if (!t.broken) t.out.off('error', t.onError);
  }
  const failure = r.timedOut || r.signalled || r.code === 127 ? null : headlessFailure(plan.toolId, result);
  const code = failure ? 1 : r.code;
  const denied = result?.denied ?? [];
  if (ended) {
    const outcome = runOutcome({ code, timedOut: r.timedOut, signalled: r.signalled, result, hasResult: reads, stdoutTail: r.tail, stderrTail: r.errTail });
    Object.assign(ended, { timedOut: Boolean(r.timedOut), signalled: r.signalled ?? null, startFailed: Boolean(r.startFailed), settingsFailed: r.settingsFailed ?? null, outcome, denied, proc: r.proc ? { ...r.proc, marker } : null, ...(reads ? { result } : {}) });
  }
  if (failure) err(failure);
  else if (denied.length && !r.timedOut && !r.signalled) err(`dispatch: ${plan.toolId} was denied ${denied.join(', ')}, which can end a run early: check that the report is complete`);
  return code;
}

// Passes one stream of the child through `tee.out` chunk by chunk and keeps its end; returns a reader of that end.
function teeStream(child, stream, tee) {
  let tail = [];
  let tailLength = 0;
  // A reader that goes away (a closed pipe or terminal: EPIPE) stops the pass-through only; the tail is still kept
  // and the run ends with its own code.
  tee.onError = () => {
    if (!tee.broken) stream.resume();
    tee.broken = true;
  };
  tee.out.on('error', tee.onError);
  stream.on('data', (c) => {
    if (!tee.broken && !tee.out.write(c)) {
      stream.pause();
      tee.out.once('drain', () => stream.resume());
    }
    tail.push(c);
    tailLength += c.length;
    if (tailLength > 2 * tee.bytes) {
      tail = [Buffer.concat(tail).subarray(-tee.bytes)];
      tailLength = tail[0].length;
    }
  });
  // A grandchild that inherited the pipe would hold 'close' open after the tool itself exited: two seconds after
  // the exit, with nothing left to pass through, the pipe is closed.
  const settle = () => {
    if (stream.readableEnded || stream.destroyed) return;
    if (stream.isPaused() || stream.readableLength) setTimeout(settle, 2000).unref();
    else stream.destroy();
  };
  child.on('exit', () => setTimeout(settle, 2000).unref());
  return () => Buffer.concat(tail).subarray(-tee.bytes).toString('utf8');
}

// The spawn, timeout, kill-tree and signal handling behind runDispatch. With `capture`, stdout is collected and
// returned instead of streamed, and `captureStderr` does the same for stderr; `cwd` sets the working folder; `env`
// replaces the environment; `label` prefixes the messages; `tee: {out, bytes}` (not with `capture`) passes stdout
// through to `out` chunk by chunk and keeps its last `bytes` as `tail`, and `teeErr` (not with `captureStderr`) does so
// for stderr as `errTail`. Resolves to {code, stdout, stderr, tail, errTail, timedOut, signalled, proc}:
// code is the exit code, 124 after a timeout kill, 128+signal after Ctrl-C or a kill of orc, 127 when the tool cannot
// start. `proc` is {pid, began, exited}, times in ms, or null when nothing started.
export function runTool(plan, { timeoutSec, err = console.error, capture = false, captureStderr = false, cwd, env, label = 'dispatch', tee = null, teeErr = null, settle = false } = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    const errChunks = [];
    let tail = () => '';
    let errTail = () => '';
    let settleTimer = null;
    let proc = null;
    const cannot = (e) => {
      const hint = plan.exe.shim && plan.exe.source === 'env' ? `: ${plan.exe.shim} is a .cmd/.bat shim, which cannot be started without a shell; set ${binEnv(plan.toolId)} to the real executable`
        : plan.exe.unusable ? `: ${plan.exe.unusable}; point it at the real executable`
        : e.code === 'ENOENT' ? `: ${plan.exe.command} is not installed or not on PATH; set ${binEnv(plan.toolId)} to its full path` : `: ${e.message}`;
      err(`${label}: cannot start ${plan.exe.command}${hint}`);
    };
    const done = (code, extra = {}) => resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), stderr: Buffer.concat(errChunks).toString('utf8'), tail: tail(), errTail: errTail(), timedOut: false, signalled: null, proc, ...extra });
    let child;
    const began = Date.now();
    try {
      child = spawn(plan.exe.command, plan.argv, {
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        ...(cwd ? { cwd } : {}),
        ...(env ? { env } : {}),
        stdio: [plan.stdin == null ? 'ignore' : 'pipe', capture || tee ? 'pipe' : 'inherit', captureStderr || teeErr ? 'pipe' : 'inherit'],
      });
    } catch (e) {
      cannot(e);
      done(127, { startFailed: true });
      return;
    }
    child.on('exit', () => {
      proc = { pid: child.pid, began, exited: Date.now() };
    });
    if (capture) {
      child.stdout.on('data', (c) => chunks.push(c));
      if (settle) {
        // Opt-in for callers whose child may spawn a detached helper inheriting the pipe: two seconds after the child
        // exits, close any captured pipe that has not ended so 'close' cannot block forever.
        const closePipes = () => {
          let retry = false;
          for (const stream of [child.stdout, captureStderr ? child.stderr : null]) {
            if (!stream || stream.readableEnded || stream.destroyed) continue;
            if (stream.readableLength) retry = true;
            else stream.destroy();
          }
          if (retry) {
            settleTimer = setTimeout(closePipes, 2000);
            settleTimer.unref();
          }
        };
        child.on('exit', () => {
          settleTimer = setTimeout(closePipes, 2000);
          settleTimer.unref();
        });
      }
    } else if (tee) tail = teeStream(child, child.stdout, tee);
    if (captureStderr) child.stderr.on('data', (c) => errChunks.push(c));
    else if (teeErr) errTail = teeStream(child, child.stderr, teeErr);
    let timedOut = false;
    let signalled = null;
    // Ctrl-C or a kill of orc must not leave a detached agent running: kill the tree, then resolve with 128+signal
    // (dispatch exits with that code; bench and queue record the stop and exit 1).
    const CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129, SIGBREAK: 149 };
    const signals = process.platform === 'win32' ? ['SIGINT', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const onSignal = (sig) => {
      if (signalled) return;
      signalled = sig;
      err(`${label}: ${sig} received; killing the process tree`);
      killTree(child, { err });
    };
    for (const s of signals) process.on(s, onSignal);
    const unhook = () => signals.forEach((s) => process.off(s, onSignal));
    const timer = timeoutSec
      ? setTimeout(() => {
          timedOut = true;
          err(`${label}: timed out after ${timeoutSec}s; killing the process tree`);
          killTree(child, { err });
        }, timeoutSec * 1000)
      : null;
    child.on('error', (e) => {
      // After a timeout or signal kill began, an error is a failed kill, not a failed start. The process may have
      // survived, in which case `close` never comes, so resolve now with the timeout or signal code.
      if (settleTimer) clearTimeout(settleTimer);
      if (timedOut || signalled) {
        err(`${label}: kill failed: ${e.message}`);
        if (timer) clearTimeout(timer);
        unhook();
        done(signalled ? CODES[signalled] : 124, { timedOut, signalled });
        return;
      }
      if (timer) clearTimeout(timer);
      unhook();
      cannot(e);
      done(127, { startFailed: true });
    });
    child.on('close', (code) => {
      if (settleTimer) clearTimeout(settleTimer);
      if (timer) clearTimeout(timer);
      unhook();
      done(signalled ? CODES[signalled] : timedOut ? 124 : (code ?? 1), { timedOut, signalled });
    });
    if (plan.stdin != null) {
      child.stdin.on('error', () => {});
      child.stdin.end(plan.stdin);
    }
  });
}
