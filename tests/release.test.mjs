import { test } from 'node:test';
import { isolateHome } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../tools/orc.mjs';
import {
  parseVersion,
  compareVersions,
  bumpVersion,
  isValidDate,
  parseChangelog,
  releaseProblems,
  baseChangelogProblems,
  releaseNotes,
  cutRelease,
} from '../tools/lib/release.mjs';

// No test in this file can reach the real home folder.
isolateHome();

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = (name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `orc-rel-${name}-`));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
process.env.ORC_DATA_DIR = tempDir('data');

async function run(argv, extra = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => '', ...extra });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const BASE_PKG = `{
  "name": "orc-istration",
  "version": "0.1.0",
  "private": true,
  "engines": { "node": ">=22" }
}
`;

const BASE_CHANGELOG = `# Changelog

Intro line.

## [Unreleased]

### Added
- New thing.

## [0.1.0] - 2026-11-30

### Added
- First release.

[Unreleased]: https://github.com/Co0pDawg/Orc-istration/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Co0pDawg/Orc-istration/releases/tag/v0.1.0
`;

// ---------- version and date primitives ----------

test('parseVersion, compareVersions, bumpVersion, isValidDate', () => {
  assert.deepStrictEqual(parseVersion('0.0.0'), { major: 0, minor: 0, patch: 0 });
  assert.deepStrictEqual(parseVersion('0.1.0'), { major: 0, minor: 1, patch: 0 });
  assert.deepStrictEqual(parseVersion('12.34.56'), { major: 12, minor: 34, patch: 56 });
  for (const bad of ['', '01.0.0', '1.00.0', '1.0.00', '1.0', '1.0.0.0', 'v1.0.0', '1.0.0-alpha.1', '1.0.0+build', '-1.0.0', ' 1.0.0', '1.0.0 ', null, undefined, 123]) {
    assert.strictEqual(parseVersion(bad), null, `rejects ${JSON.stringify(bad)}`);
  }

  assert.strictEqual(compareVersions('0.1.0', '0.1.0'), 0);
  assert.strictEqual(compareVersions('0.2.0', '0.10.0'), -1);
  assert.strictEqual(compareVersions('0.10.0', '0.2.0'), 1);
  assert.strictEqual(compareVersions('1.0.0', '0.99.99'), 1);
  assert.strictEqual(compareVersions('0.1.2', '0.1.10'), -1);
  assert.throws(() => compareVersions('bad', '0.1.0'), /invalid version/);

  assert.strictEqual(bumpVersion('0.1.0', 'patch'), '0.1.1');
  assert.strictEqual(bumpVersion('0.1.9', 'minor'), '0.2.0');
  assert.strictEqual(bumpVersion('0.9.9', 'major'), '1.0.0');
  assert.throws(() => bumpVersion('0.1.0', 'pre'), /invalid bump/);
  assert.throws(() => bumpVersion('bad', 'patch'), /invalid version/);

  assert.strictEqual(isValidDate('2026-11-30'), true);
  assert.strictEqual(isValidDate('2024-02-29'), true);
  assert.strictEqual(isValidDate('2026-02-29'), false);
  assert.strictEqual(isValidDate('2026-04-31'), false);
  assert.strictEqual(isValidDate('2026-13-01'), false);
  assert.strictEqual(isValidDate('2026-00-10'), false);
  assert.strictEqual(isValidDate('2026-1-1'), false);
  assert.strictEqual(isValidDate('not-a-date'), false);
});

// ---------- parseChangelog & releaseNotes ----------

test('parseChangelog stops before link references, detects empty sections, ignores fenced headings', () => {
  const md = `# Changelog

## [Unreleased]

### Added

### Fixed

## [0.2.0] - 2026-12-01

### Added
- Example:
\`\`\`md
## [9.9.9] - 2099-01-01
\`\`\`

## [0.1.0] - 2026-11-30

- First.

[Unreleased]: https://example.com/compare/v0.2.0...HEAD
[0.2.0]: https://example.com/compare/v0.1.0...v0.2.0
[0.1.0]: https://example.com/releases/tag/v0.1.0
`;
  const sections = parseChangelog(md);
  assert.strictEqual(sections.length, 3);
  assert.strictEqual(sections[0].kind, 'unreleased');
  assert.strictEqual(sections[0].empty, true);
  assert.strictEqual(sections[1].kind, 'release');
  assert.strictEqual(sections[1].version, '0.2.0');
  assert.strictEqual(sections[1].date, '2026-12-01');
  assert.strictEqual(sections[1].empty, false);
  assert.strictEqual(sections[2].version, '0.1.0');
  assert.strictEqual(sections[2].empty, false);
  assert.strictEqual(releaseNotes(md, '0.1.0'), '- First.');
  assert.doesNotMatch(releaseNotes(md, '0.1.0'), /\[Unreleased\]:/);
  assert.strictEqual(releaseNotes(md, '9.9.9'), null);
});

// ---------- releaseProblems: one failing fixture per rule ----------

test('releaseProblems catches every rule individually and accepts a clean fixture', () => {
  assert.deepStrictEqual(releaseProblems({ pkgText: BASE_PKG, changelogText: BASE_CHANGELOG }), []);

  // 1a. package.json missing
  assert.match(releaseProblems({ pkgText: null, changelogText: BASE_CHANGELOG }).join('\n'), /package\.json is missing/);

  // 1b. package.json invalid JSON
  assert.match(releaseProblems({ pkgText: '{bad', changelogText: BASE_CHANGELOG }).join('\n'), /package\.json is not valid JSON/);

  // 1c. package.json has no version
  assert.match(releaseProblems({ pkgText: '{"name":"x"}\n', changelogText: BASE_CHANGELOG }).join('\n'), /package\.json has no version/);

  // 1d. package.json version not strict X.Y.Z
  for (const bad of ['"01.0.0"', '"0.1.0-beta.1"', '"0.1.0+meta"', '"v0.1.0"', '123']) {
    const p = releaseProblems({ pkgText: `{"name":"x","version":${bad}}\n`, changelogText: BASE_CHANGELOG });
    assert.match(p.join('\n'), /not strict X\.Y\.Z/, bad);
  }

  // 2. CHANGELOG.md missing (null)
  assert.match(releaseProblems({ pkgText: BASE_PKG, changelogText: null }).join('\n'), /CHANGELOG\.md is missing/);

  // 3a. CHANGELOG.md has no ## heading
  assert.match(releaseProblems({ pkgText: BASE_PKG, changelogText: '# Changelog\n\nNothing yet.\n' }).join('\n'), /no ## \[Unreleased\] heading/);

  // 3b. First ## heading is not ## [Unreleased]
  const noUnreleased = '# Changelog\n\n## [0.1.0] - 2026-11-30\n\n- Init.\n';
  assert.match(releaseProblems({ pkgText: BASE_PKG, changelogText: noUnreleased }).join('\n'), /first ## heading must be "## \[Unreleased\]"/);

  // 4a. Non-standard ## heading after Unreleased
  const badHeading = '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-11-30\n\n- Init.\n\n## Notes\n\n- Extra.\n';
  assert.match(releaseProblems({ pkgText: BASE_PKG, changelogText: badHeading }).join('\n'), /heading "## Notes" must be "## \[X\.Y\.Z\] - YYYY-MM-DD"/);

  // 4b. Heading with impossible calendar date (2026-02-29)
  const badDate = '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-02-29\n\n- Init.\n';
  assert.match(releaseProblems({ pkgText: BASE_PKG, changelogText: badDate }).join('\n'), /real calendar date/);

  // 4c. Second ## [Unreleased] heading
  const twoUnreleased = '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-11-30\n\n- Init.\n\n## [Unreleased]\n\n- Oops.\n';
  assert.match(releaseProblems({ pkgText: BASE_PKG, changelogText: twoUnreleased }).join('\n'), /heading "## \[Unreleased\]" must be "## \[X\.Y\.Z\] - YYYY-MM-DD"/);

  // 5. Version listed twice
  const dup = '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-11-30\n\n- A.\n\n## [0.1.0] - 2026-11-29\n\n- B.\n';
  assert.match(releaseProblems({ pkgText: BASE_PKG, changelogText: dup }).join('\n'), /lists version 0\.1\.0 more than once/);

  // 6. Release versions not strictly descending
  const outOfOrder = '# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-01\n\n- B.\n\n## [0.1.0] - 2026-11-30\n\n- A.\n\n## [0.1.5] - 2026-11-29\n\n- C.\n';
  const pkg020 = BASE_PKG.replace('0.1.0', '0.2.0');
  assert.match(releaseProblems({ pkgText: pkg020, changelogText: outOfOrder }).join('\n'), /not strictly descending/);

  // 7. No section for package.json version
  const pkg090 = BASE_PKG.replace('0.1.0', '0.9.0');
  assert.match(releaseProblems({ pkgText: pkg090, changelogText: BASE_CHANGELOG }).join('\n'), /no section for package\.json version 0\.9\.0/);

  // 8. Package.json version section is not the newest release
  const newerAbove = '# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-01\n\n- Newer.\n\n## [0.1.0] - 2026-11-30\n\n- Older.\n';
  assert.match(releaseProblems({ pkgText: BASE_PKG, changelogText: newerAbove }).join('\n'), /0\.1\.0 is not the newest release/);

  // 9. Package.json version section is empty (only blank lines and ### headings)
  const emptySection = '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-11-30\n\n### Added\n\n### Fixed\n';
  assert.match(releaseProblems({ pkgText: BASE_PKG, changelogText: emptySection }).join('\n'), /section for 0\.1\.0 is empty/);

  // 10. F5: HTML comments (single-line and multi-line) do not count as content
  const commentOnlySection =
    '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-11-30\n\n### Added\n<!-- placeholder -->\n<!--\n- Draft bullet\n-->\n';
  assert.match(releaseProblems({ pkgText: BASE_PKG, changelogText: commentOnlySection }).join('\n'), /section for 0\.1\.0 is empty/);

  const commentWithContent =
    '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-11-30\n\n<!-- note -->\n- Real item.\n';
  assert.deepStrictEqual(releaseProblems({ pkgText: BASE_PKG, changelogText: commentWithContent }), []);

  // 11. F6: unclosed code fence reports the line where it opened (backtick and tilde)
  const openBacktick = '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-11-30\n\n- Example:\n```md\nnot closed\n';
  assert.match(releaseProblems({ pkgText: BASE_PKG, changelogText: openBacktick }).join('\n'), /line 8:.*unclosed code fence/);

  const openTilde = '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-11-30\n\n~~~\nstill open\n';
  assert.match(releaseProblems({ pkgText: BASE_PKG, changelogText: openTilde }).join('\n'), /line 7:.*unclosed code fence/);

  // Inline triple-backtick code span is not an open fence.
  const inlineTriple = '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-11-30\n\n```code``` inline.\n';
  assert.deepStrictEqual(releaseProblems({ pkgText: BASE_PKG, changelogText: inlineTriple }), []);
});

// ---------- F8: releaseNotes link-reference definitions ----------

test('F8: releaseNotes appends used trailing link definitions in block order and skips unused/inline/code', () => {
  const md = `# Changelog

## [Unreleased]

## [0.2.0] - 2026-12-01

### Added
- Full ref [see guide][Guide], collapsed [RFC][], shortcut [0.1.0].
- Inline link [InlineOnly](https://other.example) must not pull its ref.
- Full ref whose text matches a def [UnusedText][Docs] pulls only Docs.
- Code span \`[InCode]\` and fenced block must not pull refs:
\`\`\`md
[InFence]
\`\`\`

## [0.1.0] - 2026-11-30

### Added
- Plain bullet with no links.

[Unreleased]: https://example.com/compare/v0.2.0...HEAD
[0.2.0]: https://example.com/compare/v0.1.0...v0.2.0
[docs]: https://example.com/docs
[InlineOnly]: https://example.com/inline-def
[UnusedText]: https://example.com/unused-text
[InCode]: https://example.com/in-code
[InFence]: https://example.com/in-fence
[guide]: https://example.com/guide
[rfc]: https://example.com/rfc
[0.1.0]: https://example.com/releases/tag/v0.1.0
`;

  // 0.2.0 gets only docs, guide, rfc, 0.1.0 in the trailing block's order.
  const notes020 = releaseNotes(md, '0.2.0');
  const expectedDefs = [
    '[docs]: https://example.com/docs',
    '[guide]: https://example.com/guide',
    '[rfc]: https://example.com/rfc',
    '[0.1.0]: https://example.com/releases/tag/v0.1.0',
  ].join('\n');
  assert.ok(notes020.endsWith(`\n\n${expectedDefs}`), `got:\n${notes020}`);
  for (const excluded of ['[Unreleased]:', '[0.2.0]:', '[InlineOnly]:', '[UnusedText]:', '[InCode]:', '[InFence]:']) {
    assert.strictEqual(notes020.includes(excluded), false, `should not include ${excluded}`);
  }

  // 0.1.0 uses no link references -> nothing appended.
  assert.strictEqual(releaseNotes(md, '0.1.0'), '### Added\n- Plain bullet with no links.');
});

// ---------- F11: baseChangelogProblems ----------

test('F11: baseChangelogProblems checks released sections with normalised EOLs and trailing blank lines ignored', () => {
  const base = `# Changelog

## [Unreleased]

## [0.2.0] - 2026-12-01

### Added
- Feature B.

## [0.1.0] - 2026-11-30

### Added
- Feature A.

[Unreleased]: https://example.com/compare/v0.2.0...HEAD
[0.2.0]: https://example.com/compare/v0.1.0...v0.2.0
[0.1.0]: https://example.com/releases/tag/v0.1.0
`;

  // Identical, different line endings (CRLF), extra trailing blank lines, and new Unreleased items -> clean.
  const withUnreleasedAndCrlf = base
    .replace('## [Unreleased]\n', '## [Unreleased]\n\n### Added\n- Next item.\n')
    .replace('- Feature B.\n', '- Feature B.\n\n\n')
    .replaceAll('\n', '\r\n');
  assert.deepStrictEqual(baseChangelogProblems(withUnreleasedAndCrlf, base), []);

  // Release PR adding 0.3.0 above unchanged 0.2.0 and 0.1.0 -> clean.
  const withNewRelease = base.replace(
    '## [0.2.0] - 2026-12-01',
    '## [0.3.0] - 2026-12-05\n\n### Added\n- Feature C.\n\n## [0.2.0] - 2026-12-01',
  );
  assert.deepStrictEqual(baseChangelogProblems(withNewRelease, base), []);

  // Body edited in a released section (e.g. merge hazard) -> problem with exact text.
  const editedBody = base.replace('- Feature B.', '- Feature B.\n- Landed in wrong section.');
  assert.deepStrictEqual(baseChangelogProblems(editedBody, base), [
    'CHANGELOG.md section 0.2.0 differs from the base branch: released notes do not change; put new lines under ## [Unreleased]',
  ]);

  // Heading/date edited in a released section -> problem.
  const editedHeading = base.replace('## [0.1.0] - 2026-11-30', '## [0.1.0] - 2026-11-29');
  assert.deepStrictEqual(baseChangelogProblems(editedHeading, base), [
    'CHANGELOG.md section 0.1.0 differs from the base branch: released notes do not change; put new lines under ## [Unreleased]',
  ]);

  // Released section removed from current -> problem.
  const removedSection = `# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-01\n\n### Added\n- Feature B.\n`;
  assert.deepStrictEqual(baseChangelogProblems(removedSection, base), [
    'CHANGELOG.md section 0.1.0 differs from the base branch: released notes do not change; put new lines under ## [Unreleased]',
  ]);
});

// ---------- cutRelease ----------

test('cutRelease handles patch, minor, major and explicit versions and rewrites links', () => {
  const cases = [
    ['patch', '0.1.1'],
    ['minor', '0.2.0'],
    ['major', '1.0.0'],
    ['0.5.0', '0.5.0'],
  ];
  for (const [bump, expected] of cases) {
    const r = cutRelease({ pkgText: BASE_PKG, changelogText: BASE_CHANGELOG, bump, date: '2026-12-02' });
    assert.strictEqual(r.error, undefined, bump);
    assert.strictEqual(r.previous, '0.1.0');
    assert.strictEqual(r.version, expected);
    assert.deepStrictEqual(releaseProblems({ pkgText: r.pkgText, changelogText: r.changelogText }), []);
    assert.strictEqual(releaseNotes(r.changelogText, expected), '### Added\n- New thing.');
    assert.strictEqual(releaseNotes(r.changelogText, '0.1.0'), '### Added\n- First release.');
    assert.match(r.changelogText, new RegExp(`^## \\[Unreleased\\]\\n\\n## \\[${expected.replaceAll('.', '\\.')}\\] - 2026-12-02\\n`, 'm'));
    assert.match(r.changelogText, new RegExp(`^\\[Unreleased\\]: https://github\\.com/Co0pDawg/Orc-istration/compare/v${expected.replaceAll('.', '\\.')}\\.\\.\\.HEAD$`, 'm'));
    assert.match(r.changelogText, new RegExp(`^\\[${expected.replaceAll('.', '\\.')}\\]: https://github\\.com/Co0pDawg/Orc-istration/compare/v0\\.1\\.0\\.\\.\\.v${expected.replaceAll('.', '\\.')}$`, 'm'));
    assert.match(r.changelogText, /^\[0\.1\.0\]: https:\/\/github\.com\/Co0pDawg\/Orc-istration\/releases\/tag\/v0\.1\.0$/m);
  }
});

test('cutRelease preserves package.json layout byte-for-byte, nested version keys, older sections, no-links and CRLF', () => {
  // Nested object with "version" before top-level "version", plus single-line engines object.
  const nestedPkg = '{\n  "name": "orc-istration",\n  "meta": { "version": "9.9.9" },\n  "version": "0.1.0",\n  "engines": { "node": ">=22" }\n}\n';
  const r1 = cutRelease({ pkgText: nestedPkg, changelogText: BASE_CHANGELOG, bump: 'patch', date: '2026-12-02' });
  assert.strictEqual(r1.error, undefined);
  assert.strictEqual(r1.pkgText, nestedPkg.replace('"version": "0.1.0"', '"version": "0.1.1"'));
  assert.ok(r1.pkgText.includes('"meta": { "version": "9.9.9" }'), 'nested version untouched');
  assert.ok(r1.pkgText.includes('"engines": { "node": ">=22" }'), 'single-line engines layout kept');

  // File without link references: no link line added; older section kept byte-for-byte (including odd spacing).
  const olderBody = '## [0.1.0] - 2026-11-30\n\n\n### Added\n- Weird   spacing.\n   kept.\n';
  const noLinks = `# Changelog\n\n## [Unreleased]\n\n- Next.\n\n${olderBody}`;
  const r2 = cutRelease({ pkgText: BASE_PKG, changelogText: noLinks, bump: 'patch', date: '2026-12-02' });
  assert.strictEqual(r2.error, undefined);
  assert.ok(r2.changelogText.endsWith(olderBody), 'older section byte-for-byte unchanged');
  assert.doesNotMatch(r2.changelogText, /^\[Unreleased\]:/m);
  assert.doesNotMatch(r2.changelogText, /^\[0\.1\.1\]:/m);

  // CRLF preserved in both files (zero lone LF).
  const crlfPkg = BASE_PKG.replaceAll('\n', '\r\n');
  const crlfChangelog = BASE_CHANGELOG.replaceAll('\n', '\r\n');
  const r3 = cutRelease({ pkgText: crlfPkg, changelogText: crlfChangelog, bump: 'minor', date: '2026-12-02' });
  assert.strictEqual(r3.error, undefined);
  assert.strictEqual(r3.pkgText.replaceAll('\r\n', '').includes('\n'), false, 'pkgText stays CRLF');
  assert.strictEqual(r3.changelogText.replaceAll('\r\n', '').includes('\n'), false, 'changelogText stays CRLF');
  assert.ok(r3.pkgText.includes('\r\n'));
  assert.ok(r3.changelogText.includes('\r\n'));
  assert.ok(r3.changelogText.includes('[0.2.0]: https://github.com/Co0pDawg/Orc-istration/compare/v0.1.0...v0.2.0\r\n'));
});

test('cutRelease refusals: existing problems, bad bump, non-increasing explicit version, empty Unreleased, bad date', () => {
  // Existing releaseProblems
  const badPre = cutRelease({ pkgText: '{"name":"x"}\n', changelogText: BASE_CHANGELOG, bump: 'patch', date: '2026-12-02' });
  assert.match(badPre.error, /package\.json has no version/);

  // Bad bump
  const badBump = cutRelease({ pkgText: BASE_PKG, changelogText: BASE_CHANGELOG, bump: 'bogus', date: '2026-12-02' });
  assert.match(badBump.error, /invalid bump/);

  // Explicit version not greater than current
  for (const v of ['0.1.0', '0.0.9']) {
    const low = cutRelease({ pkgText: BASE_PKG, changelogText: BASE_CHANGELOG, bump: v, date: '2026-12-02' });
    assert.match(low.error, /must be greater than current version 0\.1\.0/, v);
  }

  // Empty Unreleased (blank, ### headings, or HTML comments only)
  const emptyUnreleased = '# Changelog\n\n## [Unreleased]\n\n### Added\n\n## [0.1.0] - 2026-11-30\n\n- Init.\n';
  const empty = cutRelease({ pkgText: BASE_PKG, changelogText: emptyUnreleased, bump: 'patch', date: '2026-12-02' });
  assert.match(empty.error, /nothing under Unreleased to release/);

  const commentUnreleased =
    '# Changelog\n\n## [Unreleased]\n\n### Added\n<!-- todo -->\n<!--\n- Draft\n-->\n\n## [0.1.0] - 2026-11-30\n\n- Init.\n';
  const emptyComment = cutRelease({ pkgText: BASE_PKG, changelogText: commentUnreleased, bump: 'patch', date: '2026-12-02' });
  assert.match(emptyComment.error, /nothing under Unreleased to release/);

  // Bad date
  const badDate = cutRelease({ pkgText: BASE_PKG, changelogText: BASE_CHANGELOG, bump: 'patch', date: '2026-02-29' });
  assert.match(badDate.error, /invalid date/);

  // F13: malformed/stale [Unreleased]: link refused quoting the line and expected form
  const staleLink = BASE_CHANGELOG.replace(
    '[Unreleased]: https://github.com/Co0pDawg/Orc-istration/compare/v0.1.0...HEAD',
    '[Unreleased]: https://github.com/Co0pDawg/Orc-istration/compare/v0.0.9...HEAD',
  );
  const badLinkCut = cutRelease({ pkgText: BASE_PKG, changelogText: staleLink, bump: 'patch', date: '2026-12-02' });
  assert.ok(badLinkCut.error, 'refuses stale [Unreleased] link');
  assert.ok(badLinkCut.error.includes('[Unreleased]: https://github.com/Co0pDawg/Orc-istration/compare/v0.0.9...HEAD'), badLinkCut.error);
  assert.ok(badLinkCut.error.includes('[Unreleased]: <base>/compare/v0.1.0...HEAD'), badLinkCut.error);

  // F13: link block with no [Unreleased]: line still cuts without adding links
  const linkBlockNoUnreleased = `# Changelog\n\n## [Unreleased]\n\n- Next.\n\n## [0.1.0] - 2026-11-30\n\n- First.\n\n[0.1.0]: https://example.com/releases/tag/v0.1.0\n`;
  const noUnreleasedLinkCut = cutRelease({ pkgText: BASE_PKG, changelogText: linkBlockNoUnreleased, bump: 'patch', date: '2026-12-02' });
  assert.strictEqual(noUnreleasedLinkCut.error, undefined);
  assert.doesNotMatch(noUnreleasedLinkCut.changelogText, /^\[Unreleased\]:/m);
  assert.doesNotMatch(noUnreleasedLinkCut.changelogText, /^\[0\.1\.1\]:/m);
  assert.match(noUnreleasedLinkCut.changelogText, /^\[0\.1\.0\]: https:\/\/example\.com\/releases\/tag\/v0\.1\.0$/m);
});

// ---------- CLI via main(argv, io) ----------

test('CLI: version and --version (first argument only; metrics --version preserved)', async () => {
  const dir = tempDir('ver');
  fs.writeFileSync(path.join(dir, 'package.json'), BASE_PKG);

  const v1 = await run(['version', '--repo', dir]);
  assert.strictEqual(v1.code, 0, v1.err);
  assert.strictEqual(v1.out, '0.1.0');

  const v2 = await run(['--version', '--repo', dir]);
  assert.strictEqual(v2.code, 0, v2.err);
  assert.strictEqual(v2.out, '0.1.0');

  // Missing or invalid version exits 1.
  const emptyDir = tempDir('nover');
  const miss = await run(['version', '--repo', emptyDir]);
  assert.strictEqual(miss.code, 1);
  assert.match(miss.err, /does not exist/);

  fs.writeFileSync(path.join(emptyDir, 'package.json'), '{"name":"x","version":"01.0.0"}\n');
  const invalid = await run(['version', '--repo', emptyDir]);
  assert.strictEqual(invalid.code, 1);
  assert.match(invalid.err, /missing or invalid version/);

  // F12: version with invalid JSON and with an extra argument
  fs.writeFileSync(path.join(emptyDir, 'package.json'), '{bad json');
  const badJson = await run(['version', '--repo', emptyDir]);
  assert.strictEqual(badJson.code, 1);
  assert.match(badJson.err, /is not valid JSON/);

  const extraArg = await run(['version', 'extra', '--repo', dir]);
  assert.strictEqual(extraArg.code, 1);
  assert.strictEqual(extraArg.err, 'usage: version');

  // `--version` keeps its option meaning for `metrics capture`.
  const prevClaude = process.env.CLAUDECODE;
  const prevSession = process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.CLAUDECODE;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  try {
    const m = await run(['metrics', 'capture', '--workflow', 'pre-pr-review', '--version', '2']);
    assert.strictEqual(m.code, 0, m.err);
    assert.match(m.out, /metrics: skipped/);
    assert.notStrictEqual(m.out.trim(), '0.1.0');
  } finally {
    if (prevClaude !== undefined) process.env.CLAUDECODE = prevClaude;
    if (prevSession !== undefined) process.env.CLAUDE_CODE_SESSION_ID = prevSession;
  }
});

test('CLI: release check, notes, dry-run, --apply, io.now default date, refusals and usage', async () => {
  const dir = tempDir('cli');
  const pkgPath = path.join(dir, 'package.json');
  const chPath = path.join(dir, 'CHANGELOG.md');
  fs.writeFileSync(pkgPath, BASE_PKG);
  fs.writeFileSync(chPath, BASE_CHANGELOG);

  // release check ok
  const chk = await run(['release', 'check', '--repo', dir]);
  assert.strictEqual(chk.code, 0, chk.err);
  assert.strictEqual(chk.out, 'release ok: 0.1.0');

  // release notes default and explicit
  const n1 = await run(['release', 'notes', '--repo', dir]);
  assert.strictEqual(n1.code, 0, n1.err);
  assert.strictEqual(n1.out, '### Added\n- First release.');

  const n2 = await run(['release', 'notes', '0.1.0', '--repo', dir]);
  assert.strictEqual(n2.code, 0, n2.err);
  assert.strictEqual(n2.out, '### Added\n- First release.');

  const nMiss = await run(['release', 'notes', '9.9.9', '--repo', dir]);
  assert.strictEqual(nMiss.code, 1);
  assert.match(nMiss.err, /no section for 9\.9\.9/);

  // dry run prints preview and writes nothing
  const dry = await run(['release', 'patch', '--repo', dir], { now: () => new Date(2026, 11, 5, 10, 0, 0) });
  assert.strictEqual(dry.code, 0, dry.err);
  assert.match(dry.out, /would release 0\.1\.1 \(was 0\.1\.0\)/);
  assert.match(dry.out, /- New thing\./);
  assert.match(dry.out, /dry run; add --apply to write package\.json and CHANGELOG\.md/);
  assert.strictEqual(dry.err, '');
  assert.strictEqual(fs.readFileSync(pkgPath, 'utf8'), BASE_PKG, 'dry run does not modify package.json');
  assert.strictEqual(fs.readFileSync(chPath, 'utf8'), BASE_CHANGELOG, 'dry run does not modify CHANGELOG.md');

  // --apply writes both files using io.now local date and prints next: on stderr
  const applied = await run(['release', 'patch', '--apply', '--repo', dir], { now: () => new Date(2026, 11, 5, 10, 0, 0) });
  assert.strictEqual(applied.code, 0, applied.err);
  assert.strictEqual(applied.out, 'released 0.1.1 in package.json and CHANGELOG.md');
  assert.match(applied.err, /^next: .*Release v0\.1\.1/m);
  assert.strictEqual(fs.readFileSync(pkgPath, 'utf8'), BASE_PKG.replace('0.1.0', '0.1.1'));
  assert.match(fs.readFileSync(chPath, 'utf8'), /^## \[0\.1\.1\] - 2026-12-05$/m);

  // release check still passes after cut
  const chkAfter = await run(['release', 'check', '--repo', dir]);
  assert.strictEqual(chkAfter.code, 0, chkAfter.err);
  assert.strictEqual(chkAfter.out, 'release ok: 0.1.1');

  // Cutting again with empty Unreleased fails and writes nothing
  const beforePkg = fs.readFileSync(pkgPath, 'utf8');
  const beforeCh = fs.readFileSync(chPath, 'utf8');
  const emptyCut = await run(['release', 'patch', '--apply', '--repo', dir]);
  assert.strictEqual(emptyCut.code, 1);
  assert.match(emptyCut.err, /nothing under Unreleased to release/);
  assert.strictEqual(fs.readFileSync(pkgPath, 'utf8'), beforePkg);
  assert.strictEqual(fs.readFileSync(chPath, 'utf8'), beforeCh);

  // Bad --date refused, --date on non-release refused, unknown subcommand prints usage
  const badDate = await run(['release', 'patch', '--date', '2026-02-29', '--repo', dir]);
  assert.strictEqual(badDate.code, 1);
  assert.match(badDate.err, /invalid --date/);

  const wrongCmd = await run(['version', '--date', '2026-12-01']);
  assert.strictEqual(wrongCmd.code, 1);
  assert.match(wrongCmd.err, /--date applies to release only/);

  const badSub = await run(['release', 'unknown', '--repo', dir]);
  assert.strictEqual(badSub.code, 1);
  assert.match(badSub.err, /^usage: release check \[--base-changelog <file>\] \| release notes/);

  // release check prints FAIL lines when broken
  fs.rmSync(chPath);
  const broken = await run(['release', 'check', '--repo', dir]);
  assert.strictEqual(broken.code, 1);
  assert.match(broken.err, /^FAIL CHANGELOG\.md is missing$/m);
});

test('F12 & F11: CLI untested release branches and --base-changelog', async () => {
  const dir = tempDir('branches');
  const pkgPath = path.join(dir, 'package.json');
  const chPath = path.join(dir, 'CHANGELOG.md');
  fs.writeFileSync(pkgPath, BASE_PKG);
  fs.writeFileSync(chPath, BASE_CHANGELOG);

  // Usage refusals on check and notes
  for (const argv of [
    ['release', 'check', '--apply', '--repo', dir],
    ['release', 'check', '--date', '2026-01-01', '--repo', dir],
    ['release', 'notes', '0.1.0', 'extra', '--repo', dir],
    ['release', 'notes', '--apply', '--repo', dir],
  ]) {
    const r = await run(argv);
    assert.strictEqual(r.code, 1, argv.join(' '));
    assert.match(r.err, /^usage: release check /, argv.join(' '));
  }

  // --base-changelog clean, differing, missing file, and refusals on other commands/subcommands
  const basePath = path.join(tempDir('base'), 'CHANGELOG.md');
  fs.writeFileSync(basePath, BASE_CHANGELOG);
  const okBase = await run(['release', 'check', '--base-changelog', basePath, '--repo', dir]);
  assert.strictEqual(okBase.code, 0, okBase.err);
  assert.strictEqual(okBase.out, 'release ok: 0.1.0');

  fs.writeFileSync(chPath, BASE_CHANGELOG.replace('- First release.', '- First release.\n- Edited after release.'));
  const diffBase = await run(['release', 'check', '--base-changelog', basePath, '--repo', dir]);
  assert.strictEqual(diffBase.code, 1);
  assert.match(
    diffBase.err,
    /^FAIL CHANGELOG\.md section 0\.1\.0 differs from the base branch: released notes do not change; put new lines under ## \[Unreleased\]$/m,
  );
  fs.writeFileSync(chPath, BASE_CHANGELOG);

  const missBase = await run(['release', 'check', '--base-changelog', path.join(dir, 'no-such-file.md'), '--repo', dir]);
  assert.strictEqual(missBase.code, 1);
  assert.match(missBase.err, /--base-changelog file does not exist/);
  assert.doesNotMatch(missBase.err, /^FAIL /m);

  for (const argv of [
    ['version', '--base-changelog', basePath, '--repo', dir],
    ['release', 'notes', '--base-changelog', basePath, '--repo', dir],
    ['release', 'patch', '--base-changelog', basePath, '--repo', dir],
  ]) {
    const r = await run(argv);
    assert.strictEqual(r.code, 1, argv.join(' '));
    assert.match(r.err, /--base-changelog applies to release check only/, argv.join(' '));
  }

  // release notes with missing, invalid and version-less package.json and missing CHANGELOG.md
  const emptyDir = tempDir('notes-err');
  const nNoPkg = await run(['release', 'notes', '--repo', emptyDir]);
  assert.strictEqual(nNoPkg.code, 1);
  assert.match(nNoPkg.err, /package\.json does not exist/);

  fs.writeFileSync(path.join(emptyDir, 'package.json'), '{not-json');
  const nBadPkg = await run(['release', 'notes', '--repo', emptyDir]);
  assert.strictEqual(nBadPkg.code, 1);
  assert.match(nBadPkg.err, /is not valid JSON/);

  fs.writeFileSync(path.join(emptyDir, 'package.json'), '{"name":"x"}\n');
  const nNoVer = await run(['release', 'notes', '--repo', emptyDir]);
  assert.strictEqual(nNoVer.code, 1);
  assert.match(nNoVer.err, /missing or invalid version/);

  fs.writeFileSync(path.join(emptyDir, 'package.json'), BASE_PKG);
  const nNoCh = await run(['release', 'notes', '--repo', emptyDir]);
  assert.strictEqual(nNoCh.code, 1);
  assert.match(nNoCh.err, /CHANGELOG\.md does not exist/);
});

test('F1: release --apply writes CHANGELOG.md first, then package.json, and restores on failure', async () => {
  const dir = tempDir('f1');
  const pkgPath = path.join(dir, 'package.json');
  const chPath = path.join(dir, 'CHANGELOG.md');
  fs.writeFileSync(pkgPath, BASE_PKG);
  fs.writeFileSync(chPath, BASE_CHANGELOG);

  const now = () => new Date(2026, 11, 5, 10, 0, 0);
  const leftovers = () => fs.readdirSync(dir).filter((n) => n.endsWith('.orc-tmp'));
  const asStarted = () => {
    assert.strictEqual(fs.readFileSync(pkgPath, 'utf8'), BASE_PKG);
    assert.strictEqual(fs.readFileSync(chPath, 'utf8'), BASE_CHANGELOG);
    assert.deepStrictEqual(leftovers(), []);
  };

  // 1. The second swap (package.json) throws; the restore succeeds -> both files end as they started.
  const order = [];
  const failPkg = await run(['release', 'patch', '--apply', '--repo', dir], {
    now,
    rename: (from, to) => {
      order.push(path.basename(to));
      if (path.basename(to) === 'package.json') throw new Error('simulated EACCES');
      fs.renameSync(from, to);
    },
  });
  assert.strictEqual(failPkg.code, 1);
  assert.deepStrictEqual(order, ['CHANGELOG.md', 'package.json']);
  assert.match(failPkg.err, /simulated EACCES/);
  assert.match(failPkg.err, /release was not applied/);
  assert.match(failPkg.err, /as before/);
  asStarted();

  // 2. The second swap throws and the restore also throws -> names CHANGELOG.md and the git checkout recovery.
  const failRestore = await run(['release', 'patch', '--apply', '--repo', dir], {
    now,
    rename: (from, to) => {
      if (path.basename(to) === 'package.json') throw new Error('disk full');
      fs.renameSync(from, to);
    },
    writeFile: (file, data, enc) => {
      if (path.basename(file) === 'CHANGELOG.md') throw new Error('restore EIO');
      fs.writeFileSync(file, data, enc);
    },
  });
  assert.strictEqual(failRestore.code, 1);
  assert.match(failRestore.err, /disk full/);
  assert.match(failRestore.err, /restore EIO/);
  assert.match(failRestore.err, /git checkout -- CHANGELOG\.md/);
  assert.strictEqual(fs.readFileSync(pkgPath, 'utf8'), BASE_PKG);
  assert.deepStrictEqual(leftovers(), []);
  fs.writeFileSync(chPath, BASE_CHANGELOG);

  // 3. A staged write fails part-way, after bytes reached the disk -> neither original is truncated or changed.
  const failStage = await run(['release', 'patch', '--apply', '--repo', dir], {
    now,
    writeFile: (file, data, enc) => {
      if (path.basename(file).startsWith('package.json')) {
        fs.writeFileSync(file, String(data).slice(0, 8), enc);
        throw new Error('ENOSPC after 8 bytes');
      }
      fs.writeFileSync(file, data, enc);
    },
  });
  assert.strictEqual(failStage.code, 1);
  assert.match(failStage.err, /ENOSPC after 8 bytes/);
  assert.match(failStage.err, /as before/);
  asStarted();

  // 4. The first swap (CHANGELOG.md) throws -> nothing changed.
  const failFirst = await run(['release', 'patch', '--apply', '--repo', dir], {
    now,
    rename: () => {
      throw new Error('EBUSY');
    },
  });
  assert.strictEqual(failFirst.code, 1);
  assert.match(failFirst.err, /EBUSY/);
  asStarted();

  // 4b. The second swap throws and the staged files cannot be removed either (a lock): the changelog is still
  // restored, the real error is reported, and each stuck file gets a WARN line.
  const failRemove = await run(['release', 'patch', '--apply', '--repo', dir], {
    now,
    rename: (from, to) => {
      if (path.basename(to) === 'package.json') throw new Error('EPERM rename');
      fs.renameSync(from, to);
    },
    remove: () => {
      throw new Error('EPERM unlink');
    },
  });
  assert.strictEqual(failRemove.code, 1);
  assert.match(failRemove.err, /EPERM rename/);
  assert.match(failRemove.err, /as before/);
  assert.match(failRemove.err, /WARN could not remove .*package\.json\.orc-tmp; delete it by hand/);
  assert.strictEqual(fs.readFileSync(pkgPath, 'utf8'), BASE_PKG);
  assert.strictEqual(fs.readFileSync(chPath, 'utf8'), BASE_CHANGELOG);
  for (const name of leftovers()) fs.rmSync(path.join(dir, name));

  // 4c. The same on a staging failure: the real error is still the one reported.
  const failStageRemove = await run(['release', 'patch', '--apply', '--repo', dir], {
    now,
    writeFile: () => {
      throw new Error('ENOSPC staging');
    },
    remove: () => {
      throw new Error('EPERM unlink');
    },
  });
  assert.strictEqual(failStageRemove.code, 1);
  assert.match(failStageRemove.err, /ENOSPC staging/);
  assert.match(failStageRemove.err, /as before/);
  asStarted();

  // 5. With nothing failing, both files are written and no staged file is left.
  const ok = await run(['release', 'patch', '--apply', '--repo', dir], { now });
  assert.strictEqual(ok.code, 0);
  assert.strictEqual(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version, '0.1.1');
  assert.match(fs.readFileSync(chPath, 'utf8'), /## \[0\.1\.1\] - 2026-12-05/);
  assert.deepStrictEqual(leftovers(), []);
});

test('a section holding only an indented or deeper category heading is empty', () => {
  const pkgText = '{\n  "name": "x",\n  "version": "0.1.0"\n}\n';
  const withBody = (body) => ['# Changelog', '', '## [Unreleased]', '', '## [0.1.0] - 2026-01-01', '', ...body, ''].join('\n');
  for (const heading of ['  ### Added', '   #### Notes', '###']) {
    assert.match(releaseProblems({ pkgText, changelogText: withBody([heading]) }).join('\n'), /section for 0\.1\.0 is empty/, heading);
  }
  // Four spaces make an indented code block, and text after the heading is content.
  assert.deepStrictEqual(releaseProblems({ pkgText, changelogText: withBody(['    ### Added']) }), []);
  assert.deepStrictEqual(releaseProblems({ pkgText, changelogText: withBody(['  ### Added', '- A line.']) }), []);
  const cut = cutRelease({
    pkgText,
    changelogText: ['# Changelog', '', '## [Unreleased]', '', '  ### Added', '', '## [0.1.0] - 2026-01-01', '', '- First.', ''].join('\n'),
    bump: 'patch',
    date: '2026-02-03',
  });
  assert.strictEqual(cut.error, 'nothing under Unreleased to release');
});

test('CLI: check includes releaseProblems only when package.json has a version key and fails on unparseable package.json', async () => {
  const copy = tempDir('check-rel');
  for (const p of ['core', 'models.json', 'adapters', 'tools/lib', 'tests/golden', 'review', 'LICENSE', '.claude-plugin', 'plugins']) {
    fs.cpSync(path.join(REPO, p), path.join(copy, p), { recursive: true });
  }
  // No package.json: no release problem, but the plugin needs its version, so check fails on that alone.
  const noPkg = await run(['check', '--repo', copy]);
  assert.strictEqual(noPkg.code, 1);
  assert.deepStrictEqual(noPkg.err.split('\n').filter(Boolean).map((l) => /package\.json could not be read for the plugin version/.test(l)), [true]);

  // Unversioned package.json: no release problem either; the plugin version is the one failure.
  fs.writeFileSync(path.join(copy, 'package.json'), '{"name":"fixture"}\n');
  const noVersion = await run(['check', '--repo', copy]);
  assert.strictEqual(noVersion.code, 1);
  assert.deepStrictEqual(noVersion.err.split('\n').filter(Boolean).map((l) => /package\.json needs a version in X\.Y\.Z form/.test(l)), [true]);

  // F2: unparseable package.json is a FAIL problem naming the file and error, not a skip.
  fs.writeFileSync(path.join(copy, 'package.json'), '{not-valid-json');
  const failBadPkg = await run(['check', '--repo', copy]);
  assert.strictEqual(failBadPkg.code, 1);
  assert.match(failBadPkg.err, /^FAIL .*package\.json.*could not be read or parsed/m);

  // Versioned package.json without CHANGELOG.md: check fails with FAIL line.
  fs.writeFileSync(path.join(copy, 'package.json'), BASE_PKG);
  const failMissing = await run(['check', '--repo', copy]);
  assert.strictEqual(failMissing.code, 1);
  assert.match(failMissing.err, /^FAIL CHANGELOG\.md is missing$/m);

  // Add valid CHANGELOG.md: check passes.
  fs.writeFileSync(path.join(copy, 'CHANGELOG.md'), BASE_CHANGELOG);
  assert.strictEqual((await run(['check', '--repo', copy])).code, 0);
});

test('real checkout: package.json and CHANGELOG.md pass releaseProblems and CLI checks', async () => {
  const pkgText = fs.readFileSync(path.join(REPO, 'package.json'), 'utf8');
  const changelogText = fs.readFileSync(path.join(REPO, 'CHANGELOG.md'), 'utf8');
  const expectedVersion = JSON.parse(pkgText.replace(/^\uFEFF/, '')).version;
  assert.ok(parseVersion(expectedVersion), 'real package.json has strict X.Y.Z version');
  assert.deepStrictEqual(releaseProblems({ pkgText, changelogText }), []);

  const ver = await run(['--version']);
  assert.strictEqual(ver.code, 0, ver.err);
  assert.strictEqual(ver.out, expectedVersion);

  const chk = await run(['release', 'check']);
  assert.strictEqual(chk.code, 0, chk.err);
  assert.strictEqual(chk.out, `release ok: ${expectedVersion}`);

  const chkBase = await run(['release', 'check', '--base-changelog', path.join(REPO, 'CHANGELOG.md')]);
  assert.strictEqual(chkBase.code, 0, chkBase.err);
  assert.strictEqual(chkBase.out, `release ok: ${expectedVersion}`);

  const notes = await run(['release', 'notes']);
  assert.strictEqual(notes.code, 0, notes.err);
  assert.strictEqual(notes.out, releaseNotes(changelogText, expectedVersion));
});

test('cutRelease writes the exact changelog layout: blank lines around the Unreleased body are not carried over', () => {
  const pkgText = '{\n  "name": "x",\n  "version": "0.1.0"\n}\n';
  const changelogText = [
    '# Changelog', '', '## [Unreleased]', '', '', '### Fixed', '', '- A fix.', '', '', '## [0.1.0] - 2026-01-01', '', '- First.', '',
    '[Unreleased]: https://example.test/r/compare/v0.1.0...HEAD', '[0.1.0]: https://example.test/r/releases/tag/v0.1.0', '',
  ].join('\n');
  const cut = cutRelease({ pkgText, changelogText, bump: 'patch', date: '2026-02-03' });
  assert.equal(cut.error, undefined);
  assert.equal(cut.changelogText, [
    '# Changelog', '', '## [Unreleased]', '', '## [0.1.1] - 2026-02-03', '', '### Fixed', '', '- A fix.', '', '## [0.1.0] - 2026-01-01', '', '- First.', '',
    '[Unreleased]: https://example.test/r/compare/v0.1.1...HEAD', '[0.1.1]: https://example.test/r/compare/v0.1.0...v0.1.1',
    '[0.1.0]: https://example.test/r/releases/tag/v0.1.0', '',
  ].join('\n'));
});
