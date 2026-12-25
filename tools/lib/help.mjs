// The one help table for tools/orc.mjs: every command, its synopsis and its options, one line each.
// tests/tooling.test.mjs checks that this table and the command dispatch name the same commands.
// `repo: true` marks a command that reads this checkout through --repo; its help shows that option.
export const HELP = {
  build: {
    repo: true,
    summary: 'Write every tool\'s generated files to dist/<tool>/ (untracked) and print sizes and gaps',
    synopsis: 'build [--tool <id>|all] [--out <dir>] [--profile <name>]',
    options: {
      '--tool <id>|all': 'one adapter, or all (default all)',
      '--out <dir>': 'output folder, relative to the repo (default dist)',
      '--profile <name>': 'append profiles/<name>.md after the tool notes (repeatable or comma-separated)',
    },
  },
  check: {
    repo: true,
    summary: 'Build every tool and the Claude Code plugin, check the caps (each rulebook alone and with every profile), models.json, the standards archive, golden parity with tests/golden/<tool>/, plugin parity with .claude-plugin/marketplace.json and plugins/orc/, and (when package.json has a version) the release and changelog checks',
    synopsis: 'check',
    options: {},
  },
  sync: {
    repo: true,
    summary: 'Rebuild and install every tool in activeTools of ~/.orc/config.json, exactly as install --all does (dry run without --apply); writes nothing into this checkout',
    synopsis: 'sync [--home <dir>] [--apply] [--force] [--profile <name>|--no-profile] [--board <address> --board-repo <dir>|--no-board]',
    options: {
      '--home <dir>': 'home folder (default your home)',
      '--apply': 'write the files (backs up each replaced file)',
      '--force': 'replace hand-written or edited files, with a backup',
      '--profile <name>': 'append profiles/<name>.md (repeatable or comma-separated); recorded in each manifest',
      '--no-profile': 'clear the profiles recorded at install',
      '--board <address>': 'this machine\'s board address (with --board-repo); default: the one recorded at install, else board in ~/.orc/config.json (an artifact address there applies to claude-code only)',
      '--board-repo <dir>': 'the Orc-Dashboard checkout (with --board)',
      '--no-board': 'clear the board recorded at install',
    },
  },
  golden: {
    repo: true,
    summary: 'Regenerate tests/golden/<tool>/ from the build the golden test compares against, and (for all or claude-code) the Claude Code plugin (.claude-plugin/marketplace.json and plugins/orc/)',
    synopsis: 'golden [--tool <id>|all]',
    options: { '--tool <id>|all': 'one adapter, or all (default all)' },
  },
  install: {
    repo: true,
    summary: 'Install one tool\'s generated files, or with --all every active tool\'s (generated agents, and skills and commands from core/procedures.mjs; for claude-code also its hook scripts and orc-permissions skill; for antigravity also tools/guard.mjs), into a home folder (dry run without --apply); the rulebook names this checkout as the setup checkout',
    synopsis: 'install (--tool <id> | --all) [--home <dir>] [--apply] [--force] [--profile <name>|--no-profile] [--board <address> --board-repo <dir>|--no-board] [--sprint-kit [--stack dotnet|node|python]]',
    options: {
      '--tool <id>': 'the adapter to install (this or --all; not all)',
      '--all': 'every tool in activeTools of ~/.orc/config.json, in order; every refusal is checked for every tool before any is written; the last line names any tool that failed',
      '--home <dir>': 'home folder (default your home)',
      '--apply': 'write the files (backs up each replaced file)',
      '--force': 'replace hand-written or edited files, with a backup',
      '--sprint-kit': 'claude-code only: only the sprint skill and review commands of the generated ones, the Node git guard hook and a stack permission preset in settings.json (merged, backed up), no board; uninstall removes it and restores what it replaced (docs/interview-machine.md)',
      '--stack <ids>': 'with --sprint-kit: dotnet, node and/or python (default: detected in the current folder)',
      '--profile <name>': 'append profiles/<name>.md (repeatable or comma-separated); recorded in the manifest',
      '--no-profile': 'clear the profiles recorded at install',
      '--board <address>': 'this machine\'s board address, added to the rulebook (with --board-repo; default: manifest, else board in ~/.orc/config.json; an artifact address applies to claude-code only)',
      '--board-repo <dir>': 'the Orc-Dashboard checkout (with --board)',
      '--no-board': 'clear the board recorded at install; the clear is recorded, so the config.json board does not come back (--board sets one)',
    },
  },
  uninstall: {
    repo: true,
    summary: 'Delete the files an install recorded in its manifest (dry run without --apply); for a sprint kit also remove its settings.json entries and restore the files it replaced; for antigravity also remove the orc-guard entry from hooks.json when it runs the guard being deleted',
    synopsis: 'uninstall --tool <id> [--home <dir>] [--apply] [--force]',
    options: {
      '--tool <id>': 'the adapter to uninstall (required; not all)',
      '--home <dir>': 'home folder (default your home)',
      '--apply': 'delete the files',
      '--force': 'also delete files edited since install, after a backup',
    },
  },
  status: {
    repo: true,
    summary: 'Compare an installed copy with what would be generated now, without writing',
    synopsis: 'status (--tool <id> | --all) [--home <dir>] [--profile <name>|--no-profile] [--board <address> --board-repo <dir>|--no-board] [--sprint-kit]',
    options: {
      '--tool <id>': 'the adapter to compare (this or --all; not all)',
      '--all': 'every tool in activeTools of ~/.orc/config.json, in order (exit code: the worst)',
      '--sprint-kit': 'compare with a sprint kit (default: when the manifest records one), settings.json entries included',
      '--home <dir>': 'home folder (default your home)',
      '--profile <name>': 'compare with these profiles appended (default: the ones recorded at install)',
      '--no-profile': 'compare with no profiles',
      '--board <address>': 'compare with this board address (with --board-repo; default: manifest, else board in ~/.orc/config.json; an artifact address applies to claude-code only)',
      '--board-repo <dir>': 'the Orc-Dashboard checkout (with --board)',
      '--no-board': 'compare with no board line',
    },
  },
  models: {
    summary: 'Turn the output of "agy models" into a models.local.json fragment (Flash slugs without --family, or one --family)',
    synopsis: 'models --tool antigravity --from-stdin [--family <name>]',
    options: {
      '--tool antigravity': 'the only supported tool',
      '--from-stdin': 'read the model list from stdin',
      '--family <name>': 'pick this family\'s -low, -medium and -high slugs (without it, picks the slugs containing flash); name a family listed in more than one generation with its version, for example --family 4-neon',
    },
  },
  brief: {
    repo: true,
    summary: 'Print the marching-orders template, or lint a brief against it',
    synopsis: 'brief new [--role <name>] [--out <file>] [--force] | brief lint <file> [--role <name>] [--from <tool id>]',
    options: {
      '--role <name>': 'the role the brief is for (items 9 to 11 only for builder, refuter and debugger)',
      '--from <tool id>': 'lint: the tool you are running in, so the next: line checks routing (detected from the environment in Claude Code)',
      '--out <file>': 'write the template to a file instead of printing it',
      '--force': 'overwrite an existing --out file',
    },
  },
  'review-tier': {
    summary: 'Say whether a branch diff is Light-eligible (tests and docs only), Small-eligible (little product code, nothing sensitive) or Full',
    synopsis: 'review-tier [--base <ref>] [--repo-dir <dir>] [--sensitive <regex>]',
    options: {
      '--base <ref>': 'the base to diff against (default origin/main)',
      '--repo-dir <dir>': 'the git repo to read (default the current folder)',
      '--sensitive <regex>': 'more paths that rule out Small (JavaScript regular expression, case-insensitive), as for pr-size',
    },
  },
  automerge: {
    repo: true,
    summary: 'Mark a PR ready and merge it only when autoMerge is set in ~/.orc/config.json, both the local diff and GitHub\'s PR file list are Light-eligible, the PR is mergeable, CI is green on HEAD (with at least one succeeded check) and the trial limit is not used up (off by default; dry run without --apply)',
    synopsis: 'automerge --pr <n> --refuter "<text>" [--base <ref>] [--repo-dir <dir>] [--method merge|squash|rebase] [--apply]',
    options: {
      '--pr <n>': 'the pull request number (positive integer; required)',
      '--refuter "<text>"': 'the orchestrator\'s refuter verdict and mutation evidence, recorded in ~/.orc/log/automerge.md (non-empty after sanitising; required)',
      '--base <ref>': 'the base to diff against and match against the PR base branch (default origin/main)',
      '--repo-dir <dir>': 'the git repo to read (default the current folder)',
      '--method <name>': 'merge method passed to gh pr merge: merge (default), squash or rebase',
      '--apply': 'lock ~/.orc/log/automerge.lock, reserve a pending row in ~/.orc/log/automerge.md, mark a draft PR ready, wait ORC_AUTOMERGE_SETTLE_MS (default 10000) and re-check the PR, merge with --match-head-commit, confirm MERGED at that head on GitHub and update the row to merged (without it, check only, take no lock and write nothing)',
    },
  },
  'stack-check': {
    summary: 'Check for stacked pull requests whose base PR already merged or closed (stranded commits, or a needed retarget), and list open stacked PRs; long-lived bases such as develop are never stacked bases',
    synopsis: 'stack-check [--repo-dir <dir>] [--base <branch>] [--json]',
    options: {
      '--repo-dir <dir>': 'the git repo to run gh in (default the current folder)',
      '--base <branch>': 'the default branch name (default: gh repo view defaultBranchRef)',
      '--json': 'print the problems array as JSON',
    },
  },
  'pr-size': {
    summary: 'Size a PR diff for workflows/peer-review.md: product, test and doc lines, the score and the size tier, then one risk: line per sensitive path',
    synopsis: 'pr-size --base <ref> --head <ref> [--sensitive <regex>] [--repo-dir <dir>]',
    options: {
      '--base <ref>': 'the target the PR merges into, e.g. origin/main (required)',
      '--head <ref>': 'the PR\'s source branch, e.g. origin/feature/42-export (required)',
      '--sensitive <regex>': 'the "Sensitive paths:" line of the repo\'s review rules (case-insensitive); each matching product path prints risk: <path>',
      '--repo-dir <dir>': 'the git repo to read (default the current folder)',
    },
  },
  'text-check': {
    summary: 'Count a file\'s words and bytes and, with --ascii, list the lines holding a character outside printable ASCII; exit 1 when a limit is exceeded or such a line is found',
    synopsis: 'text-check <file> [--max-words <n>] [--max-bytes <n>] [--ascii]',
    options: {
      '--max-words <n>': 'fail above this many words (runs of non-whitespace)',
      '--max-bytes <n>': 'fail above this many bytes',
      '--ascii': 'print non-ascii: <line>: <text> for each line with a character other than tab or printable ASCII, and fail when there is one',
    },
  },
  poll: {
    summary: 'Run a command (no shell) every interval until its trimmed stdout matches a regex, then print that stdout; a run that exits non-zero is retried',
    synopsis: 'poll --every <seconds> --until <regex> [--timeout <seconds>] -- <command> [args...]',
    options: {
      '--every <seconds>': 'the wait between runs (1 to 3600; required)',
      '--until <regex>': 'stop when a run exits 0 and its trimmed stdout matches this (required)',
      '--timeout <seconds>': 'give up after this many seconds with exit 124 and the last output on stderr (1 to 86400; default none)',
      '-- <command> [args...]': 'the command and its arguments, run without a shell; exit 1 when it cannot start',
    },
  },
  gate: {
    summary: 'Rerun a test command fresh in a worktree and print one GATE PASS or GATE FAIL line; PASS needs exit 0 and a tree the run left unchanged (the builder role\'s status and change hashes). Stderr names the file the command resolves to, with a WARN when PATH holds others of that name, or says that it cannot tell',
    synopsis: 'gate [--dir <dir>] [--out <file>] [--timeout <seconds>] (-- <command> [args...] | --shell "<command line>")',
    options: {
      '--dir <dir>': 'where the command runs; must be inside a git work tree, whose top folder is hashed (default the current folder)',
      '--out <file>': 'the log of the command\'s stdout and stderr, outside the work tree (default <temp>/orc-gate/<UTC stamp>-<pid>.log)',
      '--timeout <seconds>': 'kill the process tree after this many seconds: FAIL with exit 124 (1 to 86400; default none)',
      '-- <command> [args...]': 'the command and its arguments, run without a shell; exit 127 when it cannot start',
      '--shell "<command line>"': 'one line through the platform shell (%ComSpec% /d /s /c on Windows, /bin/sh -c elsewhere), for npm on Windows and pipes; only the orchestrator\'s own text from its brief, never a builder report',
    },
  },
  now: {
    summary: 'Print the current local time as ISO 8601 with its UTC offset, to the second (the board\'s timestamp)',
    synopsis: 'now',
    options: {},
  },
  costlog: {
    summary: 'Draft a cost log for one board session, with usage from the Claude Code transcript and the dispatch ledger; or check a finished one',
    synopsis: 'costlog --session <id> (--board-export <file> | --board <http://localhost:port> --board-repo <dir>) [--transcript <file>] [--out <file>] [--force] | costlog check <file>',
    options: {
      '--session <id>': 'the board session (required)',
      '--transcript <file>': 'the Claude Code session .jsonl that ran the task (default: the session running this command)',
      '--board-export <file>': 'read a board export file',
      '--board <address>': 'read a local board (with --board-repo)',
      '--board-repo <dir>': 'the Orc-Dashboard checkout (with --board)',
      '--out <file>': 'write the draft to a file instead of printing it',
      '--force': 'overwrite an existing --out file',
    },
  },
  calibration: {
    summary: 'Per-lane precision and recall of the review panel from its run logs (review/calibration.md)',
    synopsis: 'calibration [--logs <dir>] [--min-precision <0..1>] [--out <file>] [--force]',
    options: {
      '--logs <dir>': 'the run logs (default <main checkout>/.orc/reviews)',
      '--min-precision <0..1>': 'flag lanes below this precision',
      '--out <file>': 'write the report to a file instead of printing it',
      '--force': 'overwrite an existing --out file',
    },
  },
  stats: {
    summary: 'Run statistics for the projects you choose: builder and refuter rows and the loop signal from cost logs, task verdicts from the board, and the review panel from its run logs and metrics; read-only, markdown on stdout',
    synopsis: 'stats [--logs <dir>] [--board-export <file> | --board <url>] [--metrics <dir>] [--reviews <dir>] [--since <yyyy-mm-dd>] [--until <yyyy-mm-dd>] [--include <regex>] [--exclude <regex>] [--out <file>] [--force]',
    options: {
      '--logs <dir>': 'the cost logs (default <ORC_DATA_DIR or ~/.orc>/log); a file without a "# Cost log" heading, or an older "# <yyyy-mm-dd> ..." one, is skipped',
      '--board-export <file>': 'read a board export file (default: export the board in ~/.orc/config.json through its board.repo; with neither, the board section is skipped)',
      '--board <url>': 'export this local board through board.repo in ~/.orc/config.json',
      '--metrics <dir>': 'the metrics reports (default <main checkout>/.orc/metrics; a missing folder is skipped)',
      '--reviews <dir>': 'the review run logs (default <main checkout>/.orc/reviews; a missing folder is skipped)',
      '--since <yyyy-mm-dd>': 'keep names whose leading date is on or after this day (a name with neither a leading date nor a `<project>--yyyy-mm-dd` one is left out and counted)',
      '--until <yyyy-mm-dd>': 'keep names whose leading date is on or before this day',
      '--include <regex>': 'keep only cost logs (name without .md), board sessions and review logs whose name matches (case-insensitive)',
      '--exclude <regex>': 'leave out cost logs, board sessions and review logs whose name matches (case-insensitive)',
      '--out <file>': 'write the report to a file instead of printing it',
      '--force': 'overwrite an existing --out file',
    },
  },
  corpus: {
    repo: true,
    summary: 'List the review regression corpus, or score a panel report against one case (review/corpus.md)',
    synopsis: 'corpus list | corpus score --case <id> --report <file>',
    options: {
      '--case <id>': 'score: the case, a folder under tests/fixtures/corpus',
      '--report <file>': 'score: the panel report to score; exits 1 when an expected finding is missed',
    },
  },
  bench: {
    repo: true,
    summary: 'Replay benchmark: run the checkout\'s builder and refuter on fixed cases headlessly, score each run with its tokens and cost, and compare variants (orchestration/bench.md)',
    synopsis: 'bench list | bench run [--case <id>]... [--variant <label>] [--models <file>] [--tool claude-code] [--out <dir>] [--budget-usd <n>] [--timeout <seconds>] [--runs <n>] [--keep] [--keep-output] [--dry-run] | bench report [--dir <dir>] [--out <file>] [--force]',
    options: {
      '--case <id>': 'run: one case, a folder under tests/fixtures/bench (repeatable; default every case)',
      '--variant <label>': 'run: the name the results are filed under (default baseline)',
      '--models <file>': 'run: a models.local.json-shaped file merged over models.json (models.local.json itself is not read)',
      '--tool claude-code': 'run: the only tool with a bench recipe (default)',
      '--out <dir>': 'run: results folder (default <main checkout>/.orc/bench); report: write the report to a file',
      '--budget-usd <n>': 'run: spending cap per case run, passed to --max-budget-usd (default 2)',
      '--timeout <seconds>': 'run: kill a case run after this many seconds (1 to 86400; default 900)',
      '--runs <n>': 'run: runs per case (1 to 100; default 1)',
      '--keep': 'run: keep each scratch repo and print its path',
      '--keep-output': 'run: also write the agent\'s final text beside each result as <case>.output.md',
      '--dry-run': 'run: print each case\'s command and start nothing',
      '--dir <dir>': 'report: the results folder (default <main checkout>/.orc/bench)',
      '--force': 'report: overwrite an existing --out file',
    },
  },
  queue: {
    repo: true,
    summary: 'Unattended issue queue: run one headless Claude Code session per labelled open issue by an allowed author in a dedicated worktree; the script pushes queue/issue-<n> and opens a draft PR (dry run without --apply). Not a sandbox: the session runs code as you; the backstops are the author allow-list, base-branch protection and review of every draft PR (orchestration/queue.md)',
    synopsis: 'queue list [--repo-dir <dir>] [--label <l>] [--author <login>]... [--state <dir>] | queue run [--repo-dir <dir>] [--label <l>] [--author <login>]... [--base <branch>] [--max <n>] [--until <HH:mm>] [--budget-usd <n>] [--timeout <seconds>] [--model <m>] [--allow <tool rule>]... [--state <dir>] [--issue <n>] [--apply]',
    options: {
      '--repo-dir <dir>': 'the repo whose issues are run (default: the current folder\'s repo); its origin must be on GitHub',
      '--label <l>': 'the label that queues an issue (default orc-queue)',
      '--author <login>': 'an issue author whose issues may run (repeatable; default: the logged-in gh user only)',
      '--state <dir>': 'markers, logs, lock and worktree (default ~/.orc/queue/<owner>/<repo>)',
      '--base <branch>': 'run: the branch to start from and open the PR against (default: the repo\'s default branch)',
      '--max <n>': 'run: issues to run, oldest first (default 1)',
      '--until <HH:mm>': 'run: start no new issue at or after the next HH:mm (local) from the run\'s start (23:00 with 06:00 means tomorrow 06:00; up to an hour late, as at 06:00:30, starts nothing); the scheduler\'s time limit is the outer stop',
      '--budget-usd <n>': 'run: spending cap per issue, passed to --max-budget-usd (default 5)',
      '--timeout <seconds>': 'run: kill an issue\'s run after this many seconds (default 3600); its marker is failed',
      '--model <m>': 'run: the model (default the claude-code high tier in models.json, with models.local.json over it; its effort is passed too)',
      '--allow <tool rule>': 'run: one more allowed tool rule (repeatable): one tool name or one Bash(<command>); refused: push, gh, shells and command runners, shell operators (; & | < > ` $), git beyond status/diff/log/show/add/commit/restore/mv/rm/blame/ls-files, denied tools. Your settings\' allow rules also apply',
      '--issue <n>': 'run: run this issue only, even with a failed marker (label and author still checked); after a failed PR on a pushed branch, open the PR only; after a failed push, push the kept commit and open the PR',
      '--apply': 'run: run the issues (without it, print what would run and change nothing; there is no --dry-run)',
    },
  },
  metrics: {
    summary: 'Capture or report per-run review metrics from Claude Code transcripts (review/metrics.md)',
    synopsis: 'metrics capture --workflow <name> [--session <id> | --transcript <path>] [--log <run log>] [--mode lite|full] [--version <v>] [--out <dir>] [--print] | metrics report [--dir <dir>] [--prices <file>] [--out <file>] [--force]',
    options: {
      '--workflow <name>': 'capture: the workflow that ran (required)',
      '--session <id>': 'capture: the session (default CLAUDE_CODE_SESSION_ID; with no session, no --transcript and no CLAUDECODE set, as outside Claude Code, capture prints metrics: skipped and exits 0)',
      '--transcript <path>': 'capture: read this transcript instead of the session\'s',
      '--log <run log>': 'capture: the run log to attach',
      '--mode lite|full': 'capture: the run mode',
      '--version <v>': 'capture: the procedure version',
      '--out <dir>': 'capture: output folder; report: output file',
      '--print': 'capture: print the JSON instead of writing it',
      '--dir <dir>': 'report: the metrics folder (default <main checkout>/.orc/metrics)',
      '--prices <file>': 'report: a prices JSON file',
      '--force': 'report: overwrite an existing --out file',
    },
  },
  dispatch: {
    repo: true,
    summary: 'Run one role headlessly at its tier (Antigravity, Claude Code and Codex), or start a builder as an Orca worker (--via orca), on --tool or routed by ~/.orc/config.json',
    synopsis: 'dispatch [--tool <id> | --prefer <id>] --role <name> --brief <file> [--model <slug> | --tier <low|mid|high>] [--via orca [--new-worktree <name>] [--keep-open]] [--dry-run] [--timeout <seconds>] [--no-lint]',
    options: {
      '--tool <id>': 'the tool to run, with no fallback (default: the role\'s routing entry, then fallback, in ~/.orc/config.json; the first available tool with quota left runs, and a run that stops on its quota or a denied permission, or cannot start, may go on to the next)',
      '--prefer <id>': 'try this tool first, then the role\'s routing entry and fallback (e.g. a second reviewer on another tool); not with --tool',
      '--model <slug>': 'the model to pass to the tool instead of the tier\'s (effort unchanged); dropped when routing falls back to another tool',
      '--tier <tier>': 'run the role on this tier\'s model and effort instead of its own (low, mid or high); not with --model',
      '--via <backend>': 'backend: orca starts a supervised Orca worker (builder role only; must be run from an agent session inside Orca) and returns once started so Orca wakes the calling agent with worker_done; Orca executable from ORC_TOOL_BIN_ORCA, else ORCA_CLI_COMMAND, else PATH (orca-ide on Linux, orca elsewhere; config.json binaries is not read); routing and --prefer skip tools whose agent CLI does not resolve (with explicit --tool, a missing agent CLI warns and goes on so Orca decides whether it can start it)',
      '--new-worktree <name>': 'with --via orca only: start the worker in a new child worktree (--worktree new-child --name <name>; default is --worktree current)',
      '--keep-open': 'with --via orca only: pass --keep-open to worker-start',
      '--role <name>': 'the role to run (required; builder only with --via orca)',
      '--brief <file>': 'the brief (required; linted first)',
      '--dry-run': 'print the command (and, for Antigravity, the permissions it would grant) and exit',
      '--timeout <seconds>': "kill the process tree after this many seconds (1 to 86400; exit 124); refused with --via orca (stop the worker with Orca's orchestration worker-stop --dispatch <id>)",
      '--no-lint': 'skip the brief lint',
    },
  },
  quota: {
    repo: true,
    summary: 'Print what is left of each dispatchable tool\'s usage quota, for its High-tier model: one line per tool, low under 20% of the 5-hour window or 5% of the weekly one (Antigravity through agy usage, Codex from its session files; others unknown)',
    synopsis: 'quota [--tool <id>] [--json]',
    options: {
      '--tool <id>': 'this tool only; exit 3 when its quota is low',
      '--json': 'print a JSON array of {tool, model, state: ok|low|unknown, windows: [{name, remainingPct, resetsAt}], reason}',
    },
  },
  doctor: {
    repo: true,
    summary: 'Check ~/.orc/config.json and models.json, each active tool (install state; for antigravity its hooks.json orc-guard entry; for a tool with a headless recipe also its binary, --version, sign-in and headless models), the routing table, the board, a retired ~/.claude/board.local.md, anomaly-log lines due for promotion and cost logs of the last 7 days that fail `costlog check`, without writing',
    synopsis: 'doctor [--home <dir>] [--json]',
    options: {
      '--home <dir>': 'the home folder the tools install into (default your home)',
      '--json': 'print one JSON object {ok, checks: [{level, check, detail, tool?}]}',
    },
  },
  version: {
    repo: true,
    summary: 'Print the version from package.json as bare X.Y.Z (also --version as the first argument)',
    synopsis: 'version   (also --version)',
    options: {},
  },
  release: {
    repo: true,
    summary: 'Check package.json and CHANGELOG.md, print release notes, or cut a release (dry run without --apply; never runs git)',
    synopsis: 'release check [--base-changelog <file>] | release notes [<version>] | release <patch|minor|major|X.Y.Z> [--date YYYY-MM-DD] [--apply]',
    options: {
      '--base-changelog <file>': 'check: also fail when any released section in <file> is missing or differs in CHANGELOG.md',
      '--date <YYYY-MM-DD>': 'release date for the new changelog heading (default: today, local time)',
      '--apply': 'write CHANGELOG.md and package.json (without it, print what would be released and write nothing)',
    },
  },
  hooks: {
    repo: true,
    summary: 'Wire hooks into <home>/.claude/settings.json (default, --tool claude-code) or <home>/.gemini/config/hooks.json (--tool antigravity, orc-guard only; dry run without --apply). For claude-code, merges the example hooks from adapters/claude-code/ and reports stale .claude/tools/{worklog,peon} entries without duplicating them; run it from the checkout you keep',
    synopsis: 'hooks [--tool claude-code|antigravity] --home <dir> [--apply] [--node] [--remove]',
    options: {
      '--tool <id>': 'claude-code (default) or antigravity',
      '--home <dir>': 'home folder (required; no default)',
      '--apply': 'write the file, after a backup',
      '--node': 'claude-code only: use adapters/claude-code/hooks.node.example.json (board reminder and git guard on Node, no PowerShell)',
      '--remove': 'antigravity only: remove the orc-guard hook key from hooks.json, leaving every other named hook untouched',
    },
  },
  standards: {
    summary: 'List, show or detect archive coding standards, or compose a project\'s STANDARDS.md (dry run without --apply)',
    synopsis: 'standards list | show <id> | detect [--repo <dir>] [--json] | apply --repo <dir> (--stack <ids> | --from <path>)... [--out <rel>] [--apply] [--force]',
    options: {
      '--repo <dir>': 'the project (not this checkout); detect defaults to the current folder, apply needs it',
      '--json': 'detect: print JSON, with current (the stacks and imports in the STANDARDS.md marker) and unreadable',
      '--stack <ids>': 'apply: archive ids (repeatable or comma-separated); their requires are added',
      '--from <path>': 'apply: import a .md file, or every .md file in a folder (repeatable); an archive-format file is validated and rendered like a stack',
      '--out <rel>': 'apply: target path relative to the project (default STANDARDS.md)',
      '--apply': 'apply: write the file (the dry run exits 0, also when --apply would refuse)',
      '--force': 'apply: replace an edited or hand-written file, or one whose stacks or imports the new set drops (otherwise --apply exits 1), with a backup',
    },
  },
  help: {
    summary: 'Print this list, or one command\'s options',
    synopsis: 'help [<command>]   (also --help, -h, <command> --help)',
    options: {},
  },
};

export const USAGE = `usage: node tools/orc.mjs ${Object.keys(HELP).join('|')} [options]`;

export function globalHelp() {
  const width = Math.max(...Object.keys(HELP).map((c) => c.length));
  const lines = Object.entries(HELP).map(([c, h]) => `  ${c.padEnd(width)}  ${h.summary}`);
  return [USAGE, '', 'Commands:', ...lines, '', 'Commands that read this checkout take --repo <dir> (default: this one; help <command> says which); for standards it names the project instead.', 'node tools/orc.mjs help <command> lists its options. Reference: docs/cli.md'].join('\n');
}

export function commandHelp(cmd) {
  if (!Object.hasOwn(HELP, cmd)) return null;
  const h = HELP[cmd];
  const opts = Object.entries(h.options);
  const width = Math.max(0, ...opts.map(([o]) => o.length));
  const lines = [`usage: node tools/orc.mjs ${h.synopsis}`, '', h.summary];
  if (opts.length) lines.push('', 'Options:', ...opts.map(([o, d]) => `  ${o.padEnd(width)}  ${d}`));
  if (h.repo) lines.push('', '  --repo <dir>  the Orc-istration checkout to read (default: this one)');
  return lines.join('\n');
}
