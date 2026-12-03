import { test } from 'node:test';
import { isolateHome } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse, normalizeEol, isGenerated } from '../tools/lib/frontmatter.mjs';
import { parseMarchingOrders } from '../tools/lib/brief.mjs';
import { pluginSourceOf, MIN_README_WORDS, withoutBoard } from '../tools/lib/plugin.mjs';
import { PROCEDURES } from '../core/procedures.mjs';
import { main, buildPluginFiles, pluginProblems, isOrcGenerated } from '../tools/orc.mjs';

// No test in this file can reach the real home folder: commands that default --home use this scratch one.
isolateHome();

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => normalizeEol(fs.readFileSync(f, 'utf8'));

const temps = [];
function tempDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `orc-plugin-${name}-`));
  temps.push(dir);
  return dir;
}
process.env.ORC_DATA_DIR = tempDir('data');
process.on('exit', () => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});

async function run(argv) {
  const out = [];
  const err = [];
  const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => '' });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function copyBaseRepo(name) {
  const copy = tempDir(name);
  for (const p of ['core', 'models.json', 'adapters', 'tools/lib', 'tests/golden', 'review', 'LICENSE', 'package.json', 'CHANGELOG.md']) {
    fs.cpSync(path.join(REPO, p), path.join(copy, p), { recursive: true });
  }
  return copy;
}

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walkFiles(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

const canLink = (() => {
  const d = tempDir('jprobe');
  try {
    fs.mkdirSync(path.join(d, 't'));
    fs.symlinkSync(path.join(d, 't'), path.join(d, 'l'), 'junction');
    return true;
  } catch {
    return false;
  }
})();

test('plugin build: exact file list from real roles, review/ and LICENSE, deterministic LF, JSON format, ignores models.local.json', async () => {
  const realRoleNames = fs
    .readdirSync(path.join(REPO, 'core', 'roles'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => f.slice(0, -3))
    .filter((n) => n === 'builder' || n === 'refuter' || n.startsWith('review-'))
    .sort();
  assert.ok(realRoleNames.includes('builder') && realRoleNames.includes('refuter'));
  assert.strictEqual(realRoleNames.length, 9, 'nine plugin roles');

  const reviewRoot = path.join(REPO, 'review');
  const realReviewRels = walkFiles(reviewRoot)
    .map((abs) => path.relative(reviewRoot, abs).replace(/\\/g, '/'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.ok(realReviewRels.length >= 18, `expected real review/ tree (>= 18 files), got ${realReviewRels.length}`);
  assert.ok(realReviewRels.includes('PROCEDURE.md') && realReviewRels.includes('lanes/code-reviewer.md'));

  const files = await buildPluginFiles(REPO);
  const expectedPaths = [
    '.claude-plugin/marketplace.json',
    'plugins/orc/.claude-plugin/plugin.json',
    'plugins/orc/README.md',
    'plugins/orc/LICENSE',
    ...realRoleNames.map((n) => `plugins/orc/agents/${n}.md`),
    'plugins/orc/skills/build-loop/SKILL.md',
    'plugins/orc/skills/pre-pr-review/SKILL.md',
    ...realReviewRels.map((r) => `plugins/orc/review/${r}`),
    'plugins/orc/.claude-plugin/icon.png',
  ];
  assert.deepStrictEqual(files.map((f) => f.path), expectedPaths);

  const icon = files.find((f) => f.path === 'plugins/orc/.claude-plugin/icon.png');
  assert.ok(Buffer.isBuffer(icon.content), 'icon content is a Buffer');
  assert.ok(icon.content.equals(fs.readFileSync(path.join(REPO, 'adapters', 'claude-code', 'plugin-icon.png'))), 'icon is a byte copy');
  assert.deepStrictEqual(pluginSourceOf(icon), { src: 'adapters/claude-code/plugin-icon.png', those: false });

  const byPath = new Map(files.map((f) => [f.path, f.content]));
  for (const f of files) {
    if (Buffer.isBuffer(f.content)) continue;
    assert.ok(!f.content.includes('\r'), `${f.path}: LF only`);
    if (f.path.endsWith('.json')) {
      assert.strictEqual(f.content, `${JSON.stringify(JSON.parse(f.content), null, 2)}\n`, `${f.path}: 2-space JSON with trailing LF`);
      assert.strictEqual(isOrcGenerated(f.content), false, `${f.path}: JSON has no generated marker`);
    }
  }

  // Every plugin agent is the Claude Code golden agent without its board instructions, and carries no generated marker.
  for (const name of realRoleNames) {
    const content = byPath.get(`plugins/orc/agents/${name}.md`);
    const golden = read(path.join(REPO, 'tests', 'golden', 'claude-code', '.claude', 'agents', `${name}.md`));
    assert.strictEqual(content, withoutBoard(golden, name), `plugins/orc/agents/${name}.md matches claude-code golden without the board`);
    assert.doesNotMatch(content, /localhost|board.js|ORC_BOARD_PORT|Board progress|^BOARD: /im, `plugins/orc/agents/${name}.md has no board instructions`);
    assert.strictEqual(isOrcGenerated(content), false, `plugins/orc/agents/${name}.md carries no marker`);
  }

  // Every file under review/ has an identical LF copy in the build, with no generated marker.
  for (const rel of realReviewRels) {
    const copied = byPath.get(`plugins/orc/review/${rel}`);
    const source = read(path.join(reviewRoot, ...rel.split('/')));
    assert.strictEqual(copied, source, `plugins/orc/review/${rel} matches review/${rel}`);
    assert.strictEqual(isOrcGenerated(copied), false, `plugins/orc/review/${rel} carries no marker`);
  }

  // LICENSE is an LF copy of the root LICENSE with no generated marker.
  assert.strictEqual(byPath.get('plugins/orc/LICENSE'), read(path.join(REPO, 'LICENSE')));
  assert.strictEqual(isOrcGenerated(byPath.get('plugins/orc/LICENSE')), false);

  // pluginSourceOf maps copied review files, LICENSE, agents, skills and manifest/README.
  assert.deepStrictEqual(pluginSourceOf({ path: 'plugins/orc/review/PROCEDURE.md' }), { src: 'review/PROCEDURE.md', those: false });
  assert.deepStrictEqual(pluginSourceOf({ path: 'plugins/orc/review/lanes/code-reviewer.md' }), { src: 'review/lanes/code-reviewer.md', those: false });
  assert.deepStrictEqual(pluginSourceOf({ path: 'plugins/orc/LICENSE' }), { src: 'LICENSE', those: false });
  assert.deepStrictEqual(pluginSourceOf({ path: 'plugins/orc/agents/builder.md', role: 'builder' }), { src: 'core/roles/builder.md', those: false });
  assert.deepStrictEqual(pluginSourceOf({ path: 'plugins/orc/skills/build-loop/SKILL.md' }), { src: 'core/AGENTS.md / tools/lib/plugin.mjs', those: true });
  assert.deepStrictEqual(pluginSourceOf({ path: 'plugins/orc/skills/pre-pr-review/SKILL.md' }), { src: 'core/procedures.mjs / tools/lib/plugin.mjs', those: true });
  assert.deepStrictEqual(pluginSourceOf({ path: 'plugins/orc/README.md' }), { src: 'tools/lib/plugin.mjs', those: false });

  // models.local.json is never read by the plugin build.
  const copy = copyBaseRepo('nolocal');
  fs.writeFileSync(path.join(copy, 'models.local.json'), JSON.stringify({ 'claude-code': { high: { model: 'haiku' } } }));
  const builtCopy = await buildPluginFiles(copy);
  assert.deepStrictEqual(builtCopy.map((f) => [f.path, f.content]), files.map((f) => [f.path, f.content]));
});

test('plugin.json, marketplace.json and plugin README: exact schema, version from package.json, standard folders, no agents/skills', async () => {
  const files = await buildPluginFiles(REPO);
  const byPath = new Map(files.map((f) => [f.path, f.content]));
  const pj = JSON.parse(byPath.get('plugins/orc/.claude-plugin/plugin.json'));
  const mj = JSON.parse(byPath.get('.claude-plugin/marketplace.json'));

  assert.deepStrictEqual(Object.keys(pj).sort(), ['author', 'description', 'homepage', 'keywords', 'license', 'name', 'repository', 'version']);
  assert.strictEqual(pj.name, 'orc');
  assert.ok(typeof pj.description === 'string' && pj.description.trim().length > 0);
  assert.deepStrictEqual(pj.author, { name: 'Co0pDawg' });
  assert.strictEqual(Object.hasOwn(pj.author, 'email'), false);
  assert.strictEqual(pj.license, 'MIT');
  assert.strictEqual(pj.homepage, 'https://github.com/Co0pDawg/Orc-istration');
  assert.strictEqual(pj.repository, 'https://github.com/Co0pDawg/Orc-istration');
  assert.deepStrictEqual(pj.keywords, ['orchestration', 'code-review', 'multi-agent', 'subagents']);
  assert.strictEqual(pj.version, JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version, 'version comes from package.json');
  assert.strictEqual(Object.hasOwn(pj, 'agents'), false, 'no agents field: standard agents/ folder loads by default');
  assert.strictEqual(Object.hasOwn(pj, 'skills'), false, 'no skills field: standard skills/ folder loads by default');

  assert.strictEqual(mj.name, 'orc-istration');
  assert.ok(typeof mj.description === 'string' && mj.description.trim().length > 0);
  assert.deepStrictEqual(mj.owner, { name: 'Co0pDawg' });
  assert.deepStrictEqual(mj.plugins, [{ name: 'orc', source: './plugins/orc', description: pj.description }]);

  const readme = byPath.get('plugins/orc/README.md');
  const words = readme.split(/\s+/).filter(Boolean).length;
  const lineCount = readme.trimEnd().split('\n').length;
  assert.ok(words >= MIN_README_WORDS, `plugin README has ${words} words (>= ${MIN_README_WORDS})`);
  assert.ok(lineCount < 60, `plugin README has ${lineCount} lines (< 60)`);
  for (const needle of [
    '/plugin marketplace add Co0pDawg/Orc-istration',
    '/plugin install orc@orc-istration',
    '/plugin uninstall orc@orc-istration',
    '/orc:build-loop',
    'Fix the CSV parser so empty fields stay empty instead of shifting columns',
    '/orc:pre-pr-review',
    '/orc:pre-pr-review code errors',
    'orc:builder',
    'orc:refuter',
    'orc:review-verifier',
    'CLAUDE.md',
    'the High tier (`opus`)',
    'the Mid tier (`sonnet`)',
    '`lite`',
    'review/',
    'generated copies',
    'https://github.com/Co0pDawg/Orc-istration',
    'MIT',
  ]) {
    assert.ok(readme.includes(needle), `plugin README mentions ${needle}`);
  }
});

test('build-loop skill: front matter, marker, 11 marching orders, Build loop without Test runs, plugin notes', async () => {
  const files = await buildPluginFiles(REPO);
  const skill = files.find((f) => f.path === 'plugins/orc/skills/build-loop/SKILL.md');
  assert.ok(skill);
  const { data, body } = parse(skill.content);
  assert.deepStrictEqual(Object.keys(data).sort(), ['description', 'name']);
  assert.strictEqual(data.name, 'build-loop');
  assert.ok(typeof data.description === 'string' && data.description.trim().length > 0);
  assert.ok(isOrcGenerated(skill.content));
  assert.ok(isGenerated(body.split('\n')[0]), 'generated marker is first body line');

  const agentsMd = read(path.join(REPO, 'core', 'AGENTS.md'));
  const items = parseMarchingOrders(agentsMd);
  assert.strictEqual(items.length, 11);
  for (const it of items) {
    assert.ok(body.includes(`${it.n}. ${it.text}`), `build-loop embeds marching-order item ${it.n}`);
  }
  assert.ok(body.includes('Spec → builder → refuter → orchestrator reads the diff.'));
  assert.ok(body.includes('- REWORK: resume the same builder with the must-fixes, then send a fresh refuter.'));
  assert.ok(!body.includes('### Test runs'), 'does not include ### Test runs heading');
  assert.ok(!body.includes('Builders run filtered tests only'), 'does not include ### Test runs text');

  for (const needle of ['orc:builder', 'orc:refuter', 'SendMessage', 'BOARD: none', 'opus', 'sonnet', 'orc:pre-pr-review', '$ARGUMENTS']) {
    assert.ok(body.includes(needle), `build-loop notes mention ${needle}`);
  }
});

test('pre-pr-review skill: front matter, exact allowed-tools, marker, every named review/... path exists in repo and plugin', async () => {
  const files = await buildPluginFiles(REPO);
  const skill = files.find((f) => f.path === 'plugins/orc/skills/pre-pr-review/SKILL.md');
  assert.ok(skill);
  const expectedHint = PROCEDURES.find((p) => p.name === 'pre-pr-review').argumentHint;
  const { data, body } = parse(skill.content);
  assert.strictEqual(data.name, 'pre-pr-review');
  assert.ok(typeof data.description === 'string' && data.description.trim().length > 0);
  assert.strictEqual(data['argument-hint'], expectedHint);
  assert.strictEqual(data['allowed-tools'], 'Read(${CLAUDE_PLUGIN_ROOT}/**)');
  assert.ok(skill.content.split('\n').includes('allowed-tools: Read(${CLAUDE_PLUGIN_ROOT}/**)'), 'exact allowed-tools line');
  assert.ok(isOrcGenerated(skill.content));
  assert.ok(isGenerated(body.split('\n')[0]), 'generated marker is first body line');

  const reviewPaths = [...body.matchAll(/\breview\/[A-Za-z0-9_./-]+\.md\b/g)].map((m) => m[0]);
  assert.ok(reviewPaths.includes('review/PROCEDURE.md'), 'names review/PROCEDURE.md');
  for (const rel of reviewPaths) {
    assert.ok(fs.existsSync(path.join(REPO, ...rel.split('/'))), `named review path exists: ${rel}`);
    assert.ok(files.some((f) => f.path === `plugins/orc/${rel}`), `named review path is copied into plugin: ${rel}`);
  }

  for (const needle of ['${CLAUDE_PLUGIN_ROOT}', '$ARGUMENTS', 'orc:', 'run_in_background: true', 'SendMessage', 'AskUserQuestion', 'Routed agents', 'Step 5', 'Step 6']) {
    assert.ok(body.includes(needle), `pre-pr-review mentions ${needle}`);
  }
});

test('extraction and source errors throw in temp repo copy; check and golden fail cleanly', async () => {
  const agentsPath = (dir) => path.join(dir, 'core', 'AGENTS.md');
  const orig = read(path.join(REPO, 'core', 'AGENTS.md'));

  // Missing ## Marching orders
  const noOrders = copyBaseRepo('missing-orders');
  fs.writeFileSync(agentsPath(noOrders), orig.replace(/^## Marching orders[\s\S]*?(?=^## Orchestration Board)/m, ''));
  await assert.rejects(() => buildPluginFiles(noOrders), /Marching orders/);
  const chk1 = await run(['check', '--repo', noOrders]);
  assert.strictEqual(chk1.code, 1);
  assert.match(chk1.err, /FAIL .*Marching orders/);
  const g1 = await run(['golden', '--repo', noOrders]);
  assert.strictEqual(g1.code, 1);
  assert.match(g1.err, /Marching orders/);
  assert.strictEqual(fs.existsSync(path.join(noOrders, '.claude-plugin')), false);
  assert.strictEqual(fs.existsSync(path.join(noOrders, 'plugins')), false);

  // Missing ## Build loop
  const noLoop = copyBaseRepo('missing-loop');
  fs.writeFileSync(agentsPath(noLoop), orig.replace(/^## Build loop[\s\S]*?(?=^### Test runs)/m, ''));
  await assert.rejects(() => buildPluginFiles(noLoop), /Build loop/);

  // Empty ## Build loop
  const emptyLoop = copyBaseRepo('empty-loop');
  fs.writeFileSync(agentsPath(emptyLoop), orig.replace(/^## Build loop[\s\S]*?(?=^### Test runs)/m, '## Build loop\n\n'));
  await assert.rejects(() => buildPluginFiles(emptyLoop), /Build loop.*empty/i);

  // Missing LICENSE
  const noLicense = copyBaseRepo('missing-license');
  fs.rmSync(path.join(noLicense, 'LICENSE'));
  await assert.rejects(() => buildPluginFiles(noLicense), /LICENSE is missing/);

  // Missing review/
  const noReview = copyBaseRepo('missing-review');
  fs.rmSync(path.join(noReview, 'review'), { recursive: true, force: true });
  await assert.rejects(() => buildPluginFiles(noReview), /review\/ has no files/);

  // A second heading with the same prefix
  const twoLoops = copyBaseRepo('two-loops');
  fs.writeFileSync(agentsPath(twoLoops), `## Build loop notes\nnot the rules\n\n${orig}`);
  await assert.rejects(() => buildPluginFiles(twoLoops), /more than one heading starting "## Build loop"/);

  // Missing icon source: check and golden both fail, golden writes nothing
  const noIcon = copyBaseRepo('missing-icon');
  fs.rmSync(path.join(noIcon, 'adapters', 'claude-code', 'plugin-icon.png'));
  const chkIcon = await run(['check', '--repo', noIcon]);
  assert.strictEqual(chkIcon.code, 1);
  assert.match(chkIcon.err, /plugin-icon\.png is missing/);
  const gIcon = await run(['golden', '--repo', noIcon]);
  assert.strictEqual(gIcon.code, 1);
  assert.match(gIcon.err, /plugin-icon\.png is missing/);
  assert.strictEqual(fs.existsSync(path.join(noIcon, 'plugins')), false);
});

test('check catches a changed or missing icon and a BOM or UTF-16 text file; golden repairs them', async () => {
  const copy = copyBaseRepo('icon-bom');
  assert.strictEqual((await run(['golden', '--repo', copy])).code, 0);
  const icon = path.join(copy, 'plugins', 'orc', '.claude-plugin', 'icon.png');
  const manifest = path.join(copy, 'plugins', 'orc', '.claude-plugin', 'plugin.json');
  const skill = path.join(copy, 'plugins', 'orc', 'skills', 'build-loop', 'SKILL.md');
  const iconBytes = fs.readFileSync(icon);
  const manifestText = fs.readFileSync(manifest, 'utf8');
  const skillText = fs.readFileSync(skill, 'utf8');

  fs.writeFileSync(icon, Buffer.concat([iconBytes, Buffer.from('x')]));
  fs.writeFileSync(manifest, `﻿${manifestText}`);
  fs.writeFileSync(skill, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(skillText, 'utf16le')]));
  const chk = await run(['check', '--repo', copy]);
  assert.strictEqual(chk.code, 1);
  assert.match(chk.err, /plugins\/orc\/\.claude-plugin\/icon\.png: differs from the build \(binary\)/);
  assert.match(chk.err, /plugins\/orc\/\.claude-plugin\/plugin\.json: differs from the build \(byte-order mark or UTF-16 encoding\)/);
  assert.match(chk.err, /plugins\/orc\/skills\/build-loop\/SKILL\.md: differs from the build \(byte-order mark or UTF-16 encoding\)/);

  const g = await run(['golden', '--repo', copy]);
  assert.strictEqual(g.code, 0);
  for (const rel of ['plugins/orc/.claude-plugin/icon.png', 'plugins/orc/.claude-plugin/plugin.json', 'plugins/orc/skills/build-loop/SKILL.md']) {
    assert.match(g.out, new RegExp(`^wrote ${rel.replace(/\./g, '\\.')}$`, 'm'));
  }
  assert.ok(fs.readFileSync(icon).equals(iconBytes));
  assert.strictEqual(fs.readFileSync(manifest, 'utf8'), manifestText);

  fs.rmSync(icon);
  const chk2 = await run(['check', '--repo', copy]);
  assert.strictEqual(chk2.code, 1);
  assert.match(chk2.err, /plugins\/orc\/\.claude-plugin\/icon\.png: missing \(generated from adapters\/claude-code\/plugin-icon\.png/);
  assert.strictEqual((await run(['golden', '--repo', copy])).code, 0);
  assert.strictEqual((await run(['check', '--repo', copy])).code, 0);
});

test('check fails with a clear message when the built plugin README is under 40 words', async () => {
  const copy = copyBaseRepo('short-readme');
  assert.strictEqual((await run(['golden', '--repo', copy])).code, 0);

  // Direct pluginProblems check on a built file list whose README is under 40 words.
  const built = await buildPluginFiles(copy);
  const shortFiles = built.map((f) => (f.path === 'plugins/orc/README.md' ? { ...f, content: '# orc\n\nToo short.\n' } : f));
  const problems = pluginProblems(copy, shortFiles);
  assert.ok(
    problems.some((p) => /^plugins\/orc\/README\.md: has only 4 words; must be at least 40 words/.test(p)),
    problems.join('\n'),
  );

  // End-to-end CLI check in a temp copy with tools/orc.mjs and a shortened plugin README template.
  fs.copyFileSync(path.join(REPO, 'tools', 'orc.mjs'), path.join(copy, 'tools', 'orc.mjs'));
  const pluginLib = path.join(copy, 'tools', 'lib', 'plugin.mjs');
  const origLib = read(pluginLib);
  const shortLib = origLib.replace(
    /function renderPluginReadme\([^)]*\)\s*\{[\s\S]*?\n\}/,
    "function renderPluginReadme() {\n  return '# orc\\n\\nToo short.\\n';\n}",
  );
  assert.notStrictEqual(shortLib, origLib, 'patched renderPluginReadme in temp copy');
  fs.writeFileSync(pluginLib, shortLib);
  fs.writeFileSync(path.join(copy, 'plugins', 'orc', 'README.md'), '# orc\n\nToo short.\n');
  const fakeHome = tempDir('short-readme-home');
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
  const r = spawnSync(process.execPath, [path.join(copy, 'tools', 'orc.mjs'), 'check', '--repo', copy], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 1, r.stdout);
  assert.match(r.stderr, /^FAIL plugins\/orc\/README\.md: has only 4 words; must be at least 40 words/m);
  assert.strictEqual(r.stderr.trim().split('\n').filter((l) => l.startsWith('FAIL ')).length, 1, r.stderr);
});

test('check and golden: parity, review/ edit, modified, missing, stale, plugins/other preserved, CRLF, --tool scoping', async () => {
  const copy = copyBaseRepo('parity');

  // First golden writes all plugin files, leaves all tests/golden unchanged.
  const first = await run(['golden', '--repo', copy]);
  assert.strictEqual(first.code, 0, first.err);
  const firstLines = first.out.split('\n');
  assert.ok(firstLines.filter((l) => l.startsWith('wrote ')).every((l) => /^wrote (\.claude-plugin\/marketplace\.json|plugins\/orc\/)/.test(l)), first.out);
  assert.ok(firstLines.filter((l) => l.includes('tests/golden/')).every((l) => l.startsWith('unchanged ')));

  // Second golden reports everything unchanged.
  const second = await run(['golden', '--repo', copy]);
  assert.strictEqual(second.code, 0, second.err);
  assert.ok(second.out.split('\n').every((l) => l.startsWith('unchanged ')), second.out);

  // check passes and mentions plugin files.
  const ok = await run(['check', '--repo', copy]);
  assert.strictEqual(ok.code, 0, ok.err);
  assert.match(ok.out, /check ok:.*plugin files/);

  // CRLF checkout still passes check.
  const pjFile = path.join(copy, 'plugins', 'orc', '.claude-plugin', 'plugin.json');
  const mjFile = path.join(copy, '.claude-plugin', 'marketplace.json');
  fs.writeFileSync(pjFile, read(pjFile).replace(/\n/g, '\r\n'));
  fs.writeFileSync(mjFile, read(mjFile).replace(/\n/g, '\r\n'));
  const crlf = await run(['check', '--repo', copy]);
  assert.strictEqual(crlf.code, 0, crlf.err);

  // Editing a review/ file in the temp copy makes check fail on the copy and golden fix it.
  const srcReview = path.join(copy, 'review', 'lanes', 'code-reviewer.md');
  fs.appendFileSync(srcReview, '\nExtra review rule.\n');
  const reviewDrift = await run(['check', '--repo', copy]);
  assert.strictEqual(reviewDrift.code, 1);
  assert.match(
    reviewDrift.err,
    /^FAIL plugins\/orc\/review\/lanes\/code-reviewer\.md: differs from the build at line \d+ \(generated from review\/lanes\/code-reviewer\.md; edit that, then run node tools\/orc\.mjs golden\)$/m,
  );
  const reviewFixed = await run(['golden', '--repo', copy]);
  assert.strictEqual(reviewFixed.code, 0, reviewFixed.err);
  assert.match(reviewFixed.out, /^wrote plugins\/orc\/review\/lanes\/code-reviewer\.md$/m);
  assert.strictEqual((await run(['check', '--repo', copy])).code, 0);

  // Modified, missing, stale under plugins/orc/ (including review/lanes/x.md), plus extra files under .claude-plugin/ and plugins/other/.
  const skillFile = path.join(copy, 'plugins', 'orc', 'skills', 'build-loop', 'SKILL.md');
  fs.appendFileSync(skillFile, 'hand edit\n');
  fs.rmSync(pjFile);
  fs.rmSync(mjFile);
  const refuterFile = path.join(copy, 'plugins', 'orc', 'agents', 'refuter.md');
  fs.rmSync(refuterFile);
  const staleAgent = path.join(copy, 'plugins', 'orc', 'agents', 'gone.md');
  fs.writeFileSync(staleAgent, 'old\n');
  const staleLane = path.join(copy, 'plugins', 'orc', 'review', 'lanes', 'x.md');
  fs.writeFileSync(staleLane, 'stale lane\n');
  const metaExtra = path.join(copy, '.claude-plugin', 'custom.txt');
  fs.writeFileSync(metaExtra, 'keep\n');
  const otherPlugin = path.join(copy, 'plugins', 'other', 'x.md');
  fs.mkdirSync(path.dirname(otherPlugin), { recursive: true });
  fs.writeFileSync(otherPlugin, 'other plugin\n');

  const broken = await run(['check', '--repo', copy]);
  assert.strictEqual(broken.code, 1);
  assert.match(broken.err, /^FAIL \.claude-plugin\/marketplace\.json: missing \(.*run node tools\/orc\.mjs golden\)$/m);
  assert.match(broken.err, /^FAIL plugins\/orc\/\.claude-plugin\/plugin\.json: missing \(.*run node tools\/orc\.mjs golden\)$/m);
  assert.match(broken.err, /^FAIL plugins\/orc\/agents\/refuter\.md: missing \(.*run node tools\/orc\.mjs golden\)$/m);
  assert.match(broken.err, /^FAIL plugins\/orc\/skills\/build-loop\/SKILL\.md: differs from the build at line \d+ \(.*run node tools\/orc\.mjs golden\)$/m);
  assert.match(broken.err, /^FAIL plugins\/orc\/agents\/gone\.md: stale \(no source generates it; run node tools\/orc\.mjs golden\)$/m);
  assert.match(broken.err, /^FAIL plugins\/orc\/review\/lanes\/x\.md: stale \(no source generates it; run node tools\/orc\.mjs golden\)$/m);
  assert.doesNotMatch(broken.err, /custom\.txt/, 'extra files under .claude-plugin/ are not stale');
  assert.doesNotMatch(broken.err, /plugins\/other/, 'files under plugins/other/ are not stale');

  // golden --tool <other> does not touch the plugin.
  const other = await run(['golden', '--tool', 'cursor', '--repo', copy]);
  assert.strictEqual(other.code, 0, other.err);
  assert.strictEqual(fs.existsSync(pjFile), false, 'golden --tool cursor does not recreate plugin.json');
  assert.strictEqual(fs.existsSync(mjFile), false, 'golden --tool cursor does not recreate marketplace.json');
  assert.strictEqual(fs.existsSync(staleAgent), true, 'golden --tool cursor does not delete stale plugin file');
  assert.strictEqual(fs.existsSync(staleLane), true, 'golden --tool cursor does not delete stale review lane file');

  // golden --tool claude-code repairs the plugin, deletes stale under plugins/orc/, keeps extras under .claude-plugin/ and plugins/other/.
  const fixed = await run(['golden', '--tool', 'claude-code', '--repo', copy]);
  assert.strictEqual(fixed.code, 0, fixed.err);
  assert.match(fixed.out, /^wrote \.claude-plugin\/marketplace\.json$/m);
  assert.match(fixed.out, /^wrote plugins\/orc\/\.claude-plugin\/plugin\.json$/m);
  assert.match(fixed.out, /^wrote plugins\/orc\/agents\/refuter\.md$/m);
  assert.match(fixed.out, /^wrote plugins\/orc\/skills\/build-loop\/SKILL\.md$/m);
  assert.match(fixed.out, /^deleted plugins\/orc\/agents\/gone\.md$/m);
  assert.match(fixed.out, /^deleted plugins\/orc\/review\/lanes\/x\.md$/m);
  assert.strictEqual(fs.existsSync(staleAgent), false);
  assert.strictEqual(fs.existsSync(staleLane), false);
  assert.strictEqual(fs.readFileSync(metaExtra, 'utf8'), 'keep\n', '.claude-plugin/ extra file untouched');
  assert.strictEqual(fs.readFileSync(otherPlugin, 'utf8'), 'other plugin\n', 'plugins/other/x.md untouched');
  assert.strictEqual((await run(['check', '--repo', copy])).code, 0);
});

test('golden refuses a linked plugins, plugins/orc, subfolder or .claude-plugin folder before any write (goldens included)', { skip: canLink ? false : 'this platform cannot create a junction or directory symlink' }, async () => {
  for (const linked of [['plugins'], ['plugins', 'orc'], ['plugins', 'orc', 'agents'], ['.claude-plugin']]) {
    const copy = copyBaseRepo('link-refuse');
    assert.strictEqual((await run(['golden', '--repo', copy])).code, 0);
    // Dirty one golden file too so we verify nothing is written anywhere when a plugin path is linked.
    const dirtyGolden = path.join(copy, 'tests', 'golden', 'cursor', '.cursor', 'agents', 'scout.md');
    fs.appendFileSync(dirtyGolden, 'dirty\n');
    const dirtyBefore = fs.readFileSync(dirtyGolden, 'utf8');

    const outside = tempDir('plugin-outside');
    const canary = path.join(outside, 'victim.txt');
    fs.writeFileSync(canary, 'keep me\n');
    const target = path.join(copy, ...linked);
    fs.rmSync(target, { recursive: true, force: true });
    fs.symlinkSync(outside, target, 'junction');

    const r = await run(['golden', '--repo', copy]);
    assert.strictEqual(r.code, 1, linked.join('/'));
    assert.match(r.err, /^refused: .*(symlink or junction|resolves outside)/m);
    assert.match(r.err, /nothing written: unsafe plugin path/);
    assert.strictEqual(r.out, '');
    assert.strictEqual(fs.readFileSync(canary, 'utf8'), 'keep me\n');
    assert.strictEqual(fs.readFileSync(dirtyGolden, 'utf8'), dirtyBefore, 'no golden written when plugin path is unsafe');
  }
});

test('the committed plugin equals the build', async () => {
  const built = await buildPluginFiles(REPO);
  const builtPluginPaths = new Set();
  for (const f of built) {
    const disk = path.join(REPO, ...f.path.split('/'));
    assert.ok(fs.existsSync(disk), `committed plugin file exists: ${f.path}`);
    if (Buffer.isBuffer(f.content)) assert.ok(fs.readFileSync(disk).equals(f.content), `committed plugin file matches build: ${f.path}`);
    else assert.strictEqual(read(disk), f.content, `committed plugin file matches build: ${f.path}`);
    if (f.path.startsWith('plugins/orc/')) builtPluginPaths.add(f.path);
  }
  const onDiskPlugin = walkFiles(path.join(REPO, 'plugins', 'orc'))
    .map((p) => path.relative(REPO, p).replace(/\\/g, '/'))
    .sort();
  assert.deepStrictEqual(onDiskPlugin, [...builtPluginPaths].sort(), 'no stale files under plugins/orc/');
});

test('check reports a plugin file whose name differs only by case; golden fixes it', async () => {
  const copy = copyBaseRepo('case-name');
  assert.strictEqual((await run(['golden', '--repo', copy])).code, 0);
  const dir = path.join(copy, 'plugins', 'orc', '.claude-plugin');
  fs.renameSync(path.join(dir, 'plugin.json'), path.join(dir, 'PLUGIN.JSON'));
  const chk = await run(['check', '--repo', copy]);
  assert.strictEqual(chk.code, 1);
  // A case-insensitive file system names the other spelling; a case-sensitive one reports it missing and stale.
  assert.match(chk.err, /plugins\/orc\/\.claude-plugin\/plugin\.json: (on disk as plugins\/orc\/\.claude-plugin\/PLUGIN\.JSON, which differs only by case|missing)/);
  assert.strictEqual((await run(['golden', '--repo', copy])).code, 0);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['icon.png', 'plugin.json']);
  assert.strictEqual((await run(['check', '--repo', copy])).code, 0);
});

test('the tier models in the skills and README come from models.json; staging names only selected agents', async () => {
  const copy = copyBaseRepo('tier-models');
  const modelsFile = path.join(copy, 'models.json');
  const models = JSON.parse(fs.readFileSync(modelsFile, 'utf8'));
  models['claude-code'].mid = { model: 'haiku' };
  models['claude-code'].high = { model: 'sonnet', effort: 'high' };
  fs.writeFileSync(modelsFile, `${JSON.stringify(models, null, 2)}\n`);
  const byPath = new Map((await buildPluginFiles(copy)).map((f) => [f.path, f.content]));
  const loop = byPath.get('plugins/orc/skills/build-loop/SKILL.md');
  const review = byPath.get('plugins/orc/skills/pre-pr-review/SKILL.md');
  const readme = byPath.get('plugins/orc/README.md');
  assert.ok(loop.includes('High is `sonnet`, Mid is `haiku` (pass `model: "haiku"`'), loop);
  assert.ok(review.includes('High is `sonnet`, Mid is `haiku`'), review);
  assert.ok(readme.includes('the High tier (`sonnet`)') && readme.includes('the Mid tier (`haiku`)'), readme);
  for (const text of [loop, review, readme]) assert.ok(!/\bopus\b/.test(text), 'no hard-coded opus');
  assert.match(byPath.get('plugins/orc/agents/review-checklist-explorer.md'), /^model: haiku$/m);
  assert.ok(review.includes('launch only selected agents, `orc:review-code-explorer` first when it is selected'), review);
});

test('plugin agents drop the board instructions, and a board line left behind fails the build', async () => {
  const files = await buildPluginFiles(REPO);
  for (const f of files) {
    if (Buffer.isBuffer(f.content)) continue;
    assert.doesNotMatch(f.content, /localhost/, `${f.path}: no localhost address ships in the plugin`);
  }
  const refuter = files.find((f) => f.path === 'plugins/orc/agents/refuter.md').content;
  assert.ok(refuter.includes('The only writes are the throwaway mutation worktree (removed before you report) and the scratch file.'), refuter);
  const builder = files.find((f) => f.path === 'plugins/orc/agents/builder.md').content;
  assert.ok(!builder.includes('loses the board tool'), builder);
  // The guard: board text the stripping does not know about stops the build.
  assert.throws(() => withoutBoard('Rules:\n- Post progress to http://localhost:8377.\n', 'x'), /agent x still holds board instructions/);
  assert.strictEqual(withoutBoard('a\n\nBoard progress (when):\n- one\n- two\n\nOutput:\nBOARD: n lines\nend\n', 'y'), 'a\n\nOutput:\nend\n');
});

test('the plugin version comes from package.json; a missing or malformed one fails check and golden', async () => {
  const copy = copyBaseRepo('plugin-version');
  fs.writeFileSync(path.join(copy, 'package.json'), JSON.stringify({ name: 'x', version: '2.3.4' }));
  const byPath = new Map((await buildPluginFiles(copy)).map((f) => [f.path, f.content]));
  assert.strictEqual(JSON.parse(byPath.get('plugins/orc/.claude-plugin/plugin.json')).version, '2.3.4');
  fs.writeFileSync(path.join(copy, 'package.json'), JSON.stringify({ name: 'x', version: 'next' }));
  await assert.rejects(() => buildPluginFiles(copy), /package.json needs a version in X.Y.Z form/);
  fs.rmSync(path.join(copy, 'package.json'));
  const chk = await run(['check', '--repo', copy]);
  assert.strictEqual(chk.code, 1);
  assert.match(chk.err, /package.json could not be read for the plugin version/);
});
