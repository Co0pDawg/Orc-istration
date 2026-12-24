// The quota reader, the per-run Antigravity settings, and what `dispatch` does before a run starts and after one fails.
import { test } from 'node:test';
import { isolateHome, agyUsage, STUB_USAGE_BRANCH } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import antigravity, { scratchPath } from '../adapters/antigravity.mjs';
import { parseMarchingOrders } from '../tools/lib/brief.mjs';
import { runDispatch, runOutcome } from '../tools/lib/dispatch.mjs';
import { clock, quotaLine, readQuota } from '../tools/lib/quota.mjs';

// No test in this file can reach the real home folder, and none reads this machine's ~/.orc.
isolateHome();
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORC = path.join(REPO, 'tools', 'orc.mjs');
const tempDir = (name) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `orc-${name}-`)));
const slash = (p) => p.replace(/\\/g, '/');
const NOW = Date.parse('2026-12-23T12:00:00Z');

// ---------- the reader ----------

const usageStub = (code) => {
  const file = path.join(tempDir('usage'), 'agy.mjs');
  fs.writeFileSync(file, code);
  return { command: process.execPath, pre: [file] };
};
const printing = (text) => usageStub(`process.stdout.write(${JSON.stringify(text)});`);
const agy = (exe, model = 'gemini-helium-high', extra = {}) => readQuota({ toolId: 'antigravity', model, exe, home: tempDir('home'), env: process.env, now: NOW, ...extra });

test('antigravity quota: the model\'s own group, low under 20% of 5 hours or 5% of the week, and a spent bucket', () => {
  const state = (left, model) => agy(printing(agyUsage(left)), model).state;
  assert.equal(state({}), 'ok');
  assert.equal(state({ gemini5h: 0.2, geminiWeekly: 0.05 }), 'ok', 'at the limit is not under it');
  assert.equal(state({ gemini5h: 0.199 }), 'low');
  assert.equal(state({ geminiWeekly: 0.049 }), 'low');
  assert.equal(state({ gemini5h: 0.01 }, 'claude-opus-5-5'), 'ok', 'another group is not this model\'s');
  assert.equal(state({ other5h: 0.01 }, 'claude-opus-5-5'), 'low');
  // agy leaves a zero remaining_fraction out of its JSON.
  const spent = agy(printing(agyUsage({ gemini5h: 0 })));
  assert.equal(spent.state, 'low');
  assert.deepEqual(spent.windows.find((w) => w.name === '5h'), { name: '5h', remainingPct: 0, resetsAt: '2099-01-02T03:04:00.000Z' });
  assert.match(spent.reason, /^quota: 5-hour window 0% left, resets Jan [12] at \d{1,2}:\d\d [AP]M$/);
  assert.deepEqual(Object.keys(agy(printing(agyUsage()))), ['state', 'windows', 'reason']);
});

test('antigravity quota: an answer that cannot be read is unknown, inside the time cap, and never throws', () => {
  const broken = JSON.parse(agyUsage());
  broken.command.data.groups[0].buckets[1].remaining_fraction = 'most';
  for (const [exe, why] of [
    [printing('not json'), /no usage data/],
    [printing('{"command":{"data":{}}}'), /lists no gemini-\* bucket/],
    [printing('null'), /no usage data/],
    [printing(JSON.stringify(broken)), /bucket gemini-5h cannot be read/],
    [usageStub('process.exit(4)'), /exit 4/],
    [{ command: path.join(tempDir('gone'), 'agy.exe'), pre: [] }, /ENOENT/],
  ]) {
    const q = agy(exe);
    assert.equal(q.state, 'unknown', String(why));
    assert.match(q.reason, why);
    assert.equal(q.failed, true);
  }
  const t0 = Date.now();
  const slow = agy(usageStub('setTimeout(() => {}, 30000)'), undefined, { timeoutMs: 500 });
  assert.equal(slow.state, 'unknown');
  assert.match(slow.reason, /no answer within 0\.5 seconds/);
  assert.ok(Date.now() - t0 < 10000);
  // Nothing to read is not a failed read, so nobody is warned.
  for (const toolId of ['claude-code', 'cursor', 'toString']) assert.deepEqual(readQuota({ toolId }), { state: 'unknown', windows: [], reason: `orc cannot read a quota for ${toolId}` });
});

const SOON = NOW / 1000 + 3600;
const win = (used_percent, window_minutes, resets_at = SOON) => ({ used_percent, window_minutes, resets_at });
const limitsLine = (at, primary, secondary) => JSON.stringify({ timestamp: new Date(at).toISOString(), type: 'event_msg', payload: { type: 'token_count', rate_limits: { limit_id: 'x', primary, secondary } } });
function codexHome(files) {
  const home = tempDir('home');
  for (const [name, { lines, mtime = NOW }] of Object.entries(files)) {
    const file = path.join(home, '.codex', 'sessions', '2026', '12', '23', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join('\n'));
    fs.utimesSync(file, mtime / 1000, mtime / 1000);
  }
  return home;
}
const codex = (home, env = {}) => readQuota({ toolId: 'codex', model: 'm', home, env, now: NOW });

test('codex quota: windows are told apart by their length, whichever key holds them', () => {
  const weekly = win(94, 10080);
  const hours = win(50, 300);
  for (const pair of [[hours, weekly], [weekly, hours]]) {
    const q = codex(codexHome({ 'a.jsonl': { lines: [limitsLine(NOW, ...pair)] } }));
    assert.equal(q.state, 'ok', '6% of the week and half of the 5 hours are left');
    assert.deepEqual(Object.fromEntries(q.windows.map((w) => [w.name, w.remainingPct])), { '5h': 50, weekly: 6 });
  }
  const low = codex(codexHome({ 'a.jsonl': { lines: [limitsLine(NOW, win(10, 10080), win(81, 300))] } }));
  assert.equal(low.state, 'low');
  assert.match(low.reason, /^quota: 5-hour window 19% left, resets /);
  assert.equal(codex(codexHome({ 'a.jsonl': { lines: [limitsLine(NOW, win(96, 10080), win(0, 300))] } })).state, 'low');
});

test('codex quota: a window past its reset is full; the newest record with windows wins over file times', () => {
  const over = codex(codexHome({ 'a.jsonl': { lines: [limitsLine(NOW, win(100, 300, NOW / 1000 - 1), win(10, 10080))] } }));
  assert.equal(over.state, 'ok');
  assert.deepEqual(over.windows[0], { name: '5h', remainingPct: 100, resetsAt: null });
  const home = codexHome({
    'touched-last.jsonl': { lines: [limitsLine(NOW - 9000, win(1, 300), win(1, 10080))], mtime: NOW },
    'newest-record.jsonl': { lines: [limitsLine(NOW - 5000, win(90, 300), win(1, 10080)), limitsLine(NOW, null, null), '{"rate_limits" cut'], mtime: NOW - 60000 },
  });
  assert.equal(codex(home).state, 'low');
  assert.equal(codex(tempDir('empty'), { CODEX_HOME: path.join(home, '.codex') }).state, 'low', 'CODEX_HOME moves the folder');
  // No session yet is nothing to read; a folder that cannot be listed is a failed read.
  assert.equal(codex(tempDir('empty')).failed, undefined);
  const bad = tempDir('home');
  fs.mkdirSync(path.join(bad, '.codex'));
  fs.writeFileSync(path.join(bad, '.codex', 'sessions'), 'a file');
  assert.deepEqual([codex(bad).state, codex(bad).failed], ['unknown', true]);
});

test('reset times are local and 12-hour, with the date when it is not today', () => {
  const at = (h, m, day = 23) => new Date(2026, 11, day, h, m);
  const now = at(9, 0).getTime();
  assert.equal(clock(at(0, 5).toISOString(), now), '12:05 AM');
  assert.equal(clock(at(12, 0).toISOString(), now), '12:00 PM');
  assert.equal(clock(at(19, 53, 29).toISOString(), now), 'Dec 29 at 7:53 PM');
  const q = { state: 'low', windows: [{ name: '5h', remainingPct: 11.9, resetsAt: at(23, 30).toISOString() }, { name: 'weekly', remainingPct: 41, resetsAt: null }], reason: 'x' };
  assert.equal(quotaLine('codex', 'm', q, now), 'codex (m): low; 5-hour 11% left, resets 11:30 PM; weekly 41% left');
});

// ---------- the per-run settings ----------

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
// A main checkout and a linked worktree of it.
function linkedWorktree() {
  const base = tempDir('repo');
  const main = path.join(base, 'main');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(main, 'a.txt'), 'one\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-qm', 'base');
  const wt = path.join(base, 'wt');
  git(main, 'worktree', 'add', '-q', wt, '-b', 'work');
  return { base, main, wt };
}
const scratchBrief = (value) => `1. Goal: x\n8. **Scratch path**: ${value}\n9. Intent: n/a\n`;
const grantsFor = (cwd, value, home = tempDir('home')) => antigravity.headlessSettings(scratchBrief(value), home).forRun(cwd);

test('antigravity grants in a linked worktree: its .git, the common dir, the config files git reads, the scratch path', () => {
  const { base, main, wt } = linkedWorktree();
  const home = tempDir('home');
  const extra = path.join(tempDir('conf'), 'extra.gitconfig');
  const scratch = path.join(base, 'scratch', 'report.md');
  fs.writeFileSync(extra, '[user]\n\tname = x\n');
  git(main, 'config', 'include.path', slash(extra));
  const run = grantsFor(wt, `${scratch} for overflow.`, home);
  assert.deepEqual(run.warnings, []);
  for (const p of [path.join(wt, '.git'), path.join(main, '.git'), extra]) assert.ok(run.grants.includes(`read_file(${slash(p)})`), `${p} in ${run.grants.join('\n')}`);
  assert.deepEqual(run.grants.filter((g) => !g.startsWith('read_file(')), [`write_file(${slash(scratch)})`], 'one write, no command and no unsandboxed rule');
  assert.ok(!run.grants.some((g) => g.includes('.git/config')), 'the common dir already covers its own config');
  assert.deepEqual(run.settings, { permissions: { allow: run.grants, ask: [], deny: [] } });
  // Outside a work tree only the scratch path is left.
  assert.deepEqual(grantsFor(tempDir('plain'), `\`${slash(base)}/scratch/\``).grants, [`write_file(${slash(base)}/scratch)`]);
});

test('antigravity grants: a write never reaches a .git or a git config file, and no path is too wide', () => {
  const { base, main, wt } = linkedWorktree();
  const home = tempDir('home');
  const conf = path.join(tempDir('conf'), 'extra.gitconfig');
  fs.writeFileSync(conf, '[user]\n\tname = x\n');
  git(main, 'config', 'include.path', slash(conf));
  const other = path.join(base, 'plainfolder');
  fs.mkdirSync(other);
  const refused = {
    [path.join(wt, '.git')]: /\.git folder/,
    [`${path.join(main, '.git', 'hooks')}/`]: /\.git folder/,
    [path.join(main, '.git', 'hooks', 'pre-commit')]: /\.git folder/,
    [path.join(base, 'elsewhere', '.GIT', 'config')]: /\.git folder/,
    [`${main}/`]: /\.git folder/,
    [conf]: /git config file/,
    [`${path.dirname(conf)}/`]: /git config file/,
    [`${wt}/`]: /work folder/,
    [`${base}/`]: /work folder/,
    [`${path.parse(base).root}`]: /drive root/,
    [`${home}/`]: /home folder/,
    '~/': /home folder/,
    [`${path.dirname(home)}/`]: /home folder/,
    [path.join(base, 'a*')]: /cannot take literally/,
    [other]: /it is a folder; end it with \//,
  };
  for (const [p, why] of Object.entries(refused)) {
    const run = grantsFor(wt, `\`${p}\``, home);
    assert.deepEqual(run.grants.filter((g) => g.startsWith('write_file')), [], p);
    assert.equal(run.warnings.length, 1, `${p}: ${run.warnings.join('\n')}`);
    assert.match(run.warnings[0], why, p);
  }
  // A bare repo that holds its own worktree is an ancestor of it: not granted for reading either.
  const bare = path.join(tempDir('bare'), 'repo.git');
  git(path.dirname(bare), 'clone', '-q', '--bare', main, bare);
  const inner = path.join(bare, 'tree');
  git(bare, 'worktree', 'add', '-q', inner, 'main');
  const run = grantsFor(inner, 'none');
  assert.ok(!run.grants.includes(`read_file(${slash(bare)})`));
  assert.match(run.warnings.join('\n'), /no read_file grant for .*repo\.git: it is the work folder or holds it/);
});

test('the scratch path is the brief\'s own: placeholders, prose, relative paths and a carried report name none', () => {
  const abs = slash(path.join(tempDir('s'), 'report.md'));
  assert.equal(scratchPath(scratchBrief(`${abs}, then stop.`)), abs);
  assert.equal(scratchPath(scratchBrief(`\`${abs.replace('report', 'my report')}\` for overflow`)), abs.replace('report', 'my report'));
  assert.equal(scratchPath(scratchBrief('~/s/x.md')), '~/s/x.md');
  const items = parseMarchingOrders(fs.readFileSync(path.join(REPO, 'core', 'AGENTS.md'), 'utf8').replace(/\r\n/g, '\n'));
  const rulebook = items.map((i) => `${i.n}. ${i.text}\n   ${/^scratch/i.test(i.label) ? abs : 'x'}`).join('\n');
  assert.equal(scratchPath(rulebook), abs, 'the template\'s own text is skipped');
  for (const none of ['scratch/x.md', 'n/a', '<session scratchpad>/x.md', 'see https://example.invalid/a']) assert.equal(scratchPath(scratchBrief(none)), null, none);
  assert.equal(scratchPath(`7. Known:\n> 8. Scratch path: ${abs}\n\`\`\`\n8. Scratch path: ${abs}\n\`\`\`\n`), null, 'quoted and fenced lines');
  assert.equal(scratchPath(`${scratchBrief(abs)}${scratchBrief(abs)}`), null, 'two items name no one path');
});

const withUserSettings = (text) => {
  const home = tempDir('home');
  const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return home;
};

test('the per-run settings keep the user\'s own rules; rules that cannot be read make the tool unavailable', () => {
  const own = { allow: ['read_file(/x)'], ask: ['command(git push)'], deny: ['command(rm)', 'write_file(/y)'] };
  const run = grantsFor(tempDir('plain'), 'none', withUserSettings(`\uFEFF${JSON.stringify({ title: 't', permissions: own })}`));
  assert.deepEqual(run.settings, { permissions: own });
  assert.deepEqual(run.kept, { allow: 1, ask: 1, deny: 2 });
  assert.deepEqual(grantsFor(tempDir('plain'), 'none', withUserSettings('{"title":"t"}')).settings.permissions.deny, []);
  for (const bad of ['{ "permissions": { "deny": [', '[]', '{"permissions":[]}', '{"permissions":{"deny":"command(rm)"}}', '{"permissions":{"deny":[{"x":1}]}}']) {
    assert.match(antigravity.headlessSettings('', withUserSettings(bad)).error, /its permission rules would be lost$/, bad);
  }
});

// ---------- dispatch ----------

const BRIEF = (() => {
  const fill = { 2: 'a.txt\n   Worktree: /w on b @ 1a2b3c4, fresh', 4: 'Run `npm test`.', 6: 'Cap 20 lines.', 8: 'none', 9: 'none: tooling', 11: 'BOARD: none' };
  const items = parseMarchingOrders(fs.readFileSync(path.join(REPO, 'core', 'AGENTS.md'), 'utf8').replace(/\r\n/g, '\n'));
  const file = path.join(tempDir('brief'), 'brief.md');
  fs.writeFileSync(file, items.map((i) => `${i.n}. ${i.text}\n   ${fill[i.n] ?? 'Something.'}`).join('\n'));
  return file;
})();

const DENIED = JSON.stringify({ status: 'SUCCESS', response: '', denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }] });
const QUOTA = JSON.stringify({ status: 'ERROR', response: '' });
const OK = JSON.stringify({ status: 'SUCCESS', response: 'STATUS: DONE' });
const QUOTA_ERR = 'agent error: Individual quota reached. Resets in 3h. (429)\n';
const CODEX_ERR = 'ERROR: You\u2019ve hit your usage limit. Try again at 2:00 AM.\n';

// A stub agent: notes its start (and its --settings file's content), runs `act`, prints and exits.
function agent({ out = '', err = '', exit = 0, act = '' }) {
  const dir = tempDir('agent');
  const file = path.join(dir, 'agent.mjs');
  fs.writeFileSync(file, `import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
${STUB_USAGE_BRANCH}const at = process.argv.indexOf('--settings');
const settings = at < 0 ? null : { file: process.argv[at + 1], text: fs.readFileSync(process.argv[at + 1], 'utf8') };
fs.appendFileSync(${JSON.stringify(path.join(dir, 'starts.txt'))}, JSON.stringify(settings) + '\\n');
${act}
fs.writeSync(1, ${JSON.stringify(out)});
fs.writeSync(2, ${JSON.stringify(err)});
process.exit(${exit});
`);
  const log = path.join(dir, 'starts.txt');
  return { file, starts: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
}

// orc in a child with a scratch home, state home and temp folder; `tools` maps a tool id to its stub.
function setup({ tools = {}, chain = Object.keys(tools), cwd = tempDir('cwd'), env = {}, home = tempDir('home') }) {
  const data = tempDir('data');
  const temp = tempDir('temp');
  const binaries = Object.fromEntries(Object.entries(tools).map(([id, a]) => [id, a.file ?? a]));
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ version: 1, binaries, routing: Object.fromEntries(['builder', 'scout', 'refuter', 'debugger'].map((r) => [r, chain])) }));
  const full = { ...process.env };
  for (const k of Object.keys(full)) if (/^(ORC_|CLAUDECODE$|CLAUDE_CODE_SESSION_ID$|CODEX_HOME$)/i.test(k)) delete full[k];
  Object.assign(full, { HOME: home, USERPROFILE: home, ORC_DATA_DIR: data, TEMP: temp, TMP: temp, TMPDIR: temp }, env);
  const run = (...argv) => {
    const r = spawnSync(process.execPath, [ORC, ...argv], { cwd, env: full, encoding: 'utf8', timeout: 60000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const ledger = path.join(data, 'usage', 'dispatches.jsonl');
  return {
    cwd, temp, env: full, run,
    dispatch: (role, ...argv) => run('dispatch', '--role', role, '--brief', BRIEF, ...argv),
    ledger: () => (fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
  };
}
const nextLine = (err) => err.trim().split('\n').at(-1);

test('dispatch writes the run settings to the temp folder and removes them, after a timeout too; a dry run writes nothing', () => {
  const { wt } = linkedWorktree();
  const deny = 'command(rm)';
  const home = withUserSettings(JSON.stringify({ permissions: { deny: [deny] } }));
  const ok = agent({ out: OK });
  const s = setup({ tools: { antigravity: ok }, cwd: wt, home });
  const dry = s.dispatch('builder', '--dry-run');
  assert.equal(dry.code, 0, dry.err);
  assert.ok(dry.out.includes(`\ngrant: read_file(${slash(path.join(wt, '.git'))})\n`), dry.out);
  assert.match(dry.out, /^settings: .*settings\.json \(written for the run only, then removed; your own rules in it: 0 allow, 0 ask, 1 deny\)$/m);
  assert.deepEqual([ok.starts(), fs.readdirSync(s.temp)], [[], []]);
  const real = s.dispatch('builder');
  assert.equal(real.code, 0, real.err);
  assert.equal(real.out.split('\n').length, 3, 'only the command: and stdin: lines come before the report');
  const [used] = ok.starts();
  assert.ok(used.file.startsWith(s.temp), used.file);
  assert.deepEqual(JSON.parse(used.text).permissions.deny, [deny]);
  assert.ok(JSON.parse(used.text).permissions.allow.includes(`read_file(${slash(path.join(wt, '.git'))})`));
  assert.deepEqual(fs.readdirSync(s.temp), [], 'removed when the run ends');
  const slow = setup({ tools: { antigravity: agent({ act: 'await new Promise((r) => setTimeout(r, 30000));' }) }, cwd: wt });
  assert.equal(slow.dispatch('builder', '--timeout', '3').code, 124);
  assert.deepEqual(fs.readdirSync(slow.temp), [], 'and after a timeout');
});

test('runDispatch removes the run settings after a signal, on every platform', async () => {
  const file = path.join(tempDir('sig'), 'run', 'settings.json');
  const ready = path.join(tempDir('sig'), 'ready');
  const plan = {
    toolId: 'antigravity', stdin: null, exe: { command: process.execPath },
    argv: ['-e', 'require("fs").writeFileSync(process.argv[1], ""); setTimeout(() => {}, 30000)', ready],
    settings: { file, forRun: () => ({ settings: {}, warnings: [] }) },
  };
  const ended = {};
  const running = runDispatch(plan, { err: () => {}, ended });
  for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(fs.existsSync(file));
  process.emit('SIGINT', 'SIGINT');
  assert.equal(await running, 130);
  assert.equal(ended.outcome, 'signal');
  assert.equal(fs.existsSync(path.dirname(file)), false);
});

test('dispatch removes the run settings when orc is told to stop', { skip: process.platform === 'win32' && 'POSIX signals', timeout: 60000 }, async () => {
  const slow = agent({ act: 'await new Promise((r) => setTimeout(r, 30000));' });
  const s = setup({ tools: { antigravity: slow } });
  const child = spawn(process.execPath, [ORC, 'dispatch', '--role', 'builder', '--brief', BRIEF], { cwd: s.cwd, env: s.env, stdio: 'ignore' });
  for (let i = 0; i < 100 && !slow.starts().length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.readdirSync(s.temp).length, 1);
  child.kill('SIGTERM');
  assert.equal(await new Promise((r) => child.on('close', r)), 143);
  assert.deepEqual(fs.readdirSync(s.temp), []);
});

test('unreadable user rules skip Antigravity in a chain and refuse it with --tool', () => {
  const agyStub = agent({ out: OK });
  const other = agent({ out: 'report' });
  const s = setup({ tools: { antigravity: agyStub, codex: other }, home: withUserSettings('{ nope') });
  const r = s.dispatch('scout');
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /^dispatch: antigravity unavailable \(.*settings\.json is not valid JSON.*its permission rules would be lost\); falling back to codex$/m);
  const lint = s.run('brief', 'lint', BRIEF, '--role', 'scout', '--from', 'claude-code');
  assert.match(lint.err, /codex runs: antigravity unavailable: .*its permission rules would be lost/);
  const explicit = s.dispatch('scout', '--tool', 'antigravity');
  assert.equal(explicit.code, 1);
  assert.match(explicit.err, /^cannot run antigravity: .*its permission rules would be lost$/m);
  assert.deepEqual([agyStub.starts().length, other.starts().length], [0, 1]);
});

test('a low quota skips the tool in lint and dispatch alike, and only warns with --tool', () => {
  const first = agent({ out: OK });
  const second = agent({ out: 'report' });
  const s = setup({ tools: { antigravity: first, codex: second }, env: { STUB_USAGE: agyUsage({ gemini5h: 0.1 }) } });
  const why = String.raw`quota: 5-hour window 10% left, resets Jan [12] at \d{1,2}:\d\d [AP]M`;
  const lint = s.run('brief', 'lint', BRIEF, '--role', 'scout', '--from', 'claude-code');
  assert.match(lint.err, new RegExp(`codex runs: antigravity unavailable: ${why}`));
  const r = s.dispatch('scout');
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, new RegExp(`^dispatch: antigravity unavailable \\(${why}\\); falling back to codex$`, 'm'));
  assert.deepEqual([first.starts().length, second.starts().length], [0, 1]);
  const explicit = s.dispatch('scout', '--tool', 'antigravity');
  assert.equal(explicit.code, 0, explicit.err);
  assert.match(explicit.err, new RegExp(`^WARN antigravity: ${why}$`, 'm'));
  assert.equal(first.starts().length, 1);
});

test('an unknown quota never blocks: one WARN when the read failed, and the tool runs', () => {
  const first = agent({ out: OK });
  const s = setup({ tools: { antigravity: first, codex: agent({}) }, env: { STUB_USAGE: 'no json' } });
  const lint = s.run('brief', 'lint', BRIEF, '--role', 'scout', '--from', 'claude-code');
  assert.match(lint.err, /^WARN agy usage printed no usage data\nnext: dispatch the scout with `orc dispatch .*\(routing: antigravity, then codex\)/);
  const r = s.dispatch('scout');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, 'WARN antigravity: agy usage printed no usage data\nnext: read the report\n');
  assert.equal(first.starts().length, 1);
});

test('quota: one line per dispatchable tool; exit 3 only when the named tool is low', () => {
  const s = setup({ tools: { antigravity: agent({}) }, env: { STUB_USAGE: agyUsage({ geminiWeekly: 0.01 }) } });
  const all = s.run('quota');
  assert.equal(all.code, 0, all.err);
  assert.match(all.out, /^antigravity \(gemini-\S+\): low; weekly 1% left, resets .*; 5-hour 90% left, resets .*\nclaude-code \(\S+\): unknown; .*\ncodex \(\S+\): unknown; no Codex session on this machine yet\n$/);
  assert.equal(s.run('quota', '--tool', 'antigravity').code, 3);
  assert.equal(s.run('quota', '--tool', 'codex').code, 0);
  assert.equal(s.run('quota', '--tool', 'cursor').code, 0);
  const json = s.run('quota', '--tool', 'antigravity', '--json');
  assert.equal(json.code, 3);
  const [row] = JSON.parse(json.out);
  assert.deepEqual(Object.keys(row), ['tool', 'model', 'state', 'windows', 'reason']);
  assert.equal(row.state, 'low');
  assert.equal(s.run('quota', '--tool', 'nosuch').code, 1);
  assert.equal(s.run('quota', 'extra').code, 1);
});

test('a read-only role goes on after a quota stop, a denial or a failed start; every run has its own ledger line', () => {
  for (const [how, stub, said] of [
    ['quota', { out: QUOTA, err: QUOTA_ERR }, 'stopped on its quota'],
    ['quota', { out: JSON.stringify({ status: 'ERROR', response: '', error: 'Individual quota reached' }) }, 'stopped on its quota'],
    ['denied', { out: DENIED }, 'was denied read_file'],
  ]) {
    const next = agent({ out: 'report' });
    const s = setup({ tools: { antigravity: agent(stub), codex: next } });
    const r = s.dispatch('scout');
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, new RegExp(`^dispatch: antigravity ${said}; going on to codex$`, 'm'));
    assert.equal(r.err.match(/^next: /gm).length, 1, 'one next: line');
    assert.equal(r.out.match(/^command: /gm).length, 2);
    assert.deepEqual(s.ledger().map((e) => [e.tool, e.outcome, e.denied, e.exit]), [['antigravity', how, how === 'denied' ? ['read_file'] : [], 1], ['codex', 'ok', [], 0]]);
  }
  // Codex says it on stderr, and with no tool left the run's own code and next: line stand.
  const s = setup({ tools: { codex: agent({ err: CODEX_ERR, exit: 1 }) } });
  const last = s.dispatch('scout');
  assert.equal(last.code, 1);
  assert.match(nextLine(last.err), /^next: the run failed: retry only once its cause changed/);
  assert.equal(s.ledger()[0].outcome, 'quota');
  const bad = path.join(tempDir('bad'), 'bad.exe');
  fs.writeFileSync(bad, 'not a program');
  const ran = agent({ out: 'report' });
  const start = setup({ tools: { antigravity: bad, codex: ran } });
  const r = start.dispatch('builder');
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /^dispatch: antigravity could not start; going on to codex$/m);
  assert.deepEqual(start.ledger().map((e) => e.tool), ['codex'], 'a run that never started is not recorded');
});

test('no other tool is tried after a timeout or an ordinary failure, whatever the output says', () => {
  const said = `fs.writeSync(1, ${JSON.stringify(`${QUOTA}\n`)}); fs.writeSync(2, ${JSON.stringify(QUOTA_ERR)});`;
  for (const [stub, args, code, outcome] of [
    [{ act: `${said} await new Promise((r) => setTimeout(r, 30000));` }, ['--timeout', '3'], 124, 'timeout'],
    [{ out: JSON.stringify({ status: 'ERROR', response: 'the tests are red' }) }, [], 1, 'error'],
    [{ out: OK, exit: 5 }, [], 5, 'error'],
  ]) {
    const next = agent({ out: 'report' });
    const s = setup({ tools: { antigravity: agent(stub), codex: next } });
    const r = s.dispatch('scout', ...args);
    assert.equal(r.code, code, r.err);
    assert.equal(next.starts().length, 0, outcome);
    assert.deepEqual(s.ledger().map((e) => e.outcome), [outcome]);
  }
});

test('runOutcome: a timeout or signal wins, success is never a quota stop, and an agent\'s own words are not one', () => {
  const base = { code: 1, stderrTail: CODEX_ERR };
  assert.equal(runOutcome(base), 'quota');
  assert.equal(runOutcome({ ...base, timedOut: true }), 'timeout');
  assert.equal(runOutcome({ ...base, signalled: 'SIGINT' }), 'signal');
  assert.equal(runOutcome({ ...base, code: 0 }), 'ok');
  assert.equal(runOutcome({ code: 1, stdoutTail: "You've hit your weekly limit \u00b7 resets 3am" }), 'quota');
  assert.equal(runOutcome({ code: 1, stderrTail: 'I tested the "Individual quota reached" case\nit says you\u2019ve hit your usage limit' }), 'error');
  assert.equal(runOutcome({ code: 1, stderrTail: `${CODEX_ERR}${'line\n'.repeat(30)}` }), 'error', 'only the end of the output counts');
});

test('a writer goes on only when the tree is as it was; otherwise it stops and names the files', () => {
  const { wt } = linkedWorktree();
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'from before\n');
  const go = (act, cwd = wt) => {
    const next = agent({ out: 'STATUS: DONE' });
    const s = setup({ tools: { antigravity: agent({ out: DENIED, act }), codex: next }, cwd });
    return { r: s.dispatch('builder'), started: next.starts().length };
  };
  const clean = go('');
  assert.deepEqual([clean.r.code, clean.started], [0, 1], clean.r.err);
  const stops = (act, files, cwd) => {
    const { r, started } = go(act, cwd);
    assert.deepEqual([r.code, started], [1, 0], r.err);
    assert.ok(nextLine(r.err).startsWith(`next: antigravity was denied read_file after ${files}: do not start over; write a verify-and-finish brief`), r.err);
    assert.match(nextLine(r.err), /on this same tree$/);
  };
  stops("fs.appendFileSync('a.txt', 'two\\n'); fs.mkdirSync('sub'); fs.writeFileSync('sub/new.txt', 'x');", 'changing a.txt, sub/new.txt');
  stops("fs.appendFileSync('dirty.txt', 'more\\n');", 'changing dirty.txt');
  // A commit leaves git status and git diff as they were.
  stops("fs.writeFileSync('c.txt', 'x'); execFileSync('git', ['add', 'c.txt']); execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'work', '--', 'c.txt']);", 'changing c.txt');
  stops('', 'it may have changed files (the tree could not be compared)', tempDir('plain'));
  // A read-only role is not held to it.
  const next = agent({ out: 'report' });
  const s = setup({ tools: { antigravity: agent({ out: DENIED, act: "fs.writeFileSync('probe.txt', 'x');" }), codex: next }, cwd: wt });
  assert.equal(s.dispatch('refuter').code, 0);
  assert.equal(next.starts().length, 1);
});

test('inside Claude Code a chain that reaches claude-code starts nothing and exits 3, before or after a failed run', () => {
  const env = { CLAUDE_CODE_SESSION_ID: 'sess-1' };
  const claude = agent({ out: 'report' });
  const inSession = /^next: dispatch the (scout|builder) in-session by its roster name with this same brief/;
  const first = setup({ tools: { 'claude-code': claude, codex: agent({}) }, env });
  const r = first.dispatch('builder');
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, inSession);
  assert.equal(r.out, '');
  const denied = agent({ out: DENIED });
  const after = setup({ tools: { antigravity: denied, 'claude-code': claude }, env });
  const r2 = after.dispatch('scout');
  assert.equal(r2.code, 3, r2.err);
  assert.match(nextLine(r2.err), inSession);
  assert.equal(denied.starts().length, 1);
  assert.equal(claude.starts().length, 0);
  assert.equal(first.dispatch('scout', '--tool', 'claude-code').code, 0, 'an explicit --tool still runs');
  assert.equal(claude.starts().length, 1);
  const outside = setup({ tools: { 'claude-code': claude } });
  assert.equal(outside.dispatch('scout').code, 0, 'and so does a chain outside Claude Code');
  assert.equal(claude.starts().length, 2);
});
