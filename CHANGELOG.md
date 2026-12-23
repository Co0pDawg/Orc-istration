# Changelog

All notable changes to this project are documented here, in [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.
Versions follow [Semantic Versioning](https://semver.org/): while the version is 0.x, a minor release may break a command, a `~/.orc/config.json` key or the installed layout, and a patch release never does.

## [Unreleased]

### Fixed

- `metrics report` counted an agent once for every run report that held it, so overlapping capture windows of one session inflated the Agents table (68 code explorers shown where 41 existed). It now counts each agent once, keyed on session and agent id, from the fullest report, and says which figures still sum run reports (`review/metrics.md`).
- Antigravity headless runs default to `gemini-helium-low`, `-medium` and `-high`; `agy` no longer lists the `gemini-3.8-flash-*` slugs and refuses them. The docs pass `--family helium` to `orc models`, since the default Flash match finds nothing.
- `metrics report` prices Fable 5.2, Opus 5.6 and Sonnet 5.6, which it listed as unpriced, and halves the Sonnet 5.5 cache-read price to the listed $0.10 per million tokens.
- Routed roles were never dispatched to their tool from an orchestrator, because every instruction named the in-session agent; `brief lint`'s `next:` line now reads `routing` in `config.json` (using `--from <tool id>`, or `CLAUDECODE` in Claude Code) and names `orc dispatch` when another available tool comes first. The `/start` workflow and the `brief` skill follow that line. A `config.json` whose folder cannot be read is now an error, not "no config".
- `queue` usage-limit detection now also matches the `5-hour` limit message and the other plan-window and model names (`usage`, `daily`, `monthly`, `<n>-hour`, `<n>-day`, `Haiku`, `Fable`, alone or in pairs such as `Opus weekly`), so an unattended run stops and retries instead of marking the issue failed.
- `brief lint` no longer reads the `BOARD:` and `Worktree:` lines of a report carried inside a code fence as the brief's own, so a rework brief that carries the earlier report passes; `orchestration/brief.md` says to carry it as `> ` quoted lines or in a fence.

### Changed

- Cost-log format v2 (`orchestration/log/TEMPLATE.md`, `orchestration/README.md`): the per-dispatch table is mandatory and gains a `Card` column, the Result cell starts with a status word, and the Loop signal lines start with a number (`First-pass ACCEPT: <n> of <n> tasks` is new; `Escaped defects` lists who caught each one and why it was missed). Refuters write a card progress line that begins `verdict ACCEPT` or `verdict REWORK` (`orchestration/board.md`, `core/roles/refuter.md`), and `costlog` fills REWORK rounds and first-pass ACCEPTs from those lines instead of writing a TODO, adding a `Verdicts` column to its per-card table.
- Rulebook: a spec takes its constants and assumptions from the real system rather than from the preview, mock or fixture its tests use, and a refuter's brief names the surfaces beyond the diff (lifecycle, callers of a changed value, state that changes between read and apply).
- A pull request in a repo under your own GitHub account is marked ready for review once its CI and reviews have passed, so "ready" means it is your turn. PRs still open as drafts, and stay drafts in any other repo. Ready is never permission to merge: that still takes one of the two merge routes.
- Agents can merge pull requests again, by two routes (`orchestration/wrap-up.md` step 8): tests-and-docs changes through the opt-in `orc automerge`, and any other PR when the owner asks for it. The Claude Code example settings now prompt for `gh pr merge` and `gh api` merges instead of denying them, and deny only `gh pr merge --admin`.
- Codex High-tier roles run `gpt-6.3-astra` instead of `gpt-6.2-astra`.
- The Claude Code example settings and notes run the orchestrator on Opus 5.6 at medium effort, with subagents on Opus 5.6 at high effort and Sonnet 5.6 in place of 5.5. The example no longer enables the third-party ponytail plugin, its marketplace or its status line, and `docs/install.md` says to read a third-party skill or plugin before installing it.
- Rulebook rules state what to do rather than what not to do where that reads as clearly (one writer per file, migrations against a local database only, a builder round needs a must-fix beyond nits). The Claude Code notes drop their copy of the no-model-in-skills rule, which the rulebook already states.
- The rulebook follows the Dec 2026 Claude Code best-practices advice. Past-incident stories in `core/AGENTS.md` and the Claude Code notes move to `docs/rulebook-notes.md`, leaving each rule with a one-clause reason. The sprint-mode bullet now only points to `orchestration/sprint.md`. The anomaly log promotes a repeat to a deny rule, hook or CI check before a written rule. `docs/tools-and-limits.md` gains an "Enforcement in Claude Code" section with deny rules, the guard, a per-project Stop-hook example and auto-mode pointers.
- Redundant tests are now checked for: the builder extends an existing test before adding one (`core/roles/builder.md`), and the refuter (SHOULD-FIX) and the `pr-test-analyzer` lane (`suggestion:`) flag a new test that repeats another, only when they can name the overlapping test.
- Rulebook: an interface that several specs share is stated in one spec and referenced by the others, like a cross-cutting rule, so parallel builders code against one contract.
- README reworked to lead with the pitch, a timed sprint result and real catches. Its reference sections moved to `docs/`: `method.md`, `install.md`, `shared-state.md`, `git-guard.md`, `review-panel.md`, `workflows.md`, `tools-and-limits.md`, `repository-layout.md`, and the command table in `cli.md`. A sprint example is under `docs/examples/booking-form-sprint/`.
- Review calibration rules tightened: `silent-failure-hunter` no longer flags a call that cannot fail as written, or a swallowed or fallback failure that already reaches the caller as a failure (`review/lanes/silent-failure-hunter.md`, `core/roles/review-failure-explorer.md`), blanket-fix instructions record `(agent)` verdicts until the developer confirms each finding (`review/calibration.md`, `review/PROCEDURE.md`), and defects found after the review panel by a second reviewer, CI, a live run or a teammate are logged in the panel's `## Escaped defects` table (`review/calibration.md`, `orchestration/wrap-up.md`, `workflows/fix-ci.md`, `workflows/start.md`). Review procedure version 1.4.0.
- `check` prints each capped rulebook's headroom with every profile added (`over by <n>` when a profile does not fit) and warns when one fits by less than 600 bytes, since `install` adds the Board and setup lines.
- Procedure and tool-notes wording updated from cost and anomaly logs (`orchestration/brief.md`, `orchestration/wrap-up.md`, `workflows/draft-pr.md`, `adapters/claude-code.notes.md`, `CONTRIBUTING.md`).

### Added

- `stats` CLI command: run statistics across the projects you choose, from cost logs, a board export and the review panel's run logs and metrics, filtered by `--include`, `--exclude`, `--since` and `--until`. It reports dispatches by role and engine, refuter verdicts, loop signal with how many logs it could read, first-pass acceptance and REWORK rounds per task, panel leads, verification, escapes by who caught them and deduplicated panel agents; a line it cannot parse is counted as unparsed, never as zero.
- Sprint mode questions a finished brief before building ("Grill the brief": one round of at most 4 questions that would change the code) and walks you through the result once the core is done (`WALKTHROUGH.md`, with an optional check that you can explain it). Before, a given brief allowed one question, and nothing taught the user what was built. It also says at the start which model builds and which reviews, and names any routed tool it is not using.
- `sprint.reviewer` in `~/.orc/config.json` (`{ "tool", "model" }`): the tool and model that review in sprint mode, with the in-session refuter as the fallback.
- Sprint mode's polish ladder gains three rungs for spare time: mutation testing, contract or end-to-end testing, and the review panel when 30 minutes or more are left and you agree.
- `stack-check` CLI command to detect stacked pull requests whose base PR already merged or closed (stranded commits when the stacked one merged, a needed retarget when it is still open), and list open stacked PRs. Long-lived bases (`main`, `master`, `develop`, `release/*`, `hotfix/*`, `ORC_PROTECTED_BRANCHES`) are never treated as stacked bases.
- Opt-in `automerge` CLI command (`autoMerge` in `~/.orc/config.json`, off by default) that marks a draft pull request ready and merges it only for Light-tier (tests and docs only) diffs that are mergeable with green CI (at least one succeeded check) on HEAD inside the owner's trial limit, reserving a `pending` row under an exclusive lock before any GitHub write, re-checking after marking ready, and updating `~/.orc/log/automerge.md` to `merged` only when GitHub confirms the merge at that head.
- Claude Code plugin (`orc` in `plugins/orc/`, via `/plugin marketplace add Co0pDawg/Orc-istration` and `/plugin install orc@orc-istration`): self-contained plugin shipping `/orc:build-loop`, `/orc:pre-pr-review`, nine `orc:`-prefixed agents (`builder`, `refuter`, and the seven `review-*` roles) and the `review/` files without changing `~/.claude/CLAUDE.md` or existing agents, kept in sync by `golden` and `check`. Its `plugin.json` version follows `package.json`, and its agents leave out the live-board instructions (the plugin has no board).

## [0.1.0] - 2026-11-30

### Added

- Tool-neutral orchestration rulebook (`core/AGENTS.md`) and five core roles (`scout`, `researcher`, `builder`, `refuter`, `debugger`) built around the eleven-item marching orders and a bounded build-refute loop.
- Per-tool adapters generating native files for Claude Code, Antigravity CLI, Gemini CLI, Codex CLI, Cursor, GitHub Copilot CLI and OpenCode, with golden-file parity and size-cap checks (`build`, `check`, `golden`).
- Manifest-backed installer (`install`, `uninstall`, `status`, `sync`, `doctor`) with dry-run previews, backups on replace, hand-written file protection and live-install drift checks.
- Shared machine state in `~/.orc/` (`config.json` and `models.json`) for active tools, board defaults, executable overrides and role routing with fallback chains.
- Headless role dispatch (`dispatch`, plus `--via orca` for supervised builder workers), replay benchmarking (`bench`), unattended GitHub issue queue (`queue`) and method tooling (`brief`, `review-tier`, `pr-size`, `text-check`, `poll`, `gate`, `now`, `costlog`, `models`).
- Multi-lane pre-PR review panel (`review/` and six `review-*` roles) with verifier checks, regression corpus scoring (`corpus`), run-log calibration (`calibration`) and Claude Code transcript metrics (`metrics`).
- Portable workflows (`start`, `grill`, `draft-pr`, `peer-review`, `create`, `fix-ci`) and routine procedures (`board`, `brief`, `wrap-up`, `sprint`, `repo-standards`), generated as Claude Code skills/commands and Antigravity skills from `core/procedures.mjs`, plus `orc-permissions`.
- Project coding standards (`standards` CLI and cited archive across eleven stacks) that detect stacks and compose a project's `STANDARDS.md` with edit and drop protection.
- Timeboxed sprint mode (`orchestration/sprint.md`), its themed story-page report (`make-story.mjs`) and the temporary-machine sprint kit (`install --tool claude-code --sprint-kit`).
- PreToolUse git guard (`tools/guard.mjs`, `tools/guard.ps1`) and Claude Code board-reminder hook, wired and removed through `hooks` for Claude Code and Antigravity CLI.
- Versioning and release tooling (`--version`/`version`, `release` with `check`, `notes` and dry-run/apply cut, changelog checks in `check`, and the release workflow that tags and publishes each new version from `main`).

[Unreleased]: https://github.com/Co0pDawg/Orc-istration/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Co0pDawg/Orc-istration/releases/tag/v0.1.0
