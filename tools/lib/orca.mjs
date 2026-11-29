// Orca supervised worker dispatch (`dispatch --via orca`): builds the `orca orchestration worker-start`
// command and stdin spec, spawns it without a shell or ORC_HEADLESS, and formats the JSON receipt.
import fs from 'node:fs';
import path from 'node:path';
import { resolveExecutable, tierSettings, runTool } from './dispatch.mjs';

const isRegularFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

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
    if (/\.(cmd|bat)$/i.test(cliCmd)) {
      return {
        command: cliCmd,
        pre: [],
        source: 'env',
        missing: true,
        shim: cliCmd,
        reason: `ORCA_CLI_COMMAND names ${cliCmd}, a .cmd/.bat shim, which cannot be started without a shell`,
      };
    }
    if (/[\\/]/.test(cliCmd)) {
      if (!fs.existsSync(cliCmd)) {
        return {
          command: cliCmd,
          pre: [],
          source: 'env',
          missing: true,
          reason: `ORCA_CLI_COMMAND names ${cliCmd}, which does not exist`,
        };
      }
      if (!isRegularFile(cliCmd)) {
        return {
          command: cliCmd,
          pre: [],
          source: 'env',
          missing: true,
          reason: `ORCA_CLI_COMMAND names ${cliCmd}, which is not a regular file`,
        };
      }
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
  { model = undefined, newWorktree = undefined, keepOpen = false, platform = process.platform, exe = undefined } = {},
) {
  if (!adapter.orcaAgent) return { error: `no Orca agent id for ${adapter.id}` };
  const tierModel = tierSettings(models, adapter.id, role.tier, role.effort);
  if (model) tierModel.model = model;
  if (!tierModel.model) {
    return {
      error: `no ${role.tier} model for ${adapter.id} in the models files (models.json, ~/.orc/models.json, models.local.json)`,
    };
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
    agentToolId: adapter.id,
    orcaAgent: adapter.orcaAgent,
    exe: resolvedExe,
    args,
    argv: [...resolvedExe.pre, ...args],
    stdin: orcaSpec(role, briefText),
    stdinHolds: 'a header, the role body, then the brief',
  };
}

export function parseOrcaReceipt(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.ok !== true) return null;
  const res = parsed.result;
  if (!res || typeof res !== 'object' || Array.isArray(res)) return null;
  if (typeof res.dispatchId !== 'string' || !res.dispatchId) return null;
  return res;
}

// Spawns Orca with the inherited environment unchanged (no ORC_HEADLESS: a person can answer this worker).
export async function startOrcaWorker(plan, { out = console.log, err = console.error, env = undefined } = {}) {
  const r = await runTool(plan, { capture: true, captureStderr: true, err, ...(env ? { env } : {}) });
  if (r.signalled) return r.code;
  if (r.code === 127 && !r.stdout && !r.stderr) return 127;
  if (r.code === 0) {
    const res = parseOrcaReceipt(r.stdout);
    if (res) {
      const id = res.dispatchId;
      const agent = typeof res.agent === 'string' && res.agent ? res.agent : plan.orcaAgent;
      const taskId = typeof res.taskId === 'string' && res.taskId ? res.taskId : 'unknown';
      const runId = typeof res.runId === 'string' && res.runId ? res.runId : 'unknown';
      const workspace = typeof res.workspace === 'string' && res.workspace ? res.workspace : 'unknown';
      out(`dispatch: started ${agent} worker ${id} (task ${taskId}, run ${runId}) in ${workspace}`);
      out(`message it: orca orchestration send --to dispatch:${id} --subject "<topic>" --body "<message>"`);
      out(`read it: orca orchestration worker-read --dispatch ${id}`);
      out(`stop it: orca orchestration worker-stop --dispatch ${id}`);
      if (typeof res.next === 'string' && res.next) out(`next: ${res.next}`);
      return 0;
    }
  }
  const outText = r.stdout.replace(/\r?\n$/, '');
  const errText = r.stderr.replace(/\r?\n$/, '');
  if (outText) err(outText);
  if (errText) err(errText);
  err(`dispatch: orca worker-start failed (exit ${r.code}); not retried: do only what Orca printed above`);
  return 1;
}
