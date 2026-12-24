# Repository layout

What each path in the repo is. Moved here from the [README](../README.md), which links here.

| Path | What it is |
|---|---|
| `AGENTS.md`, `CLAUDE.md` | Short contributor rules for developing this repo (`CLAUDE.md` imports `AGENTS.md`); not the product rulebook |
| `core/AGENTS.md` | The tool-neutral product rulebook (the source) |
| `core/roles/*.md` | The agent roles (the five core roles, `scout`, `researcher`, `builder`, `refuter` and `debugger`, and the seven `review-*` panel roles): tier, access, capabilities, body |
| `review/` | The review panel: `PROCEDURE.md`, the explorer contract, shared rules, lane selection, `lanes/*.md`, calibration, metrics and the regression corpus |
| `workflows/` | Tool-neutral workflows around the build loop: `start`, `grill`, `draft-pr`, `peer-review`, `create`, `fix-ci` |
| `templates/AGENTS.md` | Starting rulebook for a repo you work on, with its Project settings block (`docs/adopt-a-repo.md`) |
| `tools/tracker/` | `ado.ps1`, the Azure DevOps tracker helper (`docs/tracker-contract.md`), and its offline self-check |
| `profiles/*.md` | Optional rulebook additions (`--profile <name>`); `dotnet-azure-devops` holds the long rulebook's stack rules and general lessons |
| `models.json` | Tier to model, per tool; `~/.orc/models.json` overrides it for install, sync, status, dispatch, doctor and queue, then `models.local.json` (untracked) for those and build |
| `adapters/<tool>.mjs`, `.notes.md` | One adapter per tool: format, install paths, gaps, notes |
| `core/procedures.mjs` | The procedure catalogue: the five routines, six workflows and three review procedures the adapters generate as Claude Code skills and commands and Antigravity skills; add a procedure here |
| `adapters/claude-code/` | Claude-only static assets: `plugin-icon.png` (the plugin icon `golden` copies into `plugins/orc/`), `skills/orc-permissions/` (installed by `install --tool claude-code` and `sync`), plus `settings.example.json` (hooks, plugins, `permissions.deny`, `permissions.ask` and `env` model pins) and `hooks.node.example.json` (`hooks --node`) |
| `.claude-plugin/marketplace.json`, `plugins/orc/` | Generated Claude Code plugin `orc` (`marketplace.json`, plus self-contained `plugins/orc/` with `.claude-plugin/plugin.json`, `README.md`, `LICENSE`, nine `agents/*.md`, `skills/{build-loop,pre-pr-review}/SKILL.md` and a generated copy of `review/`), written by `node tools/orc.mjs golden` and checked by `check` |
| `tools/orc.mjs`, `tools/lib/` | Generator and installer: `build`, `check`, `sync`, `golden`, `install`, `uninstall`, `status`, `models`; method tooling: `brief`, `review-tier`, `automerge`, `stack-check`, `pr-size`, `text-check`, `poll`, `gate`, `now`, `costlog`, `dispatch`, `doctor`, `version`, `release`, `bench`, `queue`, `hooks`, `standards`; review panel: `calibration`, `corpus`, `metrics`; run statistics: `stats`; `help` |
| `tests/` | `npm test`: golden files per tool (`node tools/orc.mjs golden` regenerates them; `check` compares against them), install, check, plugin (`tests/plugin.test.mjs`), tooling, standards and review-panel tool tests, the `bench` tests (`tests/bench.test.mjs`, over the replay cases in `tests/fixtures/bench/`) and the `queue` tests (`tests/queue.test.mjs`), and the sprint tests (theme tokens and contrast, the theme picker, `sprint-log.mjs`, `make-story.mjs` and the story page) |
| `CONTRIBUTING.md` | How to change this repo: sources vs generated files, the edit loop, traps |
| `LICENSE` | MIT |
| `STANDARDS.md` | This repo's own coding standards (TypeScript/JavaScript and PowerShell), composed by `standards apply` |
| `CODEOWNERS` | Every change needs the owner's review |
| `docs/cli.md` | The full command reference |
| `docs/interview-machine.md`, `docs/example-prompts.md` | Installing and removing the sprint kit on a borrowed machine, and example prompts including its starter prompt and the Codex practice exercise |
| `orchestration/README.md`, `orchestration/log/TEMPLATE.md` | Cost-log format and review questions; the anomaly log and its promotion table; the cost-log template (the logs themselves stay untracked) |
| `standards/`, `orchestration/standards.md` | The coding-standards archive (format in `standards/README.md`) and the tool-neutral setup procedure (the generated `repo-standards` skill) |
| `orchestration/sprint.md`, `orchestration/sprint/` | Sprint mode: a timeboxed build (default 45 minutes) that waives the full board protocol, standards setup, review panel (unless there is time to spare) and cost log for one task (the generated `sprint` skill), and its assets: the sprint logger (`sprint-log.mjs`, which records local sprint files and mirrors to the local board), the bug-hunt procedure for existing code (`bug-hunt.md`), the optional story-page template with its `make-story.mjs` filler, and the shared theme |
| `orchestration/board.md`, `orchestration/brief.md`, `orchestration/wrap-up.md` | Tool-neutral procedures for the routine steps of an orchestrated task: board writes, marching orders, and the finish (the generated `board`, `brief` and `wrap-up` skills) |
| `orchestration/change-report.md`, `orchestration/change-report.mjs` | The change report every code-changing task ends with (contract, risk ratings, when to write it), and the script that checks one against its commit, prints it for the chat or a pull request and writes it to the local board |
| `.claude/skills/ship-prompts/`, `.agents/skills/ship-prompts/` | Project skill for contributors (Claude Code and Antigravity): regenerate, test and ship a change to this repo |
| `docs/` | The reference pages moved from the README (the method, install, shared state, the git guard, the review panel, workflows, tools and limits, this layout) and a sprint example under `docs/examples/`; rulebook incident notes; the tracker contract and how to adopt a repo; outlines for unattended runs and project memory |
| `tools/board-reminder.ps1`, `tools/board-reminder.mjs` | Claude Code hook: board reminder (PowerShell or Node, installed to `~/.claude/tools/`); on only when the installed `~/.claude/CLAUDE.md` has a Board line, so it never disagrees with the rulebook |
| `tools/guard.ps1`, `tools/guard.mjs` | Git guard hook: Claude Code (PowerShell or Node, installed to `~/.claude/tools/`) and Antigravity CLI (Node `guard.mjs`, installed to `~/.gemini/tools/`; see [The git guard](git-guard.md)) |
| `extras/peon/` | Optional Windows-only Claude Code hook: sound alert while input is pending and when a turn finishes (runs from this checkout) |
| `extras/worklog/` | A Windows-only example of time tracking on the hooks (one ticket format, Azure DevOps; runs from this checkout); not part of the method |
| `.github/workflows/`, `.github/pull_request_template.md` | CI: `test.yml` (tests, `check` and released-changelog check on Ubuntu and Windows) and `release.yml` (tags and publishes each new version from `main`); the PR template with its Docs checklist |
