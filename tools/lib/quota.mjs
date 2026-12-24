// What is left of a tool's usage quota, read before a run starts: `agy usage --json` for Antigravity, the newest
// `rate_limits` in Codex's own session files. Read-only, capped at 10 seconds, and never throws: a quota that cannot be
// read is `unknown`, which blocks nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { firstLine } from './dispatch.mjs';

export const QUOTA_TIMEOUT_MS = 10000;
// A window is low when less than this percentage is left; a window of another length is shown, never judged.
const LOW_UNDER = { '5h': 20, weekly: 5 };
const TITLE = { '5h': '5-hour', weekly: 'weekly' };
// Codex: how many of the newest session files are read, and how much of each one's end.
const CODEX_FILES = 5;
const CODEX_TAIL_BYTES = 1024 * 1024;

// Every field of a bucket in `agy usage --json` (agy 1.6.3).
const BUCKET_FIELDS = ['id', 'name', 'description', 'window', 'remaining_fraction', 'reset_time'];

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const unknown = (reason, windows = []) => ({ state: 'unknown', windows, reason });
// A read that should have worked: callers warn about it, unlike a tool with nothing to read.
const failed = (reason, windows = []) => ({ ...unknown(reason, windows), failed: true });

// `iso` as local 12-hour time, with the date when it is not today: `12:32 AM`, `Dec 29 at 7:53 PM`.
export function clock(iso, now = Date.now()) {
  const d = new Date(iso);
  const time = `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
  if (d.toDateString() === new Date(now).toDateString()) return time;
  return `${d.toLocaleDateString('en-US', { month: 'short' })} ${d.getDate()} at ${time}`;
}

const left = (w) => `${Math.floor(w.remainingPct + 1e-6)}% left`;
const resets = (w, now) => (w.resetsAt ? `resets ${clock(w.resetsAt, now)}` : null);

function judge(windows, now) {
  const low = windows.filter((w) => w.remainingPct < LOW_UNDER[w.name]);
  if (low.length) return { state: 'low', windows, reason: `quota: ${low.map((w) => [`${TITLE[w.name]} window ${left(w)}`, resets(w, now)].filter(Boolean).join(', ')).join('; ')}` };
  if (!windows.some((w) => Object.hasOwn(LOW_UNDER, w.name))) return failed('no 5-hour or weekly window in the answer', windows);
  return { state: 'ok', windows, reason: null };
}

// The line `quota` prints: `codex (gpt-6.3-astra): low; 5-hour 11% left, resets 12:32 AM; weekly 41% left, ...`.
export function quotaLine(toolId, model, q, now = Date.now()) {
  const windows = q.windows.map((w) => [`${TITLE[w.name] ?? w.name} ${left(w)}`, resets(w, now)].filter(Boolean).join(', '));
  return `${toolId}${model ? ` (${model})` : ''}: ${[q.state, ...windows, ...(q.state === 'unknown' ? [q.reason] : [])].join('; ')}`;
}

function antigravityQuota({ model, exe, env, now, timeoutMs }) {
  if (!model) return unknown('no model named, and each model group has its own quota');
  if (!exe || exe.missing || exe.unusable) return unknown(exe?.reason ?? exe?.unusable ?? 'agy not found');
  const r = spawnSync(exe.command, [...exe.pre, 'usage', '--json'], { encoding: 'utf8', env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 });
  const said = firstLine(r.stderr);
  const bad = (reason) => failed(said ? `${reason}: ${said}` : reason);
  if (r.error?.code === 'ETIMEDOUT') return bad(`agy usage gave no answer within ${timeoutMs / 1000} seconds`);
  if (r.error || r.status !== 0) return bad(`agy usage failed (${r.error?.code ?? `exit ${r.status}`})`);
  let groups;
  try {
    groups = JSON.parse(r.stdout).command.data.groups;
  } catch {
    return bad('agy usage printed no usage data');
  }
  const prefix = /^gemini/i.test(model) ? 'gemini-' : '3p-';
  const all = (Array.isArray(groups) ? groups : []).flatMap((g) => (Array.isArray(g?.buckets) ? g.buckets : []));
  // A bucket without the field is spent (below); an answer with none at all, and a field orc does not know, renamed it.
  if (all.some((b) => Object.keys(b ?? {}).some((k) => !BUCKET_FIELDS.includes(k))) && !all.some((b) => Object.hasOwn(b ?? {}, 'remaining_fraction'))) return bad('agy usage names no remaining_fraction');
  const buckets = all.filter((b) => typeof b?.id === 'string' && b.id.startsWith(prefix));
  const windows = [];
  for (const b of buckets) {
    const reset = Date.parse(b.reset_time);
    // agy leaves a zero `remaining_fraction` out of its JSON (`omitempty`), so a bucket in use that names none is spent.
    const fraction = Number.isFinite(b.remaining_fraction) ? b.remaining_fraction : b.remaining_fraction === undefined && Number.isFinite(reset) ? 0 : null;
    if (fraction === null || typeof b.window !== 'string') return bad(`agy usage: bucket ${b.id} cannot be read`);
    windows.push({ name: b.window, remainingPct: fraction * 100, resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null });
  }
  return windows.length ? judge(windows, now) : bad(`agy usage lists no ${prefix}* bucket`);
}

// The .jsonl files below `dir`, newest first. Only names and times are read here, never the files.
function newestSessions(dir, deadline) {
  const found = [];
  const walk = (d) => {
    if (Date.now() > deadline) throw new Error('out of time');
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl')) found.push({ file: p, at: fs.statSync(p).mtimeMs });
    }
  };
  walk(dir);
  return found.sort((a, b) => b.at - a.at).slice(0, CODEX_FILES).map((f) => f.file);
}

function tailOf(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const buf = Buffer.alloc(Math.min(size, bytes));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

const codexWindow = (minutes) => (Math.abs(minutes - 300) <= 5 ? '5h' : Math.abs(minutes - 10080) <= 60 ? 'weekly' : `${minutes}-minute`);

function codexQuota({ env, home, now, timeoutMs }) {
  const dir = path.join(env.CODEX_HOME?.trim() || path.join(home, '.codex'), 'sessions');
  if (!fs.existsSync(dir)) return unknown('no Codex session on this machine yet');
  const deadline = Date.now() + timeoutMs;
  let newest = null;
  let unread = false;
  for (const file of newestSessions(dir, deadline)) {
    if (Date.now() > deadline) throw new Error('out of time');
    for (const line of tailOf(file, CODEX_TAIL_BYTES).split('\n')) {
      if (!line.includes('"rate_limits"')) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue; // cut off by the tail, or still being written
      }
      const limits = o.payload?.rate_limits;
      const at = Date.parse(o.timestamp);
      // Which window is `primary` is not fixed: the length says which is which. A record with neither is skipped.
      const windows = (isObject(limits) ? [limits.primary, limits.secondary] : []).filter((w) => Number.isFinite(w?.used_percent) && Number.isFinite(w?.window_minutes));
      // A record whose windows are null has nothing to say; one in any other form is one orc cannot read.
      if (isObject(limits) && !windows.length && !(('primary' in limits || 'secondary' in limits) && !limits.primary && !limits.secondary)) unread = true;
      if (windows.length && Number.isFinite(at) && (!newest || at >= newest.at)) newest = { at, windows };
    }
  }
  if (!newest) return unread ? failed('the newest Codex sessions hold rate limits in a form orc does not know') : unknown('no rate limits in the newest Codex sessions');
  return judge(newest.windows.map((w) => {
    const reset = Number.isFinite(w.resets_at) ? w.resets_at * 1000 : null;
    const over = reset !== null && reset <= now;
    return { name: codexWindow(w.window_minutes), remainingPct: over ? 100 : 100 - w.used_percent, resetsAt: reset === null || over ? null : new Date(reset).toISOString() };
  }), now);
}

const READERS = { antigravity: antigravityQuota, codex: codexQuota };

// {state: 'ok'|'low'|'unknown', windows: [{name, remainingPct, resetsAt}], reason} for one tool and model; `failed` is
// set when a read that should have worked did not. `exe` is the tool's resolved executable (resolveExecutable).
export function readQuota({ toolId, model = null, exe = null, env = process.env, home = os.homedir(), now = Date.now(), timeoutMs = QUOTA_TIMEOUT_MS }) {
  const reader = Object.hasOwn(READERS, toolId) ? READERS[toolId] : null;
  if (!reader) return unknown(`orc cannot read a quota for ${toolId}`);
  try {
    return reader({ model, exe, env, home, now, timeoutMs });
  } catch (e) {
    return failed(`the ${toolId} quota could not be read (${e instanceof Error && 'code' in e ? e.code : e instanceof Error ? e.message : 'error'})`);
  }
}
