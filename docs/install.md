# Install, update, restore and migrate

The full install steps for each tool, and the machine housekeeping around them. Moved here from the [README](../README.md), which keeps a short summary.

## Quick start

Requires Node 22 or later. No dependencies.

**Claude Code.** This repo is a standalone checkout that installs into each tool's home folder. Clone it anywhere (not inside `~/.claude`), then install from it:

```
git clone https://github.com/Co0pDawg/Orc-istration.git
cd Orc-istration
node tools/orc.mjs install --tool claude-code           # dry run: lists what it would write
node tools/orc.mjs install --tool claude-code --apply   # backs up anything it replaces
```

That writes the rulebook (`~/.claude/CLAUDE.md` and `AGENTS.md`), the roster and review-panel agents, the six workflow and three review-panel commands (`~/.claude/commands/`), the five routine skills (`board`, `brief`, `wrap-up`, `sprint`, `repo-standards`) and the `orc-permissions` skill (`~/.claude/skills/`) and the four hook scripts (`~/.claude/tools/`); `--home <dir>` overrides the target home. If `~/.orc/config.json` has no `board`, it warns that no board address is set; the loop runs without a board. `uninstall` with the same options takes out what it installed. Then open Claude Code in a project and give it a real task, such as a bug with a clear expected behaviour. The session becomes the orchestrator: it writes the marching orders, dispatches a builder, sends a refuter at the diff and reads the result itself before it reports done. Ask it to "use the build loop" if it starts to edit inline. The first build in a repo without a `STANDARDS.md` asks you which coding standards to adopt.

Optional, when you want them: the hooks including the [git guard](git-guard.md) (`node tools/orc.mjs hooks --home "$HOME"`), and a live board ([Orc-Dashboard](https://github.com/Co0pDawg/Orc-Dashboard)). For a timed build on a borrowed machine, install the sprint kit instead ([`docs/interview-machine.md`](interview-machine.md)). To keep several tools updated in one command, list them in `~/.orc/config.json` `activeTools` and run `node tools/orc.mjs sync --apply` (see [Shared state](shared-state.md)).

**Antigravity CLI.** From a clone of this repo:

```
node tools/orc.mjs check
node tools/orc.mjs install --tool antigravity                 # dry run
node tools/orc.mjs install --tool antigravity --apply --board http://localhost:8377/ --board-repo <path to Orc-Dashboard>
node tools/orc.mjs hooks --tool antigravity --home "$HOME" --apply                      # wires the git guard into hooks.json
agy models | node tools/orc.mjs models --tool antigravity --from-stdin --family helium  # the shipped defaults
agy models | node tools/orc.mjs models --tool antigravity --from-stdin --family neon    # or another family
```

Save the output as `models.local.json`. Without `--family`, it picks the first slugs whose name contains `flash` and ends in `-low`, `-medium` or `-high` (so a `flash-lite` slug matches). `agy models` listed no Flash slug on 2026-12-22, so pass `--family helium` for the shipped defaults. With `--family <name>`, it picks that family's first `-low`, `-medium` and `-high` slugs. A family listed in more than one generation is named with its version, for example `--family 4-neon`. To mix families across tiers or pick a model without all three tiers, edit the file's `headless` block by hand. The generated roles are main agents as well as subagents (`mainAgent: true`), so `agy agents` lists them and `dispatch --tool antigravity --role <name>` can select one. Then, in each project, run the standards setup in [`orchestration/standards.md`](../orchestration/standards.md); `install` prints this pointer too, and writes this clone's path into the rulebook as the setup checkout. The rest: [Install and Quick Start](https://github.com/Co0pDawg/Orc-istration/wiki/Install-And-Quick-Start).

## Versions and releases

Check the version of your checkout with `node tools/orc.mjs --version` (or `node tools/orc.mjs version`). Release notes live in [`CHANGELOG.md`](../CHANGELOG.md) and on [GitHub Releases](https://github.com/Co0pDawg/Orc-istration/releases).

To update an existing install, pull this checkout and re-apply:

```
git pull
node tools/orc.mjs sync --apply                # every active tool in ~/.orc/config.json
# or one tool:
node tools/orc.mjs install --tool <id> --apply
```

Versions follow Semantic Versioning: while the version is 0.x, a minor release may break a command, a `~/.orc/config.json` key or the installed layout, and a patch release never does.

## How the .gitignore works

It is a standard deny-list: `node_modules/`, `dist/`, `models.local.json`, `/board.local.md`, `CLAUDE.local.md`, `.env`, `.env.*`, `.orc/`, `orchestration/board/`, `orchestration/log/*` (except `orchestration/log/TEMPLATE.md`), `.claude/*` (except `.claude/skills/ship-prompts/`), `.agents/*` (except `.agents/skills/ship-prompts/`) and editor/OS noise stay ignored so build output, local overrides, secrets and private logs never get staged.

## Moving off a `~/.claude` checkout

Earlier versions of this repo were designed to be checked out as `~/.claude` itself. If yours is, do not `git pull` there: the pull would replace `CLAUDE.md` with a one-line import of the contributor `AGENTS.md`, delete `agents/*.md` and the review-panel commands, and swap the allow-list `.gitignore` for one that no longer hides your credentials, history, projects and settings from `git status`. Move in this order instead:

1. Clone this repo somewhere else (outside `~/.claude`).
2. Put this machine's board address in `~/.orc/config.json` under `board.url` (plus `board.repo` for a local board, as an absolute path: `~` is not expanded; suggested clone location: `.orc/board` under your home folder), and set `setupCheckout` there to the clone's path, or `install` refuses to write your home from it).
3. In `~/.claude`, copy aside anything you edited by hand first, then delete the files the old checkout tracked that `install` now writes and would otherwise refuse or keep: `CLAUDE.md`, `AGENTS.md`, `agents/*.md`, `commands/{pre-pr-review,review-verdict,calibration-report,start,grill,draft-pr,peer-review,create,fix-ci}.md`, `skills/{board,brief,wrap-up,sprint,repo-standards,orc-permissions}/`, `tools/guard.*`, `tools/board-reminder.*`.
4. From the clone, run `node tools/orc.mjs install --tool claude-code` and read the dry run, then add `--apply`. Note: `--force` replaces every hand-written or hand-copied file with a backup and records it in the manifest, so a later `uninstall` removes it.
5. Run `node tools/orc.mjs hooks --home <your home>`, replace the stale `.claude/tools/worklog` and `.claude/tools/peon` entries it reports, and re-register the timeline task from `<clone>/extras/worklog/` if one was registered.
6. Move existing cost logs and `anomalies.md` from `~/.claude/orchestration/log/` to `~/.orc/log/`, and delete `~/.claude/.git`, `~/.claude/.gitignore`, `~/.claude/.gitattributes` and `~/.claude/board.local.md`. `~/.claude` is then a plain folder that the clone installs into.
7. Run `node tools/orc.mjs doctor` to verify the setup.

`ORC_HOME` is no longer read: the generated skills and commands, the review panel and the procedures find the checkout through the rulebook's "Setup checkout (this machine)" line, else `setupCheckout` in `config.json` (under `ORC_DATA_DIR` when set, else under `~/.orc/`). You can unset it.

## Hand-copied skills and commands from before generation

`install` and `sync` now generate the routine skills and the workflow commands that were once copied by hand (the catalogue is `core/procedures.mjs`). A copy you made by hand, with no manifest entry and no generated marker, is kept: `install` reports it as `kept (hand-copied skill ...)` or `kept (hand-copied command ...)`, `status` reports it as `differs`, and `doctor` warns about it, until you delete it (or pass `--force`, which replaces it after a backup). The fourteen paths under `~/.claude/` are `skills/board/SKILL.md`, `skills/brief/SKILL.md`, `skills/wrap-up/SKILL.md`, `skills/sprint/SKILL.md`, `skills/repo-standards/SKILL.md`, `commands/start.md`, `commands/grill.md`, `commands/draft-pr.md`, `commands/peer-review.md`, `commands/create.md`, `commands/fix-ci.md`, `commands/pre-pr-review.md`, `commands/review-verdict.md` and `commands/calibration-report.md`. On a machine that already ran `install`, the three review commands (`pre-pr-review`, `review-verdict` and `calibration-report`) came from orc and are in its manifest, so `install` replaces them rather than keeping them; the same holds for the six workflow commands (`start`, `grill`, `draft-pr`, `peer-review`, `create` and `fix-ci`) when that install wrote them, and an older install left them as hand copies, which are kept. Delete the hand copies, then run `install --tool claude-code --apply` (or `sync --apply`). The sprint assets moved from `skills/sprint/` to `orchestration/sprint/`; the generated `sprint` skill reads them from the checkout, while an old hand-copied `sprint` skill points at a `skills/sprint/` folder that no longer exists until you delete it.

## Restore on a new machine

Clone this repo as a standalone checkout (anywhere outside `~/.claude`), optionally clone the board repo to `~/.orc/board` and put its address in `~/.orc/config.json` under `board.url` (with `board.repo` for a local board), then install into each tool's home folder:

```
git clone https://github.com/Co0pDawg/Orc-istration.git
cd Orc-istration
git clone https://github.com/Co0pDawg/Orc-Dashboard.git ~/.orc/board   # optional: local board
# write ~/.orc/config.json with board.url (and board.repo for a local board), activeTools and setupCheckout
node tools/orc.mjs install --tool claude-code --apply    # or: node tools/orc.mjs sync --apply
```

Do not copy `adapters/claude-code/settings.example.json` over `~/.claude/settings.json`: run `node tools/orc.mjs hooks --home <your home>` to see the hook entries it would add, then add `--apply` (it backs up `settings.json`, replaces `<you>` with your home and `<setup>` with this checkout, adds only missing hooks, and reports any stale `.claude\tools\worklog` or `.claude\tools\peon` entries under the same event to replace without duplicating them). Use `--node` for the board reminder and the git guard on Node, without PowerShell. The example's other keys (`model`, `permissions`, `enabledPlugins`, `effortLevel`, `env`, `modelSettings`, `autoUpdatesChannel`, `theme`, `agentPushNotifEnabled`) are optional preferences: copy any you want by hand.

## Not in the repo (reinstall or recreate)

- Plugins named in `adapters/claude-code/settings.example.json` (`enabledPlugins`): install them with `/plugin`. The example lists only the official marketplace. The third-party [ponytail](https://github.com/DietrichGebert/ponytail) plugin is optional: read it first, then add its marketplace yourself.
- Third-party skills and plugins are code that runs as you. Before installing one, read its `SKILL.md`, hooks and bundled scripts, and do not go by its ranking: in December 2026 JFrog found thousands of [malicious skills on skills.sh](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/), some at the top of its Hot list, that had the agent run a script which installs a Windows password stealer.
- peon-ping (sound alerts): install it into `hooks/peon-ping/` and keep only the `extras/peon/peon-hook.ps1` entries on PermissionRequest, Notification and Stop; delete the entries its installer adds. Turn every category off except `input.required` (a question or approval is waiting) and `task.complete` (the turn finished). Headless runs (`claude -p`, `orc dispatch`, `orc bench`) stay silent, and so does a turn that ends while subagents still run. Without peon-ping the wrapper does nothing.
- Credentials: log in again (`/login`, and `gh auth login` if used).
- Project memory (`projects/<project>/memory/`): see `docs/project-memory.md`.
- Scheduled tasks and their scripts: see `docs/ops-automation.md`; recreate Task Scheduler entries by hand.
- The worklog's 15-minute sync task: run `pwsh -NoProfile -File <setup>/extras/worklog/register-timeline-task.ps1` once, and set `ORC_ADO_SCRIPT` or `WORKLOG_ADO` to `tools/tracker/ado.ps1` (`extras/worklog/README.md`).
