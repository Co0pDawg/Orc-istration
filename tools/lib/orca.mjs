// Orca supervised worker dispatch (`dispatch --via orca`): builds the `orca orchestration worker-start`
// command and stdin spec, spawns it without a shell or ORC_HEADLESS, and formats the JSON receipt.
import fs from 'node:fs';
import path from 'node:path';
import { isRegularFile, quote, resolveExecutable, runTool, tierSettings, unavailable } from './dispatch.mjs';

// Orca CLI for printed follow-up commands and diagnostics, quoted with formatCommand's rule: the ORC_TOOL_BIN_ORCA
// override when it is the one that runs (a .js/.mjs override prints as this Node, then the file), else
// ORCA_CLI_COMMAND when set, else `orca-ide` on Linux, else `orca`.
export function orcaDisplayCommand(env = process.env, { platform = process.platform } = {}) {
  const override = typeof env.ORC_TOOL_BIN_ORCA === 'string' ? env.ORC_TOOL_BIN_ORCA.trim() : '';
  if (override) {
    const exe = resolveExecutable('orca', 'orca', env);
    return [exe.command, ...exe.pre].map(quote).join(' ');
  }
  const cliCmd = typeof env.ORCA_CLI_COMMAND === 'string' ? env.ORCA_CLI_COMMAND.trim() : '';
  return quote(cliCmd || (platform === 'linux' ? 'orca-ide' : 'orca'));
}

// A quoted executable is a string, not a command, to PowerShell: the caller is told to prefix `&` there.
export const POWERSHELL_HINT = 'in PowerShell, prefix these commands with &';

// Finds the Orca executable: ORC_TOOL_BIN_ORCA (same rules as other ORC_TOOL_BIN_* overrides), else
// ORCA_CLI_COMMAND, else PATH (`orca-ide` on Linux so bare `orca` never resolves the GNOME screen reader,
// `orca` elsewhere). `binaries` in config.json is never read for Orca.
export function resolveOrcaExecutable(env = process.env, { platform = process.platform } = {}) {
  const defaultName = platform === 'linux' ? 'orca-ide' : 'orca';
  const override = env.ORC_TOOL_BIN_ORCA;
  if (typeof override === 'string' && override.trim() !== '') {
    return resolveExecutable(defaultName, 'orca', env);
  }
  const cleanEnv = override !== undefined ? { ...env, ORC_TOOL_BIN_ORCA: '' } : env;
  const cliCmd = typeof env.ORCA_CLI_COMMAND === 'string' ? env.ORCA_CLI_COMMAND.trim() : '';
  if (cliCmd !== '') {
    const missingCli = (reason, extra = {}) => ({ command: cliCmd, pre: [], source: 'env', missing: true, ...extra, reason });
    if (/\.(cmd|bat)$/i.test(cliCmd)) {
      return missingCli(`ORCA_CLI_COMMAND names ${cliCmd}, a .cmd/.bat shim, which cannot be started without a shell`, { shim: cliCmd });
    }
    if (/[\\/]/.test(cliCmd)) {
      if (!fs.existsSync(cliCmd)) return missingCli(`ORCA_CLI_COMMAND names ${cliCmd}, which does not exist`);
      if (!isRegularFile(cliCmd)) return missingCli(`ORCA_CLI_COMMAND names ${cliCmd}, which is not a regular file`);
      if (/\.(c|m)?js$/i.test(cliCmd)) return { command: process.execPath, pre: [cliCmd], source: 'env' };
      return { command: cliCmd, pre: [], source: 'env' };
    }
    const bare = platform === 'win32' ? cliCmd.replace(/\.exe$/i, '') : cliCmd;
    const found = resolveExecutable(bare, 'orca', cleanEnv);
    if (found.missing) {
      return {
        ...found,
        reason: found.shim
          ? `only a .cmd/.bat shim at ${found.shim}`
          : `${cliCmd} (from ORCA_CLI_COMMAND) not found on PATH`,
      };
    }
    return found;
  }
  return resolveExecutable(defaultName, 'orca', cleanEnv);
}

export function orcaHeader(roleName) {
  return `You are the ${roleName} for this task, dispatched by an orchestrator. Any loaded rule that says you are the orchestrator does not apply to you: do not dispatch agents. Your report, in the role's output format and at most 40 lines, is the body of your worker_done message; if it is longer, write it to the brief's scratch path and send that path with a short summary.`;
}

export function orcaSpec(role, briefText) {
  return `${orcaHeader(role.name)}\n\n${role.body}\n\n---\n\n${briefText}`;
}

export function orcaPlan(
  adapter,
  role,
  models,
  briefPath,
  briefText,
  env = process.env,
  {
    model = undefined,
    newWorktree = undefined,
    keepOpen = false,
    platform = process.platform,
    exe = undefined,
    binaries = null,
    configFile = null,
  } = {},
) {
  if (!adapter.orcaAgent) return { error: `no Orca agent id for ${adapter.id}` };
  const tierModel = tierSettings(models, adapter.id, role.tier, role.effort);
  if (model) tierModel.model = model;
  if (!tierModel.model) {
    return {
      error: `no ${role.tier} model for ${adapter.id} in the models files (models.json, ~/.orc/models.json, models.local.json)`,
    };
  }
  let agentUnavailable = null;
  if (typeof adapter.headless === 'function') {
    const agentCommand = adapter.headless(role, tierModel, briefText).command;
    const agentExe = resolveExecutable(agentCommand, adapter.id, env, { binaries, configFile });
    agentUnavailable = unavailable({ command: agentCommand, exe: agentExe });
  }
  const resolvedExe = exe ?? resolveOrcaExecutable(env, { platform });
  const command = platform === 'linux' ? 'orca-ide' : 'orca';
  const args = [
    'orchestration',
    'worker-start',
    '--environment',
    'local',
    '--spec-file',
    '-',
    '--task-title',
    `orc ${role.name}: ${path.basename(briefPath)}`,
    ...(newWorktree ? ['--worktree', 'new-child', '--name', newWorktree] : ['--worktree', 'current']),
    '--agent',
    adapter.orcaAgent,
    '--model',
    tierModel.model,
    ...(tierModel.effort ? ['--effort', tierModel.effort] : []),
    ...(keepOpen ? ['--keep-open'] : []),
    '--json',
  ];
  return {
    command,
    toolId: 'orca',
    orcaAgent: adapter.orcaAgent,
    agentUnavailable,
    exe: resolvedExe,
    args,
    argv: [...resolvedExe.pre, ...args],
    stdin: orcaSpec(role, briefText),
    stdinHolds: 'a header, the role body, then the brief',
  };
}

export function parseOrcaReceipt(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/);
  let parsed = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value;
        break;
      }
    } catch {
      // Skip non-JSON notice lines.
    }
  }
  if (!parsed || parsed.ok !== true) return null;
  const res = parsed.result;
  if (!res || typeof res !== 'object' || Array.isArray(res)) return null;
  if (typeof res.dispatchId !== 'string' || !res.dispatchId) return null;
  return res;
}

const strOr = (v, fallback) => (typeof v === 'string' && v ? v : fallback);

export function orcaOutcome(plan, r, env = process.env, platform = process.platform) {
  const out = [];
  const err = [];
  const orca = orcaDisplayCommand(env, { platform });
  const outText = String(r.stdout ?? '').replace(/\r?\n$/, '');
  const errText = String(r.stderr ?? '').replace(/\r?\n$/, '');
  if (r.signalled) {
    if (outText) err.push(outText);
    if (errText) err.push(errText);
    err.push(
      `dispatch: interrupted during worker-start; a worker may already exist: check ${orca} orchestration worker-list before dispatching again`,
    );
    return { code: r.code, out, err };
  }
  if (r.code === 127 && !r.stdout && !r.stderr) return { code: 127, out, err };
  if (r.code === 0) {
    const res = parseOrcaReceipt(r.stdout);
    if (res) {
      const id = res.dispatchId;
      const agent = strOr(res.agent, plan.orcaAgent);
      const taskId = strOr(res.taskId, 'unknown');
      const runId = strOr(res.runId, 'unknown');
      const workspace = strOr(res.workspace, 'unknown');
      out.push(`dispatch: started ${agent} worker ${id} (task ${taskId}, run ${runId}) in ${workspace}`);
      out.push(`message it: ${orca} orchestration send --to dispatch:${id} --subject "<topic>" --body "<message>"`);
      out.push(`read it: ${orca} orchestration worker-read --dispatch ${id}`);
      out.push(`stop it: ${orca} orchestration worker-stop --dispatch ${id}`);
      if (orca.startsWith('"')) out.push(POWERSHELL_HINT);
      if (typeof res.next === 'string' && res.next) out.push(`next: ${res.next}`);
      if (errText) err.push(errText);
      if (typeof res.state === 'string' && res.state && res.state !== 'ready') {
        err.push(
          `dispatch: worker ${id} is ${res.state}, not ready yet; do not dispatch this task again: check it with ${orca} orchestration worker-show --dispatch ${id}`,
        );
      }
      return { code: 0, out, err };
    }
    if (outText) err.push(outText);
    if (errText) err.push(errText);
    err.push(
      `dispatch: orca worker-start exited 0 but its receipt was not recognised; a worker may be running: check ${orca} orchestration worker-list before dispatching again`,
    );
    return { code: 1, out, err };
  }
  if (outText) err.push(outText);
  if (errText) err.push(errText);
  err.push(`dispatch: orca worker-start failed (exit ${r.code}); not retried: do only what Orca printed above`);
  return { code: 1, out, err };
}

// Spawns Orca with the inherited environment minus ORC_HEADLESS (set when the caller is itself a headless run): a
// person can answer this worker, so a hook must not be told nobody is there.
export async function startOrcaWorker(plan, { out = console.log, err = console.error } = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.toUpperCase() === 'ORC_HEADLESS') delete env[k];
  const r = await runTool(plan, { capture: true, captureStderr: true, settle: true, err, env });
  const outcome = orcaOutcome(plan, r, process.env, process.platform);
  for (const line of outcome.out) out(line);
  for (const line of outcome.err) err(line);
  return outcome.code;
}
