// The quota reader, the per-run Antigravity settings, and what `dispatch` does before a run starts and after one fails.
import { test } from 'node:test';
import { isolateHome, agyUsage, STUB_USAGE_BRANCH } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import antigravity, { scratchPath } from '../adapters/antigravity.mjs';
import { parseMarchingOrders } from '../tools/lib/brief.mjs';
import { dispatchPlan, listProcesses, markedProcesses, runDispatch, runOutcome, stillRunning } from '../tools/lib/dispatch.mjs';
import { treeChanges, treeHashes, treeState } from '../tools/lib/gate.mjs';
import { clock, quotaLine, readQuota } from '../tools/lib/quota.mjs';

// No test in this file can reach the real home folder, and none reads this machine's ~/.orc.
isolateHome();
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORC = path.join(REPO, 'tools', 'orc.mjs');
const WIN = process.platform === 'win32';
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
  assert.equal(state({ gemini5h: 0, geminiWeekly: 0, other5h: 0, otherWeekly: 0 }), 'low', 'every bucket spent');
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
    [usageStub('process.exit(4)'), /exit 4\)$/],
    [usageStub(`console.error('\\n  not signed in: ' + 'x'.repeat(300) + '\\nmore'); process.exit(4)`), /^agy usage failed \(exit 4\): not signed in: x{142}\.\.\.$/],
    [printing(agyUsage().replaceAll('remaining_fraction', 'fraction_left')), /names no remaining_fraction$/],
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
  assert.equal(agy({ command: 'agy', pre: [], missing: true, reason: 'C:/x/agy.exe (binaries.antigravity) does not exist' }).reason, 'C:/x/agy.exe (binaries.antigravity) does not exist');
  assert.equal(agy({ command: 'agy', pre: [], unusable: 'ORC_TOOL_BIN_ANTIGRAVITY names a shim' }).reason, 'ORC_TOOL_BIN_ANTIGRAVITY names a shim');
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

test('codex quota: a window of another length is shown, never judged; an answer in an unknown form is a failed read', () => {
  const day = codex(codexHome({ 'a.jsonl': { lines: [limitsLine(NOW, win(99, 1440), win(10, 300))] } }));
  assert.equal(day.state, 'ok');
  assert.deepEqual(day.windows.map((w) => [w.name, w.remainingPct]), [['1440-minute', 1], ['5h', 90]]);
  const only = codex(codexHome({ 'a.jsonl': { lines: [limitsLine(NOW, win(99, 1440), null)] } }));
  assert.deepEqual([only.state, only.failed, only.reason], ['unknown', true, 'no 5-hour or weekly window in the answer']);
  const renamed = codex(codexHome({ 'a.jsonl': { lines: [limitsLine(NOW, { percent: 99, minutes: 300 }, null)] } }));
  assert.deepEqual([renamed.state, renamed.failed, renamed.windows], ['unknown', true, []]);
  assert.equal(codex(codexHome({ 'a.jsonl': { lines: [limitsLine(NOW, null, null)] } })).failed, undefined, 'null windows have nothing to say');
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

test('antigravity grants: each file git opens for a hasconfig include, in a repo with no remote', (t) => {
  const home = tempDir('home');
  const conf = (name, text) => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const when = (condition, target) => `[includeIf "${condition}"]\n\tpath = ${target}\n`;
  const remote = 'hasconfig:remote.*.url:https://example.invalid/**';
  const main = conf('.gitconfig', `[user]\n\tname = x\n[core]\n\texcludesFile = ~/ignore.txt\n\tattributesFile = ~/gone.txt\n[include]\n\tpath = comment.inc\n${when(remote, '~/one.inc')}${when(remote, 'gone.inc')}${when('gitdir:/nowhere/', 'other.inc')}`);
  // Git opens all of these: an include with no setting in it, the target, and what the target includes in turn.
  const opened = [
    main,
    conf('comment.inc', '# no setting\n'),
    conf('one.inc', `[a]\n\tb = 1\n[include]\n\tpath = sub/two.inc\n${when('gitdir:**', 'three.inc')}`),
    conf('sub/two.inc', `[a]\n\tc = 1\n${when('hasconfig:remote.*.url:ssh://**', '../four.inc')}`),
    conf('three.inc', '[a]\n\td = 1\n'),
    conf('four.inc', '[a]\n\te = 1\n'),
    // Opened when its condition is met, even with no setting in it, and a run may change what is met.
    conf('other.inc', '# no setting\n'),
    conf('ignore.txt', '*.log\n'),
  ];
  const before = { ...process.env };
  t.after(() => ['HOME', 'USERPROFILE', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL'].forEach((k) => (before[k] === undefined ? delete process.env[k] : (process.env[k] = before[k]))));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: main });
  const repo = tempDir('noremote');
  git(repo, 'init', '-q');
  const run = grantsFor(repo, 'none', home);
  assert.deepEqual(run.warnings, []);
  assert.deepEqual(run.grants.sort(), [path.join(repo, '.git'), ...opened].map((p) => `read_file(${slash(p)})`).sort());
  // The fact behind it: a target git cannot use stops every git command, though its condition is not met.
  fs.writeFileSync(path.join(home, 'four.inc'), '[broken');
  assert.notEqual(spawnSync('git', ['status'], { cwd: repo }).status, 0);
  // Files that include each other stop git as well, so there is nothing to grant, and the search ends.
  fs.writeFileSync(path.join(home, 'four.inc'), when(remote, 'one.inc'));
  const loop = grantsFor(repo, 'none', home);
  assert.deepEqual(loop.grants, []);
  assert.equal(loop.warnings.length, 1);
  assert.match(loop.warnings[0], /^antigravity: there is a \.git at or above .*, but git finds no work tree \(\S.*\), so no git file has a grant$/);
  // A target that only orc opens, because its condition is not met, stops nothing but is said.
  fs.writeFileSync(path.join(home, 'four.inc'), '[a]\n\te = 1\n');
  fs.writeFileSync(path.join(home, 'other.inc'), '[broken');
  const broken = grantsFor(repo, 'none', home);
  assert.ok(broken.grants.includes(`read_file(${slash(path.join(home, 'four.inc'))})`));
  assert.equal(broken.warnings.length, 1, broken.warnings.join('\n'));
  assert.match(broken.warnings[0], /^antigravity: git config failed \(.*bad config.*other\.inc.*\), so a git file the run needs may have no grant$/);
});

test('antigravity grants: a write never reaches a .git or a git config file, and no path is too wide', () => {
  const { base, main, wt } = linkedWorktree();
  const home = tempDir('home');
  const conf = path.join(tempDir('conf'), 'extra.gitconfig');
  fs.writeFileSync(conf, '[user]\n\tname = x\n');
  git(main, 'config', 'include.path', slash(conf));
  const other = path.join(base, 'plainfolder');
  fs.mkdirSync(other);
  const holder = path.join(base, 'holder');
  fs.mkdirSync(path.join(holder, 'deep', 'repo', '.git'), { recursive: true });
  const refused = {
    [path.join(wt, '.git')]: /\.git folder/,
    [`${path.join(main, '.git', 'hooks')}/`]: /\.git folder/,
    [path.join(main, '.git', 'hooks', 'pre-commit')]: /\.git folder/,
    [path.join(base, 'elsewhere', '.GIT', 'config')]: /\.git folder/,
    [`${main}/`]: /\.git folder/,
    [`${holder}/`]: /it holds .*\.git$/,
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

test('the scratch path is the first thing in the brief\'s own Scratch path item, or there is none', () => {
  const abs = slash(path.join(tempDir('s'), 'report.md'));
  const spaced = abs.replace('report', 'my report');
  const given = (value) => scratchPath(scratchBrief(value));
  for (const [value, p] of [
    [`${abs}, then stop.`, abs],
    [`\`${spaced}\` for overflow; never write to ${abs}`, spaced],
    [`"${spaced}"`, spaced],
    [`'${spaced}'`, spaced],
    ['~/s/x.md', '~/s/x.md'],
    [`\n   ${abs}`, abs],
  ]) assert.deepEqual(given(value), { path: p, warning: null }, value);
  const items = parseMarchingOrders(fs.readFileSync(path.join(REPO, 'core', 'AGENTS.md'), 'utf8').replace(/\r\n/g, '\n'));
  const rulebook = (value) => items.map((i) => `${i.n}. ${i.text}\n   ${/^scratch/i.test(i.label) ? value : 'x'}`).join('\n');
  assert.deepEqual(scratchPath(rulebook(abs)), { path: abs, warning: null }, 'the template\'s own text is skipped');
  // Nothing asked for: no grant and nothing to say.
  for (const none of ['n/a', 'none', 'none: report inline', '<session scratchpad>/x.md', '<fill in>']) assert.deepEqual(given(none), { path: null, warning: null }, none);
  assert.deepEqual(scratchPath(rulebook('<fill in>')), { path: null, warning: null });
  // A path that is only mentioned, or only part of a name, is not one to write to.
  for (const other of [`none (never write under ${abs}); report inline`, `Never write to \`${abs}\`; use the chat`, `do not touch ${abs}`, 'scratch/x.md', 'see https://example.invalid/a', `${path.dirname(abs)}/<agent>.md`, `\`${abs}/<agent>.md\``, `<root>/x.md or ${abs}`]) {
    assert.equal(given(other).path, null, other);
    assert.match(given(other).warning, /^no write_file grant: the Scratch path item does not start with an absolute path$/, other);
    assert.equal(grantsFor(tempDir('plain'), other).warnings.length, 1, other);
  }
  const half = `${path.dirname(abs)}/Start Menu/x.md`;
  assert.deepEqual(given(half), { path: null, warning: 'no write_file grant: the Scratch path has a space in it; put it in backticks' });
  assert.equal(given(`\`${half}\``).path, half);
  assert.deepEqual(scratchPath(`7. Known:\n> 8. Scratch path: ${abs}\n\`\`\`\n8. Scratch path: ${abs}\n\`\`\`\n`), { path: null, warning: null }, 'quoted and fenced lines');
  assert.deepEqual(scratchPath(`${scratchBrief(abs)}${scratchBrief(abs)}`), { path: null, warning: 'no write_file grant: the brief has two Scratch path items' });
});

// A home folder with some of what a real one holds.
function fullHome() {
  const home = tempDir('home');
  for (const f of ['.claude/settings.json', '.claude/.credentials.json', '.claude/.credentials.json.bak', '.claude.json', '.claude.json.backup', '.codex/auth.json', '.codex/auth.json.bak', '.docker/config.json', '.kube/config', 'AppData/Roaming/GitHub CLI/hosts.yml', '.gemini/oauth_creds.json', '.gemini/antigravity-cli/settings.json', '.ssh/config', '.bashrc', 'notes/plan.md', 'notes/deep/more.md']) {
    fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true });
    fs.writeFileSync(path.join(home, f), '{}');
  }
  return home;
}
const writes = (run) => run.grants.filter((g) => g.startsWith('write_file'));

test('antigravity grants: no write to a tool\'s settings, a sign-in folder, a shell startup file, a network path or a dead link', async () => {
  const home = fullHome();
  const cwd = tempDir('plain');
  const base = tempDir('links');
  const link = (name, target) => {
    fs.mkdirSync(path.dirname(path.join(base, name)), { recursive: true });
    fs.symlinkSync(target, path.join(base, name), 'junction');
    return path.join(base, name);
  };
  const toolRoots = [];
  for (const f of fs.readdirSync(path.join(REPO, 'adapters')).filter((n) => n.endsWith('.mjs'))) toolRoots.push((await import(pathToFileURL(path.join(REPO, 'adapters', f)).href)).default.home.root);
  assert.ok(toolRoots.length >= 7 && toolRoots.includes('.config/opencode'), toolRoots.join());
  const settings = /it reaches the settings of a tool, orc or PowerShell$/;
  const place = /it is a place for sign-ins or shell startup files$/;
  const refused = [
    ...toolRoots.flatMap((r) => [[`~/${r}/x.json`, settings], [`~/${r}/`, settings]]),
    ['~/.config/', settings],
    ...['.claude.json', '.orc/config.json', '.orc/models.json', '.orc/'].map((p) => [`~/${p}`, settings]),
    ['~/Documents/', settings],
    ...['.ssh/authorized_keys', '.gnupg/', '.aws/config', '.azure/x', '.bashrc', '.bash_profile', '.profile', '.zshrc', '.zshenv', '.config/fish/config.fish', 'elsewhere/PowerShell/Microsoft.PowerShell_profile.ps1', 'profile.ps1', 'OneDrive/Documents/PowerShell/Modules/x.psm1'].map((p) => [`~/${p}`, place]),
    [`${link('to-claude', path.join(home, '.claude'))}/x.json`, settings],
    [`${link('dead', path.join(base, 'nowhere'))}/x.md`, /it cannot be resolved to a real path$/],
    [`${path.dirname(link('third/ssh', path.join(home, '.ssh')))}/`, /it holds .*ssh$/],
    [`${path.dirname(link('inner/settings', path.join(home, '.claude')))}/`, /it holds .*settings$/],
    [`${path.dirname(link('outer/all', home))}/`, /it holds .*all$/],
    ...(WIN ? ['\\\\localhost\\C$\\x.md', '\\\\127.0.0.1\\C$\\x.md', `\\\\${os.hostname()}\\C$\\x.md`, `\\\\?\\${path.join(base, 'x.md')}`].map((p) => [p, /it is a network or device path$/]) : []),
    ...(WIN ? [`${path.join(home, 'notes')}::$INDEX_ALLOCATION\\x.md`, '~/.claude./x.json', '~/.claude /x.json'].map((p) => [p, /cannot take literally$/]) : []),
  ];
  for (const [p, why] of refused) {
    const run = grantsFor(cwd, `\`${p}\``, home);
    assert.deepEqual(writes(run), [], p);
    assert.equal(run.warnings.length, 1, `${p}: ${run.warnings.join('\n')}`);
    assert.match(run.warnings[0], why, p);
  }
  assert.deepEqual(writes(grantsFor(cwd, '`~/.orc/scratch/x/report.md`', home)), [`write_file(${slash(home)}/.orc/scratch/x/report.md)`]);
  assert.deepEqual(writes(grantsFor(cwd, '`~/notes/`', home)), [`write_file(${slash(home)}/notes)`]);
  assert.deepEqual(writes(grantsFor(cwd, '`~/notes/new/report.md`', home)), [`write_file(${slash(home)}/notes/new/report.md)`]);
});

// ---------- the paths a run may read ----------

const readBrief = (item, value) => [[1, 'Goal'], [2, 'Scope'], [3, 'May change / must not change'], [4, 'Must verify'], [5, 'Do not'], [6, 'Output format and cap'], [7, 'Known'], [8, 'Scratch path'], [9, 'Intent'], [10, 'Data precondition'], [11, 'Board']]
  .map(([n, label]) => `${n}. **${label}**: ${n === item ? value : 'none'}`).join('\n');
const readsFor = (text, { home = tempDir('home'), cwd = tempDir('plain') } = {}) => {
  const run = antigravity.headlessSettings(text, home).forRun(cwd);
  return { ...run, reads: run.grants.filter((g) => g.startsWith('read_file')) };
};
const rule = (p) => `read_file(${slash(p)})`;

test('antigravity grants: a run may read the outside paths its Scope and Known name, and no other', () => {
  const home = fullHome();
  const cwd = tempDir('plain');
  const base = tempDir('docs');
  const [a, b, spaced, tool] = ['a.md', 'b.md', 'my notes.md', 'tool.mjs'].map((n) => {
    fs.writeFileSync(path.join(base, n), 'x');
    return path.join(base, n);
  });
  fs.writeFileSync(path.join(cwd, 'inside.md'), 'x');
  for (const item of [2, 7]) {
    const run = readsFor(readBrief(item, `see ${slash(a)}:25, (${slash(b)}#L3-L9). Also \`${spaced}\` and \`node ${slash(tool)} --check\`,\n   **~/notes/plan.md**, ${base}, ${path.join(cwd, 'inside.md')}, docs/x.md, ${slash(base)}/<name>.md.`), { home, cwd });
    assert.deepEqual(run.reads.sort(), [a, b, spaced, tool, path.join(home, 'notes', 'plan.md'), base].map(rule).sort(), `item ${item}`);
    assert.deepEqual([run.warnings, run.grants.length], [[], run.reads.length], 'and no other kind of rule');
  }
  // `<folder>/<name>.md` names no file, and not the folder either.
  assert.deepEqual(readsFor(readBrief(7, `${slash(base)}/<name>.md`), { home, cwd }).reads, []);
  const verify = readsFor(readBrief(4, `node ${slash(tool)} ${path.join(cwd, 'inside.md')}`), { home, cwd });
  assert.deepEqual([verify.reads, verify.warnings.length], [[], 1]);
  assert.match(verify.warnings[0], /tool\.mjs: only item 4 names it/);
  const both = readBrief(7, slash(base)).replace('**Must verify**: none', `**Must verify**: node ${slash(tool)}`);
  assert.deepEqual(readsFor(both, { home, cwd }).warnings, [], 'its folder is granted');
  for (const item of [1, 3, 4, 5, 6, 8, 10, 11]) assert.deepEqual(readsFor(readBrief(item, a), { home, cwd }).reads, [], `item ${item}`);
  assert.deepEqual(readsFor(readBrief(7, `the last report:\n   > ${a}\n\`\`\`\n${b}\n\`\`\`\n`), { home, cwd }).reads, [], 'quoted and fenced lines');
  // A second item of the same number is a carried report that lost its quotes.
  const twice = readsFor(`${readBrief(7, a)}\n${readBrief(7, b)}`, { home, cwd });
  assert.deepEqual(twice.reads, []);
  assert.match(twice.warnings.join('\n'), /for the paths in item 7: the brief has two such items/);
});

test('antigravity grants: Intent gives only the path it starts with, because it can hold a ticket word for word', () => {
  const home = fullHome();
  const base = tempDir('docs');
  const [a, spaced] = ['a.md', 'my notes.md'].map((n) => {
    fs.writeFileSync(path.join(base, n), 'x');
    return path.join(base, n);
  });
  const items = parseMarchingOrders(fs.readFileSync(path.join(REPO, 'core', 'AGENTS.md'), 'utf8').replace(/\r\n/g, '\n'));
  const filled = (value) => items.map((i) => `${i.n}. ${i.text}\n   ${/^intent/i.test(i.label) ? value : 'x'}`).join('\n');
  for (const [text, p] of [
    [readBrief(9, `${slash(a)}:3 holds the criteria`), a],
    [readBrief(9, `\`${spaced}\`, then ask`), spaced],
    [readBrief(9, a).replace('**Intent**:', '**Intent** (refuters):'), a],
    [readBrief(9, a).replace('**Intent**:', '**Intent**'), a],
    [filled(a), a],
    [filled(`"${spaced}"`), spaced],
  ]) {
    const run = readsFor(text, { home });
    assert.deepEqual([run.reads, run.warnings.filter((w) => !/Scratch path/.test(w))], [[rule(p)], []], text);
  }
  for (const text of [`The app reads ${a} at start`, `Customer: "open ${a}"\n   ${a}`, `none: see ${a}`]) {
    const run = readsFor(readBrief(9, text), { home });
    assert.deepEqual(run.reads, [], text);
    assert.equal(run.warnings.length, 1);
    assert.match(run.warnings[0], /a\.md: only the text of item 9 names it; if the run must read it, name it under Known too$/);
  }
  assert.deepEqual(readsFor(readBrief(9, 'n/a'), { home }).warnings, []);
  assert.match(readsFor(readBrief(9, `${slash(base)}/my gone/x.md`), { home }).warnings.join('\n'), /the Intent path has a space in it; put it in backticks$/);
});

test('antigravity grants: a path that Scope or Known names and that does not exist is one WARN, unless the run creates it', () => {
  const cwd = tempDir('plain');
  const base = slash(tempDir('docs'));
  for (const item of [2, 7]) {
    const run = readsFor(readBrief(item, `${base}/gone.md, \`${base}/lost.md\` and ${base}/gone.md again; new ${base}/made.md, a new \`${base}/my made.md\`, **new** x, ${slash(cwd)}/inside.md, src/gone.md, \`/start\`, a/b`), { cwd });
    assert.deepEqual(run.reads, []);
    assert.deepEqual(run.warnings.map((w) => /grant for (.*): item (\d) names it, but it does not exist \(put `new` before a path the run creates\)$/.exec(w)?.slice(1).map(slash)).sort(), [[`${base}/gone.md`, String(item)], [`${base}/lost.md`, String(item)]], run.warnings.join('\n'));
  }
  // The word counts only right before the path, and a taken code span does not pass it on.
  fs.writeFileSync(path.join(base, 'here.md'), 'x');
  assert.equal(readsFor(readBrief(7, `new \`${base}/here.md\` ${base}/gone.md`), { cwd }).warnings.length, 1);
  for (const item of [3, 5, 9, 10]) assert.deepEqual(readsFor(readBrief(item, `x ${base}/gone.md`), { cwd }).warnings, [], `item ${item}`);
});

test('antigravity grants: a Git Bash path is read as its Windows one', { skip: !WIN && 'Windows only' }, () => {
  const base = tempDir('docs');
  const a = path.join(base, 'my a.md');
  fs.writeFileSync(a, 'x');
  const bash = (p) => `/${p[0].toLowerCase()}${slash(p).slice(2)}`;
  for (const item of [2, 7, 9]) {
    assert.deepEqual(readsFor(readBrief(item, `\`${bash(a)}\``)).reads, [rule(a)], `item ${item}`);
    assert.deepEqual(readsFor(readBrief(item, bash(base))).reads, [rule(base)], `item ${item}`);
  }
  assert.match(readsFor(readBrief(4, `node ${bash(base)}`)).warnings.join(), /only item 4 names it/);
  assert.deepEqual(scratchPath(scratchBrief(`${bash(base)}/x.md`)), { path: `${slash(base)}/x.md`, warning: null });
  assert.deepEqual(readsFor(readBrief(7, 'run `cmd /c dir`, not / or /c')).warnings, []);
});

test('antigravity grants: no read of a drive root, the home folder, a credential place or a folder that holds one', () => {
  const home = fullHome();
  const cwd = tempDir('plain');
  const base = tempDir('reads');
  const put = (...names) => {
    for (const n of names) {
      fs.mkdirSync(path.dirname(path.join(base, n)), { recursive: true });
      fs.writeFileSync(path.join(base, n), 'x');
    }
    return path.join(base, names[0]);
  };
  const place = /it is a place for credentials$/;
  const holds = /it holds .+/;
  const file = (n) => [put(n), place];
  fs.mkdirSync(path.join(base, 'linked'));
  fs.symlinkSync(path.join(home, '.ssh'), path.join(base, 'linked', 'plain-name'), 'junction');
  fs.symlinkSync(path.join(home, '.ssh'), path.join(base, 'keys'), 'junction');
  put('project/readme.md', 'project/deep/down/.env.local');
  // The sign-in file in there is known by its folder's name, which a link hides.
  fs.mkdirSync(path.join(base, 'linked-deep'));
  fs.symlinkSync(path.join(home, '.claude'), path.join(base, 'linked-deep', 'tool'), 'junction');
  fs.symlinkSync(path.join(home, '.claude'), path.join(base, 'tool'), 'junction');
  const refused = [
    ['~/', /home folder/],
    [path.dirname(home), /home folder/],
    [cwd, null],
    [path.dirname(cwd) + path.sep, /home folder|work folder/],
    ...['.ssh', '.ssh/config', '.codex/auth.json', '.codex/auth.json.bak', '.claude/.credentials.json', '.claude/.credentials.json.bak', '.claude.json', '.claude.json.backup', '.docker/config.json', '.kube/config', 'AppData/Roaming/GitHub CLI', 'AppData/Roaming/GitHub CLI/hosts.yml', '.gemini/oauth_creds.json'].map((p) => [`~/${p}`, place]),
    ['~/AppData/Roaming', holds],
    ['~/.claude', holds],
    ['~/.gemini', holds],
    ...['.gnupg/x', '.aws/credentials', '.azure/x', '.config/gh/hosts.yml', '.npmrc', '.netrc', '.git-credentials', '.env', '.env.local', 'server.pem', 'server.key', 'a.pfx', 'a.p12', 'a.ppk', 'id_ed25519'].map(file),
    ...['.Credentials.json', 'credentials.csv', 'OAuth_creds.json', 'auth.json', 'hosts.yml', 'application_default_credentials.json', '_netrc', '.pypirc', '.vault-token', 'my-tokens.yaml', 'client_secret.JSON.bak', 'token', 'github.token', 'app-secrets.toml', 'tokens.db', '.cargo/credentials.toml', '.config/git/credentials', '.config/gcloud/configurations/x', '.config/github-copilot/apps.json', '.gemini/tokens/a.bin', '.gemini/tokens/a.json', '.copilot/config.json', '.cursor/x/auth/state', '.local/share/opencode/mcp-auth.json', 'plain/tokens/a.json', 'plain/.secrets/db'].map((n) => file(`in/${n}`)),
    [path.join(base, 'project'), holds],
    [path.join(base, 'in', 'plain'), holds],
    [path.join(base, 'linked'), holds],
    [path.join(base, 'linked-deep'), holds],
    [path.join(base, 'tool'), holds],
    [path.join(base, 'keys'), place],
    ...(WIN ? [[path.parse(base).root, /drive root/], ['\\\\localhost\\C$\\x.md', /network or device path/]] : []),
  ];
  for (const [p, why] of refused) {
    const run = readsFor(readBrief(7, `\`${p}\``), { home, cwd });
    assert.deepEqual(run.reads, [], p);
    assert.equal(run.warnings.length, why ? 1 : 0, `${p}: ${run.warnings.join('\n')}`);
    if (why) assert.match(run.warnings[0], why, p);
  }
  // Source code and docs that only have such a word in their name, or in a folder's, are ordinary files.
  const open = path.join(tempDir('open'), 'token-weight');
  for (const n of ['package.json', 'tokens.mjs', 'secrets.py', 'token-weight.md', 'src/oauth/x.ts', 'src/tokens/index.mjs', 'js-tokens/package.json', 'secret-santa/list.txt', '.cursor/rules/auth.md', '.copilot/agents/token.md', '.gemini/config/skills/account.md']) {
    fs.mkdirSync(path.dirname(path.join(open, n)), { recursive: true });
    fs.writeFileSync(path.join(open, n), 'x');
    assert.deepEqual(readsFor(readBrief(7, `\`${path.join(open, n)}\``), { home, cwd }).reads, [rule(path.join(open, n))], n);
  }
  assert.deepEqual(readsFor(readBrief(7, open), { home, cwd }).reads, [rule(open)]);
  assert.deepEqual(readsFor(readBrief(7, '~/notes and ~/.claude/settings.json'), { home, cwd }).reads, [rule(path.join(home, 'notes')), rule(path.join(home, '.claude', 'settings.json'))]);
});

test('antigravity grants: the refused places follow the variables that move them', () => {
  const home = fullHome();
  const cwd = tempDir('plain');
  const at = (name, ...files) => {
    const dir = tempDir(name);
    for (const f of files) fs.writeFileSync(path.join(dir, f), '{}');
    return dir;
  };
  const env = { CODEX_HOME: at('cx', 'auth.toml', 'notes.md'), CLAUDE_CONFIG_DIR: at('cc', 'settings.json'), GH_CONFIG_DIR: at('gh', 'config.yml'), ORC_DATA_DIR: at('data', 'config.json') };
  const run = (item, p, vars = env) => {
    const r = antigravity.headlessSettings(readBrief(item, `\`${p}\``), home, { env: vars }).forRun(cwd);
    return [r.grants.length, r.warnings.join('\n')];
  };
  const settings = /it reaches the settings of a tool, orc or PowerShell$/;
  for (const [item, p, why] of [
    [7, path.join(env.CODEX_HOME, 'auth.toml'), /place for credentials$/],
    [7, env.CODEX_HOME, /it holds .*auth\.toml$/],
    [7, path.join(env.GH_CONFIG_DIR, 'config.yml'), /place for credentials$/],
    [7, env.GH_CONFIG_DIR, /place for credentials$/],
    [8, path.join(env.GH_CONFIG_DIR, 'x.yml'), /place for sign-ins/],
    [8, path.join(env.CODEX_HOME, 'x.toml'), settings],
    [8, path.join(env.CLAUDE_CONFIG_DIR, 'agents', 'x.md'), settings],
    [8, path.join(env.ORC_DATA_DIR, 'config.json'), settings],
    [8, path.join(env.ORC_DATA_DIR, 'models.json'), settings],
    [8, `${env.ORC_DATA_DIR}/`, settings],
    [8, '~/.codex/x.toml', settings],
  ]) {
    const [grants, warning] = run(item, p);
    assert.equal(grants, 0, p);
    assert.match(warning, why, p);
  }
  // Only those places: other files in them, and the same folder when no variable names it.
  for (const [item, p, vars] of [
    [7, path.join(env.CODEX_HOME, 'notes.md')],
    [8, path.join(env.ORC_DATA_DIR, 'scratch', 'x.md')],
    [7, path.join(env.CODEX_HOME, 'auth.toml'), {}],
    [8, path.join(env.CLAUDE_CONFIG_DIR, 'x.md'), { CLAUDE_CONFIG_DIR: ' ' }],
  ]) assert.deepEqual(run(item, p, vars), [1, ''], p);
  // dispatch hands its own environment on.
  const plan = dispatchPlan(antigravity, { name: 'scout', tier: 'low', body: '' }, { antigravity: { low: { model: 'm' } } }, readBrief(7, `\`${path.join(env.CODEX_HOME, 'auth.toml')}\``), env, { home });
  assert.deepEqual(plan.settings.forRun(cwd).grants, []);
});

test('antigravity grants: a folder with too many files, or one that cannot be checked, is not granted', (t) => {
  const dir = tempDir('many');
  for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(dir, n), 'x');
  const run = (maxChecked) => antigravity.headlessSettings(readBrief(7, dir), tempDir('home'), { maxChecked }).forRun(tempDir('plain'));
  assert.deepEqual(run(3).grants, [rule(dir)]);
  assert.deepEqual(run(2).grants, []);
  assert.match(run(2).warnings.join('\n'), /: it holds more than 2 files, too many to check$/);
  t.mock.method(fs, 'readdirSync', () => {
    throw Object.assign(new Error('no access'), { code: 'EACCES' });
  });
  assert.deepEqual(run(3).grants, []);
  assert.match(run(3).warnings.join('\n'), /: it could not be checked \(EACCES\)$/);
});

const withUserSettings = (text) => {
  const home = tempDir('home');
  const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return home;
};

test('the per-run settings keep all of the user\'s own; settings that cannot be read make the tool unavailable', () => {
  const own = { allow: ['read_file(/x)'], ask: ['command(git push)'], deny: ['command(rm)', 'write_file(/y)'] };
  const run = grantsFor(tempDir('plain'), 'none', withUserSettings(`\uFEFF${JSON.stringify({ title: 't', sandbox: { on: true }, permissions: { ...own, mode: 'strict' } })}`));
  assert.deepEqual(run.settings, { title: 't', sandbox: { on: true }, permissions: { ...own, mode: 'strict' } });
  assert.deepEqual(run.kept, { allow: 1, ask: 1, deny: 2 });
  assert.deepEqual(grantsFor(tempDir('plain'), 'none', withUserSettings('{"title":"t"}')).settings.permissions.deny, []);
  const folder = tempDir('home');
  fs.mkdirSync(path.join(folder, '.gemini', 'antigravity-cli', 'settings.json'), { recursive: true });
  assert.match(antigravity.headlessSettings('', folder).error, /settings\.json cannot be read \(EISDIR\), so its permission rules would be lost$/);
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

// A stub agent: notes its start (and its --settings file's content), runs `act`, prints and exits. `onUsage` runs before it
// answers a quota read.
function agent({ out = '', err = '', exit = 0, act = '', onUsage = '' }) {
  const dir = tempDir('agent');
  const file = path.join(dir, 'agent.mjs');
  fs.writeFileSync(file, `import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
if (process.argv[2] === 'usage') { ${onUsage} }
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

// orc with a process list that holds only itself. On Windows a writer's run is checked against every process of the
// machine, so with the real list another program that starts at the wrong moment would decide these tests.
const ORC_ALONE = path.join(tempDir('alone'), 'orc-alone.mjs');
fs.writeFileSync(ORC_ALONE, `import { main } from ${JSON.stringify(pathToFileURL(ORC).href)};
process.exit(await main(process.argv.slice(2), undefined, { listProcesses: () => [{ pid: process.pid, ppid: 0, started: 0, name: 'node' }] }));
`);

// orc in a child with a scratch home, state home and temp folder; `tools` maps a tool id to its stub.
function setup({ tools = {}, chain = Object.keys(tools), cwd = tempDir('cwd'), env = {}, home = tempDir('home'), orc = ORC_ALONE }) {
  const data = tempDir('data');
  const temp = tempDir('temp');
  const binaries = Object.fromEntries(Object.entries(tools).map(([id, a]) => [id, a.file ?? a]));
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ version: 1, binaries, routing: Object.fromEntries(['builder', 'scout', 'refuter', 'debugger'].map((r) => [r, chain])) }));
  const full = { ...process.env };
  for (const k of Object.keys(full)) if (/^(ORC_|CLAUDECODE$|CLAUDE_CODE_SESSION_ID$|CODEX_HOME$)/i.test(k)) delete full[k];
  Object.assign(full, { HOME: home, USERPROFILE: home, ORC_DATA_DIR: data, TEMP: temp, TMP: temp, TMPDIR: temp }, env);
  const run = (...argv) => {
    const r = spawnSync(process.execPath, [orc, ...argv], { cwd, env: full, encoding: 'utf8', timeout: 60000 });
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

test('run settings that cannot be written start nothing, and the next: line says so', () => {
  const agyStub = agent({ out: OK });
  const other = agent({ out: 'report' });
  const gone = path.join(tempDir('gone'), 'no-temp');
  const s = setup({ tools: { antigravity: agyStub, codex: other }, env: { TEMP: gone, TMP: gone, TMPDIR: gone } });
  const alone = s.dispatch('builder', '--tool', 'antigravity');
  assert.equal(alone.code, 127, alone.err);
  assert.match(alone.err, /^dispatch: cannot write the run settings .*settings\.json \(ENOENT\), so antigravity was not started$/m);
  assert.equal(nextLine(alone.err), 'next: the run settings could not be written, so nothing started: make the temp folder (TEMP or TMPDIR) writable, then dispatch again');
  const chain = s.dispatch('builder');
  assert.equal(chain.code, 0, chain.err);
  assert.match(chain.err, /^dispatch: antigravity could not start \(its run settings could not be written\); going on to codex$/m);
  assert.deepEqual([agyStub.starts().length, other.starts().length], [0, 1]);
});

test('runDispatch: a settings folder that exists already is not used, and not removed', async () => {
  const dir = tempDir('taken');
  fs.writeFileSync(path.join(dir, 'theirs.txt'), 'x');
  const plan = { toolId: 'antigravity', stdin: null, exe: { command: process.execPath }, argv: ['-e', ''], settings: { file: path.join(dir, 'settings.json'), forRun: () => ({ settings: {}, warnings: [] }) } };
  const said = [];
  const ended = {};
  assert.equal(await runDispatch(plan, { err: (m) => said.push(m), ended }), 127);
  assert.match(said.join('\n'), /^dispatch: cannot write the run settings .* \(EEXIST\), so antigravity was not started$/);
  assert.deepEqual([ended.settingsFailed, ended.proc, fs.readdirSync(dir)], ['written', null, ['theirs.txt']]);
});

test('runDispatch: a settings folder it made is removed when the file in it cannot be written', async () => {
  const dir = path.join(tempDir('half'), 'run');
  const plan = { toolId: 'antigravity', stdin: null, exe: { command: process.execPath }, argv: ['-e', ''], settings: { file: path.join(dir, 'settings.json'), forRun: () => ({ settings: { n: 1n }, warnings: [] }) } };
  const ended = {};
  assert.equal(await runDispatch(plan, { err: () => {}, ended }), 127);
  assert.deepEqual([ended.settingsFailed, fs.existsSync(dir)], ['written', false]);
});

test('the user\'s own settings are read again for the run: a rule added since the plan is kept, a broken file stops it', () => {
  const home = tempDir('home');
  const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (deny) => fs.writeFileSync(file, JSON.stringify({ permissions: { deny } }));
  write(['command(a)']);
  const plan = antigravity.headlessSettings(scratchBrief('none'), home);
  write(['command(a)', 'command(b)']);
  const run = plan.forRun(tempDir('plain'));
  assert.deepEqual([run.settings.permissions.deny, run.kept.deny], [['command(a)', 'command(b)'], 2]);
  // The read is the last step: a rule added while forRun itself is at work counts too.
  const during = antigravity.headlessSettings(scratchBrief('none'), home, { env: { get CODEX_HOME() { write(['command(c)']); return ''; } } });
  write([]);
  assert.deepEqual(during.forRun(tempDir('plain')).settings.permissions.deny, ['command(c)']);
  fs.rmSync(file);
  assert.match(plan.forRun(tempDir('plain')).error, /settings\.json was there when the run was planned and is gone now, so its permission rules would be lost \(put it back: /);
  fs.writeFileSync(file, '{');
  assert.match(plan.forRun(tempDir('plain')).error, /settings\.json is .*, so its permission rules would be lost$/);
});

test('dispatch: the user\'s settings change while the quota is read: a new deny rule reaches the run, a broken file starts nothing', () => {
  const dispatched = (text, others = {}, ...argv) => {
    const home = withUserSettings('{}');
    const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
    const agyStub = agent({ out: OK, onUsage: `fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(text)});` });
    const s = setup({ tools: { antigravity: agyStub, ...others }, home });
    return { r: s.dispatch('builder', ...argv), starts: agyStub.starts() };
  };
  const added = dispatched('{"permissions":{"deny":["command(rm)"]}}');
  assert.equal(added.r.code, 0, added.r.err);
  assert.deepEqual(JSON.parse(added.starts[0].text).permissions.deny, ['command(rm)']);
  const alone = dispatched('{');
  assert.equal(alone.r.code, 127, alone.r.err);
  assert.equal(alone.starts.length, 0);
  assert.match(alone.r.err, /^dispatch: .*settings\.json is .*, so its permission rules would be lost, so antigravity was not started$/m);
  assert.equal(nextLine(alone.r.err), "next: the tool's own settings could not be read, so nothing started: fix the file named above, then dispatch again");
  const dry = dispatched('{', {}, '--dry-run').r;
  assert.notEqual(dry.code, 0);
  assert.match(dry.err, /cannot run antigravity: .*settings\.json is .*, so its permission rules would be lost$/m);
  const other = agent({ out: 'STATUS: DONE' });
  const chain = dispatched('{', { codex: other });
  assert.equal(chain.r.code, 0, chain.r.err);
  assert.match(chain.r.err, /^dispatch: antigravity could not start \(its own settings could not be read\); going on to codex$/m);
  assert.deepEqual([chain.starts.length, other.starts().length], [0, 1]);
});

test('runDispatch: settings that cannot be read for the run start nothing', async () => {
  const dir = path.join(tempDir('late'), 'run');
  const plan = { toolId: 'antigravity', stdin: null, exe: { command: process.execPath }, argv: ['-e', ''], settings: { file: path.join(dir, 'settings.json'), forRun: () => ({ error: 'X is not a JSON object' }) } };
  const said = [];
  const ended = {};
  assert.equal(await runDispatch(plan, { err: (m) => said.push(m), ended }), 127);
  assert.deepEqual(said, ['dispatch: X is not a JSON object, so antigravity was not started']);
  assert.deepEqual([ended.settingsFailed, ended.startFailed, ended.proc, fs.existsSync(dir)], ['read', true, null, false]);
});

test('antigravity grants: a sign-in file that a git setting names is refused, by its name or by where it leads', (t) => {
  const { main, wt } = linkedWorktree();
  const home = tempDir('home');
  const key = path.join(home, '.ssh', 'id_demo');
  fs.mkdirSync(path.dirname(key));
  fs.writeFileSync(key, 'x');
  const refused = (named) => {
    git(main, 'config', 'core.excludesFile', slash(named));
    const run = grantsFor(wt, 'none', home);
    assert.ok(run.grants.includes(`read_file(${slash(path.join(wt, '.git'))})`), 'the tree\'s own git files keep their grant');
    assert.ok(!run.grants.some((g) => g.includes(slash(named))), run.grants.join('\n'));
    assert.equal(run.warnings.filter((w) => w === `antigravity: no read_file grant for ${path.resolve(named)}: a git setting names it, but it is a place for credentials, so the run may end at its first git command`).length, 1, run.warnings.join('\n'));
  };
  refused(key);
  // A folder, whose grant would cover the sign-in file in it: named itself, or through a link.
  const codexDir = path.join(home, '.codex');
  fs.mkdirSync(codexDir);
  fs.writeFileSync(path.join(codexDir, 'auth.json'), '{}');
  const folderRefused = (setting, named) => {
    git(main, 'config', setting, slash(named));
    const run = grantsFor(wt, 'none', home);
    assert.ok(!run.grants.some((g) => g.includes(slash(named))), run.grants.join('\n'));
    assert.ok(run.warnings.includes(`antigravity: no read_file grant for ${path.resolve(named)}: a git setting names it as a file, but it is a folder, so the run may end at its first git command`), run.warnings.join('\n'));
    git(main, 'config', '--unset', setting);
  };
  folderRefused('core.excludesFile', codexDir);
  folderRefused('core.attributesFile', codexDir);
  // The refused folder does not hide a file in it that another setting names: that one is judged by itself.
  const gitDir = path.join(home, 'gitfiles');
  fs.mkdirSync(gitDir);
  const attributes = path.join(gitDir, 'attributes');
  const signIn = path.join(gitDir, 'auth.json');
  for (const f of [attributes, signIn]) fs.writeFileSync(f, '');
  git(main, 'config', 'core.excludesFile', slash(gitDir));
  git(main, 'config', 'core.attributesFile', slash(attributes));
  const both = grantsFor(wt, 'none', home);
  assert.deepEqual(both.grants.filter((g) => g.includes(slash(gitDir))), [`read_file(${slash(attributes)})`]);
  assert.ok(both.warnings.some((w) => w.startsWith(`antigravity: no read_file grant for ${gitDir}: `)), both.warnings.join('\n'));
  git(main, 'config', 'core.attributesFile', slash(signIn));
  assert.deepEqual(grantsFor(wt, 'none', home).grants.filter((g) => g.includes(slash(gitDir))), []);
  git(main, 'config', '--unset', 'core.attributesFile');
  const link = path.join(home, 'keys');
  try {
    fs.symlinkSync(path.dirname(key), link, 'junction');
  } catch (e) {
    return t.skip(`no links here (${e.code})`);
  }
  fs.writeFileSync(path.join(home, '.ssh', 'ignore'), 'x');
  refused(path.join(link, 'ignore'));
  fs.symlinkSync(codexDir, path.join(home, 'linked'), 'junction');
  folderRefused('core.excludesFile', path.join(home, 'linked'));
  // The other way round: a name in a sign-in folder that leads to an ordinary one.
  const plainDir = path.join(home, 'plain');
  fs.mkdirSync(plainDir);
  fs.writeFileSync(path.join(plainDir, 'ignore'), 'x');
  fs.symlinkSync(plainDir, path.join(home, '.aws'), 'junction');
  refused(path.join(home, '.aws', 'ignore'));
});

test('a repo below a folder with a sign-in name keeps its git grants', () => {
  const repo = path.join(tempDir('named'), 'tokens', 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const wt = path.join(path.dirname(repo), 'wt');
  git(repo, 'worktree', 'add', '-q', wt, '-b', 'work');
  const { grants } = grantsFor(wt, 'none');
  for (const p of [path.join(wt, '.git'), path.join(repo, '.git')]) assert.ok(grants.includes(`read_file(${slash(p)})`), grants.join('\n'));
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

test('a low quota: --model stays with the first tool and --tier with the role; after a failed run it leaves nothing to try', () => {
  const env = { STUB_USAGE: agyUsage({ gemini5h: 0.1 }) };
  const second = agent({ out: 'report' });
  const s = setup({ tools: { antigravity: agent({ out: OK }), codex: second }, env });
  const models = JSON.parse(fs.readFileSync(path.join(REPO, 'models.json'), 'utf8')).codex;
  const command = (r) => r.out.split('\n').find((l) => l.startsWith('command: '));
  const model = s.dispatch('scout', '--model', 'gemini-my-slug');
  assert.equal(model.code, 0, model.err);
  assert.match(model.err, /^dispatch: --model gemini-my-slug dropped \(it was for antigravity\); codex runs its low model$/m);
  assert.ok(command(model).includes(` --model ${models.low.model} `) && !model.out.includes('gemini-my-slug'), model.out);
  const tier = s.dispatch('scout', '--tier', 'high');
  assert.equal(tier.code, 0, tier.err);
  assert.ok(command(tier).includes(` --model ${models.high.model} `), tier.out);
  assert.notEqual(models.high.model, models.low.model);
  assert.doesNotMatch(tier.err, /dropped/);
  // The run that failed keeps its code and its next: line, and the skipped tool is named.
  const failed = agent({ err: CODEX_ERR, exit: 7 });
  const last = setup({ tools: { codex: failed, antigravity: agent({ out: OK }) }, env }).dispatch('scout');
  assert.equal(last.code, 7, last.err);
  assert.match(last.err, /^dispatch: antigravity unavailable \(quota: 5-hour window 10% left/m);
  assert.doesNotMatch(last.err, /going on to/);
  assert.match(nextLine(last.err), /^next: the run failed: retry only once its cause changed/);
  assert.equal(failed.starts().length, 1);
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
  // Without a config that can be read, `binaries` is lost and the override still finds the stub.
  const stub = agent({});
  const bad = setup({ env: { STUB_USAGE: agyUsage(), ORC_TOOL_BIN_ANTIGRAVITY: stub.file } });
  fs.writeFileSync(path.join(bad.env.ORC_DATA_DIR, 'config.json'), '{ nope');
  const r = bad.run('quota', '--tool', 'antigravity');
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /^WARN .*config\.json.*not valid JSON.* \(quota goes on without its binaries\)\n$/);
  assert.match(r.out, /^antigravity \(\S+\): ok; /);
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
  // When both fail, each has started once and the last one's code and next: line stand.
  const both = [agent({ out: DENIED }), agent({ err: CODEX_ERR, exit: 7 })];
  const spent = setup({ tools: { antigravity: both[0], codex: both[1] } }).dispatch('scout');
  assert.equal(spent.code, 7, spent.err);
  assert.deepEqual(both.map((a) => a.starts().length), [1, 1]);
  assert.match(nextLine(spent.err), /^next: the run failed: retry only once its cause changed/);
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
    [{ out: JSON.stringify({ status: 'ERROR', response: 'internal crash', denied_actions: [{ action: 'command' }] }) }, [], 1, 'error'],
    [{ out: JSON.stringify({ status: 'SUCCESS', response: 'STATUS: DONE', denied_actions: [{ action: 'command' }] }), exit: 5 }, [], 5, 'error'],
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
  // A denial ended the run only when the tool says SUCCESS and there is no report.
  const outcome = (ok, response, denied, extra) => runOutcome({ code: 1, hasResult: true, result: { ok, response, error: '', denied }, ...extra });
  assert.equal(outcome(true, ' \n', ['read_file']), 'denied');
  assert.equal(outcome(false, 'internal crash', ['read_file']), 'error');
  assert.equal(outcome(false, '', ['read_file']), 'error');
  assert.equal(outcome(false, 'Individual quota reached', ['read_file']), 'quota');
  assert.equal(outcome(true, 'STATUS: DONE', ['read_file'], { code: 5 }), 'error');
  assert.equal(outcome(true, 'STATUS: DONE', [], { code: 5, stderrTail: QUOTA_ERR }), 'error', 'the work is done, whatever stderr says');
});

test('a writer goes on only when the tree is as it was; otherwise it stops and names the files', () => {
  const { wt } = linkedWorktree();
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'from before\n');
  const go = (act, cwd = wt, role = 'builder') => {
    const next = agent({ out: 'STATUS: DONE' });
    const s = setup({ tools: { antigravity: agent({ out: DENIED, act }), codex: next }, cwd });
    return { r: s.dispatch(role), started: next.starts().length };
  };
  const clean = go('');
  assert.deepEqual([clean.r.code, clean.started], [0, 1], clean.r.err);
  const stops = (act, files, cwd, role) => {
    const { r, started } = go(act, cwd, role);
    assert.deepEqual([r.code, started], [1, 0], r.err);
    assert.ok(nextLine(r.err).startsWith(`next: antigravity was denied read_file after ${files}: do not start over; write a verify-and-finish brief`), r.err);
    assert.match(nextLine(r.err), /on this same tree$/);
  };
  stops("fs.appendFileSync('a.txt', 'two\\n'); fs.mkdirSync('sub'); fs.writeFileSync('sub/new.txt', 'x');", 'changing a.txt, sub/new.txt');
  stops("fs.appendFileSync('dirty.txt', 'more\\n');", 'changing dirty.txt');
  // A commit leaves git status and git diff as they were.
  stops("fs.writeFileSync('c.txt', 'x'); execFileSync('git', ['add', 'c.txt']); execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'work', '--', 'c.txt']);", 'changing c.txt');
  stops('', 'it may have changed files (the tree could not be compared)', tempDir('plain'));
  stops("fs.appendFileSync('dirty.txt', 'more\\n');", 'changing dirty.txt', wt, 'debugger');
  stops("execFileSync('git', ['checkout', '-q', '-b', 'elsewhere']);", 'changing the current branch');
  // A read-only role is not held to it, but what it left is said once. Outside a work tree there is nothing to compare.
  const read = go("fs.writeFileSync('probe.txt', 'x');", wt, 'refuter');
  assert.deepEqual([read.r.code, read.started], [0, 1], read.r.err);
  assert.deepEqual(read.r.err.match(/^WARN .*/gm), ['WARN dispatch: antigravity was denied read_file after changing probe.txt, though a refuter only reads: check what it left']);
  assert.doesNotMatch(go('', wt, 'refuter').r.err, /^WARN/m);
  assert.doesNotMatch(go('', tempDir('plain'), 'refuter').r.err, /^WARN/m);
});

test('a writer stops on its changed files with no tool left', () => {
  const { wt } = linkedWorktree();
  const alone = setup({ tools: { antigravity: agent({ out: DENIED, act: "fs.writeFileSync('new.txt', 'x');" }) }, cwd: wt });
  const r = alone.dispatch('builder', '--tool', 'antigravity');
  assert.match(nextLine(r.err), /after changing new\.txt: do not start over/);
});

test('a writer stops on a change made while its processes were checked', { skip: !WIN && 'only on Windows does orc list processes' }, () => {
  const { wt } = linkedWorktree();
  const late = path.join(tempDir('late'), 'orc-late.mjs');
  fs.writeFileSync(late, fs.readFileSync(ORC_ALONE, 'utf8').replace('() => [{', "() => (fs.writeFileSync('late.txt', 'x'), true) && [{").replace(/^/, "import fs from 'node:fs';\n"));
  const next = agent({ out: 'STATUS: DONE' });
  const s = setup({ tools: { antigravity: agent({ out: DENIED }), codex: next }, cwd: wt, orc: late });
  assert.match(nextLine(s.dispatch('builder').err), /after changing late\.txt: do not start over/);
  assert.equal(next.starts().length, 0);
});

test('tree state: a switched branch and work put away in the stash count as changes', () => {
  const { wt } = linkedWorktree();
  const change = (act) => {
    const before = treeState(wt);
    act();
    const { changed, files, refs } = treeChanges(before, treeState(wt));
    return { changed, files, refs };
  };
  assert.deepEqual(change(() => {}), { changed: false, files: [], refs: [] });
  assert.deepEqual(change(() => git(wt, 'checkout', '-q', '-b', 'elsewhere')), { changed: true, files: [], refs: ['the current branch'] });
  assert.deepEqual(change(() => git(wt, 'checkout', '-q', '--detach')), { changed: true, files: [], refs: ['the current branch'] });
  assert.deepEqual(change(() => git(wt, 'commit', '-q', '--allow-empty', '-m', 'empty')), { changed: true, files: [], refs: ['HEAD'] });
  assert.deepEqual(change(() => {
    fs.appendFileSync(path.join(wt, 'a.txt'), 'two\n');
    git(wt, 'stash', 'push', '-q');
  }), { changed: true, files: [], refs: ['the stash'] });
});

test('tree state: a file whose line endings alone changed counts, and one git cannot hash is "could not be compared"', () => {
  const { wt } = linkedWorktree();
  git(wt, 'config', 'core.autocrlf', 'true');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'two\n');
  const before = treeState(wt);
  fs.writeFileSync(path.join(wt, 'a.txt'), 'two\r\n');
  const after = treeState(wt);
  assert.deepEqual([after.status, after.change], [before.status, before.change], 'both hashes miss it');
  assert.deepEqual(treeChanges(before, after), { changed: true, files: ['a.txt'], refs: [] });
  // git lists an untracked repo as one name and cannot hash it.
  fs.mkdirSync(path.join(wt, 'inner'));
  git(path.join(wt, 'inner'), 'init', '-q');
  git(path.join(wt, 'inner'), 'commit', '-q', '--allow-empty', '-m', 'x');
  assert.throws(() => treeHashes(wt), /^Error: git hash-object failed: \S/);
  assert.equal(treeState(wt), null);
  assert.deepEqual(treeChanges(treeState(wt), treeState(wt)), { changed: true, files: [], refs: [] });
});

test('tree state: a renamed file is read from git status -z with its old name', () => {
  const { wt } = linkedWorktree();
  const clean = treeState(wt);
  git(wt, 'mv', 'a.txt', 'b c.txt');
  fs.writeFileSync(path.join(wt, 'z.txt'), 'x');
  const { files } = treeState(wt);
  assert.deepEqual([...files.keys()].sort(), ['b c.txt', 'z.txt'], 'the old name is not a file of its own');
  assert.match(files.get('b c.txt'), /^R {2}a\.txt [0-9a-f]{64}$/);
  assert.deepEqual(treeChanges(clean, treeState(wt)).files, ['b c.txt', 'z.txt']);
});

test('stillRunning on Windows: the run\'s own processes by parent pid and start time, and "cannot tell" for the rest', () => {
  const [began, exited] = [1_000_000, 1_060_000];
  const proc = { pid: 50, began, exited };
  const orc = { pid: process.pid, ppid: 7, started: began - 5000, name: 'node.exe' };
  const shell = { pid: 7, ppid: 6, started: began - 90000, name: 'pwsh.exe' };
  const check = (...rows) => stillRunning(proc, { platform: 'win32', list: () => [orc, shell, ...rows].map((r) => ({ name: 'x.exe', ...r })) });
  assert.equal(check(), null);
  const child = { pid: 60, ppid: 50, started: began + 10, name: 'child.exe' };
  assert.equal(check(child), 'processes it started are still running (child.exe 60)');
  assert.equal(check(child, { pid: 61, ppid: 60, started: began + 20, name: 'grand.exe' }), 'processes it started are still running (child.exe 60, grand.exe 61)');
  // Its pid was given to another process after it ended: that one's children are not the run's.
  assert.equal(check({ pid: 50, ppid: 7, started: exited + 5000 }, { pid: 62, ppid: 50, started: exited + 6000 }), null);
  assert.equal(check({ pid: 63, ppid: 50, started: began - 60000 }), null, 'started before the run');
  // Started by the shell of another window, by orc itself, or before the run by a parent that is gone.
  assert.equal(check({ pid: 64, ppid: 7, started: began + 10 }, { pid: 65, ppid: process.pid, started: exited + 10 }, { pid: 66, ppid: 999, started: began - 60000 }), null);
  const unsure = /^orc cannot tell whether its processes have ended \(started during the run by a process that is gone: lost\.exe 67\)$/;
  const lost = { pid: 67, ppid: 999, started: began + 10, name: 'lost.exe' };
  assert.match(check(lost), unsure, 'its parent may have been a shell the run started');
  assert.match(check(lost, { pid: 999, ppid: 7, started: exited }), unsure, 'and a younger process now has that parent\'s pid');
  assert.match(check({ ...lost, started: Number.NaN }), unsure);
  for (const list of [() => null, () => [], () => [shell]]) assert.match(stillRunning(proc, { platform: 'win32', list }), /^orc cannot tell .*\(they could not be listed\)$/);
});

test('stillRunning elsewhere: the run\'s process group, then its marker, and "cannot tell" for any other answer', () => {
  const check = (code, { platform = 'linux', marked = () => [], marker = 'm1' } = {}) => stillRunning({ pid: 50, marker }, { platform, marked, killProcess: (pid, signal) => {
    assert.deepEqual([pid, signal], [-50, 0], 'it only asks');
    if (code) throw Object.assign(new Error(code), { code });
  } });
  const left = 'orc cannot tell whether its processes have ended (one may have left its process group)';
  assert.equal(check('ESRCH', { marked: (m) => (m === 'm1' ? [61, 62] : []) }), 'processes it started are still running (pid 61, 62)');
  assert.equal(check('ESRCH', { marked: () => null }), left);
  assert.equal(check('ESRCH', { marker: null }), left);
  assert.equal(check('ESRCH', { platform: 'darwin' }), left, 'macOS shows no environments');
  assert.equal(check('ESRCH'), null);
  assert.equal(check(null), 'processes it started are still running (process group 50)');
  assert.equal(check('EPERM'), check(null));
  assert.equal(check('EINVAL'), 'orc cannot tell whether its processes have ended (EINVAL)');
});

test('markedProcesses finds the run\'s id in the environment a process started with, and says when it cannot look', () => {
  const procDir = tempDir('proc');
  const add = (pid, environ) => {
    fs.mkdirSync(path.join(procDir, String(pid)));
    if (environ !== null) fs.writeFileSync(path.join(procDir, String(pid), 'environ'), environ.join('\0'));
  };
  add(71, ['A=1', 'ORC_RUN=m1', '']);
  assert.equal(markedProcesses('m1', { procDir }), null, 'not a /proc that shows orc itself');
  add(process.pid, ['A=1']);
  add(72, ['ORC_RUN=m0:m1:m2']);
  add(73, ['ORC_RUN=m10', 'X=m1', 'NOT_ORC_RUN=m1']);
  add(74, null);
  fs.mkdirSync(path.join(procDir, 'sys'));
  assert.deepEqual(markedProcesses('m1', { procDir }).sort(), [71, 72]);
  assert.equal(markedProcesses('m1', { procDir: path.join(procDir, 'gone') }), null);
});

test('a run\'s processes carry its marker after those of the runs around it', async () => {
  const chunks = [];
  const out = { write: (c, done) => (chunks.push(c), done?.(), true), on() {}, off() {}, once() {} };
  const plan = { toolId: 'codex', stdin: null, exe: { command: process.execPath }, argv: ['-e', 'process.stdout.write(process.env.ORC_RUN)'] };
  const ended = {};
  assert.equal(await runDispatch(plan, { err: () => {}, ended, out, env: { ...process.env, ORC_RUN: 'outer' } }), 0);
  assert.match(ended.proc.marker, /^[0-9a-f]{16}$/);
  assert.equal(chunks.join(''), `outer:${ended.proc.marker}`);
});

test('on Linux a detached process of the run is found after it left the process group', { skip: process.platform !== 'linux' && 'Linux only' }, async () => {
  const note = path.join(tempDir('detached'), 'pid.txt');
  const plan = {
    toolId: 'codex', stdin: null, exe: { command: process.execPath },
    argv: ['-e', 'const c = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" }); c.unref(); require("fs").writeFileSync(process.argv[1], String(c.pid))', note],
  };
  const ended = {};
  assert.equal(await runDispatch(plan, { err: () => {}, ended }), 0);
  const pid = Number(fs.readFileSync(note, 'utf8'));
  try {
    assert.equal(stillRunning(ended.proc), `processes it started are still running (pid ${pid})`);
  } finally {
    process.kill(pid);
  }
});

test('the Windows process list holds this process with its parent and start time', { skip: !WIN && 'Windows only' }, () => {
  const all = listProcesses();
  const self = all.find((p) => p.pid === process.pid);
  assert.equal(self.ppid, process.ppid);
  assert.match(self.name, /^node/i);
  assert.ok(Math.abs(self.started - (Date.now() - process.uptime() * 1000)) < 2000, String(self.started));
  assert.equal(listProcesses({ runSync: () => ({ status: 1, stdout: '' }) }), null);
  assert.equal(listProcesses({ runSync: () => ({ error: new Error('ETIMEDOUT'), status: null, stdout: '1 0 1 x' }) }), null);
});

test('a writer does not go on while a process of the failed run is alive, and nothing kills that process', () => {
  const { wt } = linkedWorktree();
  const note = path.join(tempDir('child'), 'pid.txt');
  // On Windows a child dies with its Node parent unless it is detached; elsewhere a detached one leaves the group.
  const act = `const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: ${WIN}, stdio: 'ignore', windowsHide: true });
c.unref();
fs.writeFileSync(${JSON.stringify(note)}, String(c.pid));
// Long enough before the end that a run judged by its end alone would miss the child.
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);`;
  const next = agent({ out: 'STATUS: DONE' });
  const s = setup({ tools: { antigravity: agent({ out: DENIED, act }), codex: next }, cwd: wt, orc: ORC });
  const r = s.dispatch('builder');
  const pid = Number(fs.readFileSync(note, 'utf8'));
  try {
    assert.equal(r.code, 1, r.err);
    assert.equal(next.starts().length, 0);
    assert.match(nextLine(r.err), WIN ? new RegExp(`^next: antigravity was denied read_file, but processes it started are still running \\(.*node\\.exe ${pid}\\b.*\\): start nothing in this tree`) : /^next: antigravity was denied read_file, but processes it started are still running \(process group \d+\): start nothing in this tree/);
    assert.ok(process.kill(pid, 0), 'still alive');
  } finally {
    process.kill(pid);
  }
});

test('inside Claude Code a chain that reaches claude-code starts nothing and exits 3, before or after a failed run', () => {
  // The variable the adapter names, which `brief lint` reads too: with it the two agree.
  const env = { CLAUDECODE: '1' };
  const claude = agent({ out: 'report' });
  const inSession = /^next: dispatch the (scout|builder) in-session by its roster name with this same brief/;
  const first = setup({ tools: { 'claude-code': claude, codex: agent({}) }, env });
  const r = first.dispatch('builder');
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, inSession);
  assert.equal(r.out, '');
  assert.match(first.run('brief', 'lint', BRIEF, '--role', 'builder').err, /^next: dispatch the builder by its roster name with this brief$/m);
  const denied = agent({ out: DENIED });
  const after = setup({ tools: { antigravity: denied, 'claude-code': claude }, env });
  const r2 = after.dispatch('scout');
  assert.equal(r2.code, 3, r2.err);
  assert.match(nextLine(r2.err), inSession);
  assert.equal(denied.starts().length, 1);
  assert.equal(claude.starts().length, 0);
  assert.equal(first.dispatch('scout', '--tool', 'claude-code').code, 0, 'an explicit --tool still runs');
  assert.equal(claude.starts().length, 1);
  const outside = setup({ tools: { 'claude-code': claude }, env: { CLAUDE_CODE_SESSION_ID: 'sess-1' } });
  assert.equal(outside.dispatch('scout').code, 0, 'and so does a chain outside Claude Code');
  assert.equal(claude.starts().length, 2);
});

test('dispatch warns once, and goes on, when the brief\'s Worktree is another folder than the one it runs in', () => {
  const { main, wt } = linkedWorktree();
  fs.mkdirSync(path.join(wt, 'sub'));
  const text = fs.readFileSync(BRIEF, 'utf8');
  const go = (named, cwd, carried = '') => {
    const brief = path.join(tempDir('brief'), 'brief.md');
    fs.writeFileSync(brief, text.replace('Worktree: /w on', () => `${carried}Worktree: ${named} on`));
    const r = setup({ tools: { antigravity: agent({ out: DENIED }), codex: agent({ out: 'report' }) }, cwd }).run('dispatch', '--role', 'scout', '--brief', brief);
    assert.equal(r.code, 0, r.err);
    return r.err.match(/^WARN dispatch: the brief's Worktree.*/gm) ?? [];
  };
  assert.deepEqual(go(wt, main), [`WARN dispatch: the brief's Worktree is ${wt}, but this run works in ${main}`]);
  assert.equal(go(`\`${path.join(wt, 'sub')}\``, wt).length, 1, 'a folder in the tree is not its top');
  if (WIN) assert.equal(go(`/${wt[0].toLowerCase()}${slash(wt).slice(2)}`, main).length, 1, 'a Git Bash path');
  for (const [named, cwd] of [[wt, wt], [slash(wt), path.join(wt, 'sub')], [path.join(main, 'gone'), wt]]) assert.deepEqual(go(named, cwd), [], named);
  assert.deepEqual(go(wt, wt, `> Worktree: ${main} on b @ 1a2b3c4, a carried report\n   `), []);
});
