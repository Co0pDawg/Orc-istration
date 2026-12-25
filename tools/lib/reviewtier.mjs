// Pre-PR review tier from the changed paths and, for Small, the size of the diff. The rule lives in orchestration/wrap-up.md step 3, Light's first
// condition ("the diff is tests and docs only"); keep this table in step with it. Conditions 2 and 3 need a refuter and cannot be computed.
import { spawnSync } from 'node:child_process';
import { checkSensitive, numstat, numstatRows, score } from './prsize.mjs';

export const LIGHT_PATTERNS = [
  { kind: 'test', re: /(^|\/)(tests|test|__tests__|spec)\// },
  { kind: 'test', re: /(^|\/)[^/]+\.(test|spec)\.[^/]+$/ },
  { kind: 'test', re: /(^|\/)[^/]+_test\.[^/]+$/ },
  { kind: 'doc', re: /\.md$/i },
  { kind: 'doc', re: /(^|\/)docs\// },
];

// Prompts are product in this repo and others: rulebooks, roles, agent and command files, tool folders, profiles,
// the Claude Code plugin (plugins/ and .claude-plugin/), adapter notes and per-tool assets (commands, skills), review
// panel files, workflows, the standards archive, its setup procedure, the sprint procedure and its assets, and the
// routine procedures (board, brief, wrap-up) decide behaviour, so they force Full even though most are Markdown.
export const PRODUCT_PATTERNS = [
  /(^|\/)(AGENTS|CLAUDE|GEMINI|SKILL)\.md$/i,
  /(^|\/)[^/]+\.agent\.md$/i,
  /^(core|roles|agents|commands|profiles|plugins|\.claude-plugin|\.claude|\.agents|\.codex|\.cursor|\.gemini)\//,
  /^adapters\/[^/]+\.notes\.md$/,
  /^adapters\/[^/]+\//,
  /^standards\//,
  /^review\//,
  /^workflows\//,
  /^orchestration\/(standards|sprint|board|brief|wrap-up)\.md$/,
  /^orchestration\/sprint\//,
];

// Lock and vendored files decide what runs wherever they sit, so a tests/ or docs/ folder around them does not make them
// Light.
const DEPENDENCY_FILE = /\.(lock|lockb|lockfile|resolved|freeze)$|[._-]lock\.(ya?ml|json|hcl|toml)$|(^|\/)npm-shrinkwrap\.json$|(^|\/)go(\.work)?\.sum$|(^|\/)(_?vendor(s|ed)?|third[-_]?party|node_modules|bower_components|\.yarn)\//i;
const PODS = /(^|\/)Pods\//; // CocoaPods; a lower-case pods/ folder is ordinary code
// Dependency manifests, container files and key files: CI may install from, build or trust them in a tests/ folder too, so
// they are Light only as test data under fixtures/.
const MANIFEST_FILE = /\.(\w*proj|gemspec|nuspec|cabal|sbt|gradle(\.kts)?|pem|key|pfx|p12|crt|cer|jks|keystore|ppk|snk|dockerfile)$|(^|\/)((package|composer|bower|vcpkg|global)\.json|deno\.jsonc?|directory\.(packages|build)\.(props|targets)|packages\.config|nuget\.config|go\.(mod|work)|(cargo|pyproject)\.toml|gemfile|pipfile|podfile|package\.swift|setup\.(py|cfg)|mix\.exs|conanfile\.(txt|py)|pom\.xml|gradle(-wrapper)?\.properties|(docker|container)file(?![^/]*\.md$)([._-][^/]*)?|id_(rsa|dsa|ecdsa|ed25519))$|(^|\/)([^/]*[._-])?(requirements|constraints)([._-][^/]*)?\.(txt|in)$|(^|\/)requirements\/[^/]+\.(txt|in)$/i;
const FIXTURE = /(^|\/)(fixtures|__fixtures__)\//;

export const isLightPath = (p) => {
  const n = p.replace(/\\/g, '/');
  return !DEPENDENCY_FILE.test(n) && !PODS.test(n) && (FIXTURE.test(n) || !MANIFEST_FILE.test(n))
    && !PRODUCT_PATTERNS.some((re) => re.test(n)) && LIGHT_PATTERNS.some(({ re }) => re.test(n));
};

// Small: product code, but little of it (the `pr-size` score, tiers S and M) and none in a prompt file or a path that
// names money, security, data schema or configuration. The limit and the lanes a Small review runs come from replaying
// past reviews (docs/rulebook-notes.md, "Small review tier").
export const SMALL_MAX_SCORE = 400;
const RISK_WORD = /^(?:o?auth[nz]?\d*|authenticat\w*|authori[sz]\w*|oidc|sso|saml|acl|rbac|admin|guard|stripe|paypal|checkout|login|password|passwd|secret|token|jwt|credential|session|permission|role|security|(?:en|de|b|s)?crypt(?!ic)\w*|apikey|tenant|tenancy|payment|billing|invoice|refund|price|pricing|migration|schema|[a-z]*config|configuration|(?:app)?settings?)s?$/i;
// Configuration and build files, and the generated files that `score` leaves out: those would otherwise count as no
// change at all.
const RISK_FILE = /\.(sql|ya?ml|toml|ini|cfg|conf|config|env|props|targets|sln|slnx|tf|tfvars|bicep|bazel|cmake)$|(^|\/)\.[^/]+|(^|\/)(makefile|jenkinsfile|cmakelists\.txt|build\.rs)$|api[-_]?key|\.min\.|\.designer\.cs$/i;
// Names are read word by word, so `PaymentService.cs`, `payment-service.js` and `payment/index.js` all count and
// `Author.cs` does not.
export const isRiskPath = (p) => [DEPENDENCY_FILE, PODS, MANIFEST_FILE, RISK_FILE].some((re) => re.test(p))
  || p.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).some((w) => RISK_WORD.test(w));

export function smallReason(paths, numstatText, sensitive) {
  const prompts = paths.filter((p) => PRODUCT_PATTERNS.some((re) => re.test(p)));
  if (prompts.length) return { small: false, why: `prompt file ${prompts[0]}` };
  const own = sensitive ? new RegExp(sensitive, 'i') : null;
  const risky = paths.find((p) => !isLightPath(p) && (isRiskPath(p) || own?.test(p)));
  if (risky) return { small: false, why: `sensitive path ${risky}` };
  // A binary file has no line counts (`-`), so the score cannot see it.
  const binary = numstatRows(numstatText).find(([added, , p]) => added === '-' && !isLightPath(p))?.[2];
  if (binary) return { small: false, why: `binary file ${binary}` };
  const s = score(numstatText);
  if (s.score > SMALL_MAX_SCORE) return { small: false, why: `size score ${s.score} is over ${SMALL_MAX_SCORE}` };
  return { small: true, why: `size score ${s.score} (at most ${SMALL_MAX_SCORE}), no prompt or sensitive path` };
}

export function classify(paths) {
  const deciding = paths.filter((p) => !isLightPath(p));
  if (!paths.length) return { tier: 'Light-eligible', reason: 'no changed paths' };
  if (!deciding.length) return { tier: 'Light-eligible', reason: `all ${paths.length} changed path(s) are tests or docs` };
  const more = deciding.length > 3 ? ` and ${deciding.length - 3} more` : '';
  return { tier: 'Full', reason: `not tests or docs: ${deciding.slice(0, 3).join(', ')}${more}` };
}

// --no-renames lists a rename as a delete plus an add, so a product file renamed into tests/ still counts. -z keeps git
// from quoting a path with non-ASCII letters, which no pattern would then match.
export function changedPaths(repoDir, base) {
  const r = spawnSync('git', ['diff', '--name-only', '--no-renames', '-z', `${base}...HEAD`], { cwd: repoDir, encoding: 'utf8', shell: false });
  if (r.error) throw new Error(`git: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`git diff ${base}...HEAD failed: ${r.stderr.trim()}`);
  return r.stdout.split('\0').filter(Boolean);
}

// Uncommitted changes are not in base...HEAD, so the tier would ignore them.
export function uncommitted(repoDir) {
  const r = spawnSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8', shell: false });
  return r.status === 0 ? r.stdout.split('\n').filter(Boolean).length : 0;
}

export function reviewTier(repoDir, base, sensitive) {
  checkSensitive(sensitive, 'review-tier');
  const n = uncommitted(repoDir);
  const warning = n ? `${n} uncommitted change(s) are not in ${base}...HEAD and are not classified; commit them first` : null;
  const paths = changedPaths(repoDir, base);
  const full = classify(paths);
  if (full.tier !== 'Full') return { ...full, warning };
  const { small, why } = smallReason(paths, numstat(repoDir, base, 'HEAD', { renames: false }), sensitive);
  return small ? { tier: 'Small-eligible', reason: why, warning } : { tier: 'Full', reason: `${full.reason} (${why})`, warning };
}
