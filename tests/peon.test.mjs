// The peon-ping hook wrappers in extras/peon (Windows PowerShell only).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PEON = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extras', 'peon');
const skip = process.platform !== 'win32' && 'Windows PowerShell only';

// A throwaway home whose peon.ps1 records the hook JSON it was given instead of playing a sound.
function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-peon-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const dir = path.join(home, '.claude', 'hooks', 'peon-ping');
  fs.mkdirSync(dir, { recursive: true });
  const played = path.join(home, 'played.json');
  fs.writeFileSync(path.join(dir, 'peon.ps1'), `$r = New-Object IO.StreamReader ([Console]::OpenStandardInput()), ([Text.Encoding]::UTF8)\n[IO.File]::WriteAllText('${played}', $r.ReadToEnd())\n`);
  const sleeper = path.join(home, 'sleeper.mjs');
  fs.writeFileSync(sleeper, 'setTimeout(() => {}, 60000);\n');
  // Stands in for the claude process that CLAUDE_PID names.
  const claude = (...args) => {
    const child = spawn(process.execPath, [sleeper, ...args], { stdio: 'ignore', windowsHide: true });
    t.after(() => child.kill());
    return String(child.pid);
  };
  const run = (script, args, event, extra = {}) => {
    const env = { ...process.env, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2), USERPROFILE: home, TEMP: home, TMP: home, PEON_NAG_SECONDS: '1' };
    for (const k of ['ORC_HEADLESS', 'CLAUDE_PID']) delete env[k];
    Object.assign(env, { CLAUDE_CODE_ENTRYPOINT: 'orca' }, extra);
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(PEON, script), ...args], { env, input: JSON.stringify(event), encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
  };
  const hook = (event, extra) => {
    fs.rmSync(played, { force: true });
    run('peon-hook.ps1', [], event, extra);
    return fs.existsSync(played) ? JSON.parse(fs.readFileSync(played, 'utf8')) : null;
  };
  return { home, claude, run, hook };
}

const stop = (...tasks) => ({ hook_event_name: 'Stop', session_id: 's1', last_assistant_message: 'done \u2713', background_tasks: tasks });

test('peon-hook: a Stop plays only when no subagent is still running', { skip }, (t) => {
  const { hook } = setup(t);
  assert.deepEqual(hook(stop()), stop(), 'the hook JSON reaches peon.ps1 unchanged');
  assert.equal(hook(stop({ type: 'subagent', status: 'running' })), null);
  assert.ok(hook(stop({ type: 'shell', status: 'running' })), 'a background shell does not silence it');
  assert.ok(hook({ ...stop({ type: 'subagent', status: 'running' }), hook_event_name: 'PermissionRequest' }), 'an approval still plays');
});

test('peon-hook: headless runs are silent even with an inherited entrypoint', { skip }, (t) => {
  const { hook, claude } = setup(t);
  assert.equal(hook(stop(), { CLAUDE_PID: claude('-p', '--model', 'x') }), null);
  assert.equal(hook(stop(), { CLAUDE_PID: claude('--print') }), null);
  assert.equal(hook(stop(), { ORC_HEADLESS: '1' }), null);
  assert.equal(hook(stop(), { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), null);
  assert.ok(hook(stop(), { CLAUDE_PID: claude('--permission-prompt-tool=stdio', 'explain the -p flag') }), 'an interactive session plays');
});

test('peon-nag: no replay loop starts for a headless run', { skip }, (t) => {
  const { home, run, claude } = setup(t);
  const ask = { hook_event_name: 'PermissionRequest', session_id: 's1', transcript_path: '' };
  const marker = path.join(home, 'peon-nag', 's1.id');
  run('peon-nag.ps1', ['-Mode', 'start'], ask, { CLAUDE_PID: claude('-p') });
  assert.equal(fs.existsSync(marker), false);
  run('peon-nag.ps1', ['-Mode', 'start'], ask, { CLAUDE_PID: claude('--verbose') });
  assert.equal(fs.existsSync(marker), true);
  run('peon-nag.ps1', ['-Mode', 'stop'], ask);
  assert.equal(fs.existsSync(marker), false);
});
