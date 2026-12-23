// Marching-orders briefs: the template and the lint both read the numbered list under the rulebook's
// "Marching orders" heading, so neither can drift from core/AGENTS.md.
import { isDocPath, isLightPath } from './reviewtier.mjs';

export const WRITER_ROLES = ['builder', 'refuter', 'debugger'];

// [{n, text, label, writerOnly, refuterOnly}] from core/AGENTS.md. A "(refuters)" item is printed for every writer role but
// must be filled only for a refuter; builders and debuggers may write `n/a`.
export function parseMarchingOrders(agentsMd) {
  const lines = agentsMd.split('\n');
  const start = lines.findIndex((l) => /^#+\s+Marching orders\b/i.test(l));
  if (start < 0) throw new Error('core/AGENTS.md has no "Marching orders" heading');
  const items = [];
  for (const l of lines.slice(start + 1)) {
    if (/^#/.test(l)) break;
    const m = /^(\d+)\.\s+(.*)$/.exec(l);
    if (!m) continue;
    const label = (/^\*\*(.+?)\*\*/.exec(m[2])?.[1] ?? m[2]).replace(/[.:]+$/, '');
    const refuterOnly = /\(refuters?[;)]/i.test(m[2]);
    items.push({ n: Number(m[1]), text: m[2], label, writerOnly: refuterOnly || /\(builders?\/refuters?\)/i.test(m[2]), refuterOnly });
  }
  if (!items.length) throw new Error('core/AGENTS.md "Marching orders" has no numbered items');
  return items;
}

const forRole = (items, role) => (role && !WRITER_ROLES.includes(role) ? items.filter((i) => !i.writerOnly) : items);

export function briefTemplate(items, role) {
  const out = [];
  forRole(items, role).forEach((item, i) => {
    out.push(`${i + 1}. ${item.text}`);
    if (/^board\b/i.test(item.label)) out.push('   BOARD: <board address> card cards/<card id> stage <label>');
    else if (/^scope\b/i.test(item.label) && WRITER_ROLES.includes(role)) out.push('   <fill in>', '   Worktree: <path> on <branch> @ <HEAD commit>, <why this tree>');
    else out.push(item.refuterOnly && role && role !== 'refuter' ? '   n/a' : '   <fill in>');
  });
  return `${out.join('\n')}\n`;
}

const firstWord = (label) => label.split(/[\s/]+/)[0].toLowerCase();
// A command is a code span, a fence, or a line that starts with a runner word followed by an argument, so
// "Make sure the node tests pass" names no command.
const COMMAND = /`[^`\n]+`|^\s*```|^\s*(?:[-*]\s+)?(npm|npx|node|git|python3?|pytest|dotnet|pwsh|powershell|cargo|go|make|gradle|mvn|yarn|pnpm|bash|sh)\s+\S/m;
const CAP = /\d+\s*(lines?|words|characters|chars|bytes|tokens|items)\b|\b(cap|max(imum)?|at most)\b[^\n]*\d/i;
const BOARD = /^BOARD: (?:none$|\S+(?: slug \S+)? card cards\/[\w.:@+~-]+ stage \S.*$)/;
// Where a writer works: `Worktree: <path> on <branch> @ <commit>, <reason>`, the commit a 7-64 character hex hash (its
// HEAD at dispatch), so a spec is never written against a tree nobody named. Backticks around a part are allowed.
const WORKTREE_LINE = /^\s*(?:[-*]\s+)?Worktree:/;
const WORKTREE = /^\s*(?:[-*]\s+)?Worktree: \S.*? on `?[^\s`]+`? @ `?(?:[0-9a-f]{7,64}|[0-9A-F]{7,64})`?, \S/;
const WORKTREE_FORM = '"Worktree: <path> on <branch> @ <commit>, <reason>" (the commit a 7-64 character hex hash)';
const QUOTED_LINE = /^\s*>/;
// The lines that are the brief's own: not quoted with `>` and not inside a code fence (a carried report).
function ownLines(lines) {
  let fenced = false;
  return lines.filter((l) => {
    if (/^\s*```/.test(l)) {
      fenced = !fenced;
      return false;
    }
    return !fenced && !QUOTED_LINE.test(l);
  });
}

// Returns one string per problem. Items: the rulebook's; with a role that is not a writer, writer-only items are
// not required. Without a role every item is checked when present and the writer-only items are optional.
export function lintBrief(text, items, role) {
  const problems = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const found = [];
  // Content outside the items: before item 1 only blank lines and one leading title heading; no item numbered past
  // the rulebook's. Every line after an item's number belongs to that item until the next numbered line, indented
  // or not: real briefs put unindented bullets and lettered sub-steps under an item.
  const firstText = lines.findIndex((x) => x.trim());
  let fence = false;
  lines.forEach((l, i) => {
    const outside = (why) => problems.push(`line ${i + 1}: ${why}: "${l.trim().slice(0, 40)}"`);
    const m = fence ? null : /^(\d+)\.\s+(.*)$/.exec(l);
    if (m) {
      if (Number(m[1]) > items.length) outside(`item ${m[1]} is past the rulebook's ${items.length} items`);
      found.push({ n: Number(m[1]), body: [m[2]] });
      return;
    }
    if (!found.length) {
      if (l.trim() && !(i === firstText && /^#\s/.test(l))) outside('text before item 1');
      return;
    }
    if (/^\s*```/.test(l)) fence = !fence;
    found.at(-1).body.push(l);
  });
  const expected = role ? forRole(items, role) : items;
  const required = role ? expected : items.filter((i) => !i.writerOnly);
  expected.forEach((item, i) => {
    const n = i + 1;
    const got = found[i];
    if (!got) {
      if (i < required.length) problems.push(`item ${n} (${item.label}) is missing`);
      return;
    }
    if (got.n !== n) problems.push(`item ${n} (${item.label}) is numbered ${got.n}; items must be 1..${expected.length} in order`);
    let head = got.body[0];
    if (head.startsWith(item.text)) head = head.slice(item.text.length);
    else {
      const word = firstWord(item.label);
      const plain = head.replace(/^\*\*/, '');
      if (!plain.toLowerCase().startsWith(word)) {
        const isNew = item.refuterOnly ? `; ${item.label} is new at item ${n}, so renumber the items after it` : '';
        problems.push(`item ${n} should be ${item.label}, found "${head.slice(0, 40)}"${isNew}`);
        return;
      }
      head = /^[^:*]*?(\*\*|:)/.test(plain) ? plain.replace(/^[^:*]*?(\*\*|:)/, '') : plain.slice(word.length);
    }
    const body = [head, ...got.body.slice(1)].join('\n');
    if (!/\w/.test(body.replace(/<[^>\n]*>/g, ''))) problems.push(`item ${n} (${item.label}) is empty`);
    // The value, after any "(refuters…):" the brief kept from the label. Empty, `n/a`, a placeholder such as `TBD`,
    // or a `none` without the `none: <why>` form is not one. A placeholder is a whole word, alone or followed by a
    // note (`TBD - later`), never the start of a path (`todo-app/brief.md`).
    const value = body.replace(/<[^>\n]*>/g, '').replace(/^(\s*(\([^)\n]*\)|:))*/, '').trim();
    const placeholder = !value || /^(n\/a|tbd|tba|todo|\?+)(?=$|\s|[-–—:.,;](\s|$))/i.test(value) || (/^none\b/i.test(value) && !/^none:\s*\S/i.test(value));
    if (item.refuterOnly && role === 'refuter' && placeholder) {
      problems.push(`item ${n} (${item.label}) needs a value for a refuter: a path, the criteria, or "none: <why>"`);
    }
    if (/^must verify/i.test(item.label) && !COMMAND.test(body)) problems.push(`item ${n} (${item.label}) names no command`);
    if (/^output/i.test(item.label) && !CAP.test(body)) problems.push(`item ${n} (${item.label}) states no cap`);
    // A writer's Scope names its worktree; a scout or researcher (or no role) may leave it out.
    if (/^scope\b/i.test(item.label) && WRITER_ROLES.includes(role) && !ownLines(got.body).some((l) => WORKTREE.test(l))) {
      problems.push(`item ${n} (${item.label}) needs a Worktree line for a ${role}: ${WORKTREE_FORM}`);
    }
  });
  // A report carried inside the brief (quoted with `>` or inside a code fence) has its own BOARD and Worktree lines,
  // which are not this brief's.
  for (const l of ownLines(lines)) {
    if (WORKTREE_LINE.test(l) && !WORKTREE.test(l)) problems.push(`Worktree line does not match ${WORKTREE_FORM}: ${l.trim()}`);
    if (/^\s*BOARD:/.test(l) && !BOARD.test(l.trim())) {
      problems.push(`BOARD line does not match "BOARD: <address> card cards/<id> stage <label>": ${l.trim()}`);
    }
  }
  return problems;
}

// The card on the brief's own BOARD line (`cards/x` gives `x`), or null. The line may follow the item's own
// label, a bullet or a backtick, as the rulebook's template shows it; a mention of a card in prose is not one.
export function briefCard(text) {
  for (const l of ownLines(text.replace(/\r\n?/g, '\n').split('\n'))) {
    const m = /^\s*(?:(?:[-*]|\d+\.)\s+)?(?:\*{0,2}Board:?\*{0,2}(?:\s*\([^)]*\))?:?\s*)?`?BOARD:\s.*?\bcard cards\/([\w.:@+~-]+)/.exec(l);
    if (m) return m[1];
  }
  return null;
}

// A path in a Scope item: a code span or a bare word that has a slash or a file extension.
const PATH_WORD = /^[\p{L}\p{N}_.@~*+/:-]*(?:\/[\p{L}\p{N}_.@~*+/:-]*|\.[A-Za-z][A-Za-z0-9]{0,7})$/u;
// File names with neither, which rule a lower tier out.
const BARE_FILE = /^(?:Dockerfile|Makefile|Jenkinsfile|Gemfile|Rakefile|Procfile|Vagrantfile|Justfile)$/i;
// Prose abbreviations that look like a file name.
const NOT_PATH = /^(?:e\.g|i\.e|etc)$/i;

// Whether the paths in the brief's Scope allow a lower tier than the role's own: {tier, reason} or null. Scope alone is
// read, since it is the brief's list of files. Only two cases count, by
// judgment (docs/rulebook-notes.md, "Lighter tier"): a builder that edits documentation only, and a refuter of a change
// to tests and docs only. Anything else, a path that cannot be classed included, is null: the role keeps its tier.
export function lighterTier(text, role) {
  if (role.tier !== 'high' || !['builder', 'refuter'].includes(role.name)) return null;
  const lines = ownLines(text.replace(/\r\n?/g, '\n').split('\n'));
  const at = lines.findIndex((l) => /^\d+\.\s+\**scope\b/i.test(l));
  if (at < 0) return null;
  const end = lines.findIndex((l, i) => i > at && /^\d+\.\s/.test(l));
  const scope = lines.slice(at, end < 0 ? undefined : end).filter((l) => !WORKTREE_LINE.test(l));
  // The template's own label text ("exact files or URLs; ...") names no path.
  const words = scope.join('\n').split(/[\s`"'(),;<>[\]]+/).map((w) => w.replace(/^\*\*|[.:*]+$/g, '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, ''));
  const paths = [...new Set(words.filter((w) => (PATH_WORD.test(w) || BARE_FILE.test(w)) && !NOT_PATH.test(w)))];
  if (!paths.length) return null;
  // Something that looks like a path but cannot be classed: no advice.
  if (words.some((w) => !paths.includes(w) && !NOT_PATH.test(w) && /\/|\w\.[A-Za-z]/.test(w)) || paths.some((p) => /(^|\/)\.\.\//.test(p))) return null;
  // A name in backticks that is no path (`tools`) may be a folder.
  if ([...scope.join('\n').matchAll(/`([^`\s]+)`/g)].some(([, w]) => !paths.includes(w.replace(/[.:*]+$/, '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')))) return null;
  // An absolute path or a URL may sit under a folder named docs or tests that says nothing about the file.
  if (paths.some((p) => /^(?:[A-Za-z]:|\/|~|\w+:\/\/)/.test(p))) return null;
  if (role.name === 'builder' && paths.every(isDocPath)) return { tier: 'mid', reason: 'every Scope path is documentation' };
  if (role.name === 'refuter' && paths.every(isLightPath)) return { tier: 'mid', reason: 'every Scope path is a test or documentation' };
  return null;
}
