// Pure versioning and changelog helpers for `orc version`, `orc release` and `orc check`.
// Operates on strings only: no filesystem, process, git or ~/.orc access.

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RELEASE_HEADING_RE = /^## \[([^\]]+)\] - (\d{4}-\d{2}-\d{2})$/;
const LINK_REF_RE = /^\[([^\]]+)\]:\s+\S/;

export function parseVersion(s) {
  if (typeof s !== 'string') return null;
  const m = SEMVER_RE.exec(s);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return { major, minor, patch };
}

export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa) throw new Error(`invalid version "${a}"`);
  if (!pb) throw new Error(`invalid version "${b}"`);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return 0;
}

export function bumpVersion(current, kind) {
  const v = parseVersion(current);
  if (!v) throw new Error(`invalid version "${current}"`);
  if (kind === 'patch') return `${v.major}.${v.minor}.${v.patch + 1}`;
  if (kind === 'minor') return `${v.major}.${v.minor + 1}.0`;
  if (kind === 'major') return `${v.major + 1}.0.0`;
  throw new Error(`invalid bump "${kind}"; expected patch, minor or major`);
}

export function isValidDate(s) {
  if (typeof s !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function scanLines(text) {
  const lines = [];
  const bom = text.startsWith('\uFEFF') ? 1 : 0;
  let pos = bom;
  let lineNum = 1;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl < 0 ? text.length : nl + 1;
    const hasCr = nl > pos && text[nl - 1] === '\r';
    const contentEnd = nl < 0 ? text.length : hasCr ? nl - 1 : nl;
    lines.push({ text: text.slice(pos, contentEnd), start: pos, contentEnd, end, line: lineNum });
    pos = end;
    lineNum++;
  }
  return lines;
}

function isEmptyBody(body) {
  const stripped = body.replace(/<!--[\s\S]*?-->/g, '');
  // A category heading may be indented up to three spaces and still be a heading (CommonMark).
  return stripped.split('\n').every((line) => line.trim() === '' || /^ {0,3}#{3,6}(\s|$)/.test(line));
}

function parseChangelogInternal(text) {
  const lines = scanLines(text);
  let linkBlockStart = lines.length;
  let sawLink = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].text;
    if (LINK_REF_RE.test(t)) {
      linkBlockStart = i;
      sawLink = true;
    } else if (t.trim() !== '') {
      break;
    }
  }
  const bodyLimit = sawLink ? linkBlockStart : lines.length;

  const headingIndices = [];
  let fence = null;
  for (let i = 0; i < bodyLimit; i++) {
    const t = lines[i].text;
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(t);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) fence = null;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(t);
    if (open && !(open[1][0] === '`' && t.slice(open[0].length).includes('`'))) {
      fence = { ch: open[1][0], len: open[1].length, line: lines[i].line };
      continue;
    }
    if (t.startsWith('## ')) headingIndices.push(i);
  }

  const sections = headingIndices.map((headingIndex, idx) => {
    const nextIndex = idx + 1 < headingIndices.length ? headingIndices[idx + 1] : bodyLimit;
    const heading = lines[headingIndex].text;
    const line = lines[headingIndex].line;
    const bodyLines = lines.slice(headingIndex + 1, nextIndex);
    const body = bodyLines.map((l) => l.text).join('\n');
    const empty = isEmptyBody(body);

    if (heading === '## [Unreleased]') {
      return { heading, kind: 'unreleased', version: null, date: null, body, empty, line, headingIndex, nextIndex };
    }
    const m = RELEASE_HEADING_RE.exec(heading);
    if (m && parseVersion(m[1]) && isValidDate(m[2])) {
      return { heading, kind: 'release', version: m[1], date: m[2], body, empty, line, headingIndex, nextIndex };
    }
    return { heading, kind: 'invalid', version: null, date: null, body, empty, line, headingIndex, nextIndex };
  });

  return { lines, sections, linkBlockStart: sawLink ? linkBlockStart : lines.length, openFenceLine: fence ? fence.line : null };
}

export function parseChangelog(text) {
  if (typeof text !== 'string') return [];
  return parseChangelogInternal(text).sections.map(({ heading, kind, version, date, body, empty, line }) => ({
    heading,
    kind,
    version,
    date,
    body,
    empty,
    line,
  }));
}

function parsePackageVersion(pkgText) {
  if (pkgText === null || pkgText === undefined) return { version: null, problem: 'package.json is missing' };
  if (typeof pkgText !== 'string') return { version: null, problem: 'package.json is missing' };
  let pkg;
  try {
    pkg = JSON.parse(pkgText.replace(/^\uFEFF/, ''));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { version: null, problem: `package.json is not valid JSON (${msg})` };
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    return { version: null, problem: 'package.json must be a JSON object' };
  }
  if (!Object.hasOwn(pkg, 'version') || pkg.version === undefined) {
    return { version: null, problem: 'package.json has no version' };
  }
  if (typeof pkg.version !== 'string' || !parseVersion(pkg.version)) {
    return { version: null, problem: `package.json version "${String(pkg.version)}" is not strict X.Y.Z` };
  }
  return { version: pkg.version, problem: null };
}

export function releaseProblems({ pkgText, changelogText } = {}) {
  const problems = [];
  const { version: pkgVersion, problem: pkgProblem } = parsePackageVersion(pkgText);
  if (pkgProblem) problems.push(pkgProblem);

  if (changelogText === null || changelogText === undefined) {
    problems.push('CHANGELOG.md is missing');
    return problems;
  }

  const { sections, openFenceLine } = parseChangelogInternal(changelogText);
  if (openFenceLine !== null) {
    problems.push(`CHANGELOG.md line ${openFenceLine}: unclosed code fence`);
  }
  if (sections.length === 0) {
    problems.push('CHANGELOG.md has no ## [Unreleased] heading');
  } else if (sections[0].kind !== 'unreleased') {
    problems.push(`CHANGELOG.md first ## heading must be "## [Unreleased]", found "${sections[0].heading}"`);
  }

  for (let i = 1; i < sections.length; i++) {
    const s = sections[i];
    if (s.kind !== 'release') {
      problems.push(`CHANGELOG.md line ${s.line}: heading "${s.heading}" must be "## [X.Y.Z] - YYYY-MM-DD" with a real calendar date`);
    }
  }

  const releases = sections.filter((s) => s.kind === 'release');
  const seen = new Set();
  for (let i = 0; i < releases.length; i++) {
    const cur = releases[i];
    if (seen.has(cur.version)) {
      problems.push(`CHANGELOG.md lists version ${cur.version} more than once`);
    } else {
      seen.add(cur.version);
    }
    if (i > 0) {
      const prev = releases[i - 1];
      if (prev.version !== cur.version && compareVersions(prev.version, cur.version) < 0) {
        problems.push(`CHANGELOG.md versions are not strictly descending (${cur.version} appears below ${prev.version})`);
      }
    }
  }

  if (pkgVersion) {
    const match = releases.find((s) => s.version === pkgVersion);
    if (!match) {
      problems.push(`CHANGELOG.md has no section for package.json version ${pkgVersion}`);
    } else {
      if (releases[0].version !== pkgVersion) {
        problems.push(`CHANGELOG.md section for ${pkgVersion} is not the newest release (newest is ${releases[0].version})`);
      }
      if (match.empty) {
        problems.push(`CHANGELOG.md section for ${pkgVersion} is empty`);
      }
    }
  }

  return problems;
}

const normalizeLinkLabel = (label) => label.trim().replace(/\s+/g, ' ').toLowerCase();

function stripFencedCode(body) {
  const out = [];
  let fence = null;
  for (const line of body.split('\n')) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) fence = null;
      out.push('');
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open && !(open[1][0] === '`' && line.slice(open[0].length).includes('`'))) {
      fence = { ch: open[1][0], len: open[1].length };
      out.push('');
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function skipCodeSpan(text, start) {
  let endOpen = start;
  while (endOpen < text.length && text[endOpen] === '`') endOpen++;
  const len = endOpen - start;
  let i = endOpen;
  while (i < text.length) {
    if (text[i] === '`') {
      let endClose = i;
      while (endClose < text.length && text[endClose] === '`') endClose++;
      if (endClose - i === len) return endClose;
      i = endClose;
    } else {
      i++;
    }
  }
  return endOpen;
}

function findClosingBracket(text, openPos, allowNested) {
  let depth = 1;
  let i = openPos + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      i = skipCodeSpan(text, i);
      continue;
    }
    if (ch === '[') {
      if (!allowNested) return -1;
      depth++;
    } else if (ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function usedLinkLabels(body) {
  const text = stripFencedCode(body);
  const used = new Set();
  const scan = (src) => {
    let i = 0;
    while (i < src.length) {
      const ch = src[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        i = skipCodeSpan(src, i);
        continue;
      }
      if (ch === '[') {
        const close1 = findClosingBracket(src, i, true);
        if (close1 < 0) {
          i++;
          continue;
        }
        const first = src.slice(i + 1, close1);
        const after1 = close1 + 1;
        if (after1 < src.length && src[after1] === '[') {
          const close2 = findClosingBracket(src, after1, false);
          if (close2 >= 0) {
            const second = src.slice(after1 + 1, close2);
            const label = normalizeLinkLabel(second === '' ? first : second);
            if (label) used.add(label);
            if (first.includes('![')) scan(first);
            i = close2 + 1;
            continue;
          }
        }
        if (after1 < src.length && src[after1] === '(') {
          let p = after1 + 1;
          let parenDepth = 1;
          while (p < src.length && parenDepth > 0) {
            if (src[p] === '\\') {
              p += 2;
              continue;
            }
            if (src[p] === '\n' && src[p + 1] === '\n') break;
            if (src[p] === '(') parenDepth++;
            else if (src[p] === ')') parenDepth--;
            p++;
          }
          if (parenDepth === 0) {
            if (first.includes('![')) scan(first);
            i = p;
            continue;
          }
        }
        const lineStart = src.lastIndexOf('\n', i - 1) + 1;
        const isDef = after1 < src.length && src[after1] === ':' && /^ {0,3}$/.test(src.slice(lineStart, i));
        if (!isDef && !first.includes('[') && !first.includes(']')) {
          const label = normalizeLinkLabel(first);
          if (label) used.add(label);
        }
        i = first.includes('[') ? i + 1 : after1;
        continue;
      }
      i++;
    }
  };
  scan(text);
  return used;
}

function trimTrailingBlankLines(body) {
  const lines = body.split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.join('\n');
}

export function baseChangelogProblems(currentChangelogText, baseChangelogText) {
  if (typeof baseChangelogText !== 'string') return [];
  const baseReleases = parseChangelog(baseChangelogText).filter((s) => s.kind === 'release');
  const curReleases = new Map();
  if (typeof currentChangelogText === 'string') {
    for (const s of parseChangelog(currentChangelogText)) {
      if (s.kind === 'release' && !curReleases.has(s.version)) curReleases.set(s.version, s);
    }
  }
  const problems = [];
  const seen = new Set();
  for (const baseSec of baseReleases) {
    if (seen.has(baseSec.version)) continue;
    seen.add(baseSec.version);
    const curSec = curReleases.get(baseSec.version);
    if (!curSec || curSec.heading !== baseSec.heading || trimTrailingBlankLines(curSec.body) !== trimTrailingBlankLines(baseSec.body)) {
      problems.push(
        `CHANGELOG.md section ${baseSec.version} differs from the base branch: released notes do not change; put new lines under ## [Unreleased]`,
      );
    }
  }
  return problems;
}

export function releaseNotes(changelogText, version) {
  if (typeof changelogText !== 'string' || typeof version !== 'string') return null;
  const { lines, sections, linkBlockStart } = parseChangelogInternal(changelogText);
  const section = sections.find((s) => s.kind === 'release' && s.version === version);
  if (!section) return null;
  const trimmed = section.body.trim();
  if (linkBlockStart >= lines.length || !trimmed) return trimmed;
  const used = usedLinkLabels(section.body);
  if (used.size === 0) return trimmed;
  const defs = [];
  for (let i = linkBlockStart; i < lines.length; i++) {
    const m = LINK_REF_RE.exec(lines[i].text);
    if (m && used.has(normalizeLinkLabel(m[1]))) {
      defs.push(lines[i].text);
    }
  }
  return defs.length ? `${trimmed}\n\n${defs.join('\n')}` : trimmed;
}

// Textual replace of the first top-level `"version": "..."` value, keeping layout and line endings byte-for-byte.
function replacePackageVersion(pkgText, newVersion) {
  const len = pkgText.length;
  let i = pkgText.startsWith('\uFEFF') ? 1 : 0;
  let depth = 0;

  const skipWs = () => {
    while (i < len && (pkgText[i] === ' ' || pkgText[i] === '\t' || pkgText[i] === '\r' || pkgText[i] === '\n')) i++;
  };

  const readString = () => {
    const start = i;
    i++;
    while (i < len) {
      const ch = pkgText[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        return { start, end: i, raw: pkgText.slice(start, i) };
      }
      i++;
    }
    return null;
  };

  while (i < len) {
    const ch = pkgText[i];
    if (ch === '{' || ch === '[') {
      depth++;
      i++;
    } else if (ch === '}' || ch === ']') {
      depth--;
      i++;
    } else if (ch === '"') {
      const str = readString();
      if (!str) return null;
      if (depth === 1) {
        const saved = i;
        skipWs();
        if (i < len && pkgText[i] === ':') {
          let key;
          try {
            key = JSON.parse(str.raw);
          } catch {
            return null;
          }
          if (key === 'version') {
            i++;
            skipWs();
            if (i < len && pkgText[i] === '"') {
              const val = readString();
              if (!val) return null;
              return pkgText.slice(0, val.start) + JSON.stringify(newVersion) + pkgText.slice(val.end);
            }
            return null;
          }
        } else {
          i = saved;
        }
      }
    } else {
      i++;
    }
  }
  return null;
}

export function cutRelease({ pkgText, changelogText, bump, date } = {}) {
  const problems = releaseProblems({ pkgText, changelogText });
  if (problems.length) return { error: problems.join('\n') };
  if (!isValidDate(date)) return { error: `invalid date "${String(date)}"; expected YYYY-MM-DD` };

  const previous = parsePackageVersion(pkgText).version;
  let version;
  if (bump === 'patch' || bump === 'minor' || bump === 'major') {
    version = bumpVersion(previous, bump);
  } else if (typeof bump === 'string' && parseVersion(bump)) {
    if (compareVersions(bump, previous) <= 0) {
      return { error: `version ${bump} must be greater than current version ${previous}` };
    }
    version = bump;
  } else {
    return { error: `invalid bump "${String(bump)}"; expected patch, minor, major or X.Y.Z` };
  }

  const { lines, sections, linkBlockStart } = parseChangelogInternal(changelogText);
  const unreleased = sections[0];
  const nextSection = sections[1];
  if (!unreleased || unreleased.empty) return { error: 'nothing under Unreleased to release' };
  if (!nextSection) return { error: `CHANGELOG.md has no section for package.json version ${previous}` };

  const newPkgText = replacePackageVersion(pkgText, version);
  if (newPkgText === null) return { error: 'could not locate top-level "version" string in package.json' };

  const eol = changelogText.includes('\r\n') ? '\r\n' : '\n';
  const bodyLines = lines.slice(unreleased.headingIndex + 1, nextSection.headingIndex);
  let firstNonBlank = 0;
  while (firstNonBlank < bodyLines.length && bodyLines[firstNonBlank].text.trim() === '') firstNonBlank++;
  let lastNonBlank = bodyLines.length - 1;
  while (lastNonBlank >= firstNonBlank && bodyLines[lastNonBlank].text.trim() === '') lastNonBlank--;
  const trimmedBody = bodyLines.slice(firstNonBlank, lastNonBlank + 1).map((l) => l.text).join(eol);

  const beforeUnreleased = changelogText.slice(0, lines[unreleased.headingIndex].start);
  const baseOffset = lines[nextSection.headingIndex].start;
  let afterUnreleased = changelogText.slice(baseOffset);

  if (linkBlockStart < lines.length) {
    const escPrev = previous.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const linkRe = new RegExp(`^\\[Unreleased\\]: (\\S+)\\/compare\\/v${escPrev}\\.\\.\\.HEAD$`);
    for (let i = linkBlockStart; i < lines.length; i++) {
      const lineText = lines[i].text;
      if (!/^\[Unreleased\]:/i.test(lineText)) continue;
      const m = linkRe.exec(lineText);
      if (!m) {
        return {
          error: `CHANGELOG.md [Unreleased] link "${lineText}" does not match expected "[Unreleased]: <base>/compare/v${previous}...HEAD"`,
        };
      }
      const base = m[1];
      const relStart = lines[i].start - baseOffset;
      const relEnd = lines[i].contentEnd - baseOffset;
      const replacement = `[Unreleased]: ${base}/compare/v${version}...HEAD${eol}[${version}]: ${base}/compare/v${previous}...v${version}`;
      afterUnreleased = afterUnreleased.slice(0, relStart) + replacement + afterUnreleased.slice(relEnd);
      break;
    }
  }

  const inserted = `## [Unreleased]${eol}${eol}## [${version}] - ${date}${eol}${eol}${trimmedBody}${eol}${eol}`;
  const newChangelogText = beforeUnreleased + inserted + afterUnreleased;

  return { version, previous, pkgText: newPkgText, changelogText: newChangelogText };
}
