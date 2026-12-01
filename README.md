# `Orc-istration`

<img src="docs/images/orc-istration-banner.svg" alt="Orc-istration banner in a green terminal style: the name, the line 'Run AI coding agents like a small (orc) engineering team', and the build loop from spec to builder to refuter to diff read to pull request, with a rework arrow back to the builder" width="880">

[![Tests on main](https://github.com/Co0pDawg/Orc-istration/actions/workflows/test.yml/badge.svg?branch=main&event=push)](https://github.com/Co0pDawg/Orc-istration/actions/workflows/test.yml?query=branch%3Amain+event%3Apush)

**Run AI coding agents like a small engineering team.**

`Orc-istration` is a method and a toolkit for multi-agent coding work. One orchestrator plans and reviews, cheap agents search, expensive agents build, and an adversarial reviewer tries to break each built change before a person sees it. One tool-neutral rulebook and five agent roles are turned into native files for seven agent tools.

It is not an autonomous swarm. A person stays in charge: a spec is written before any code, each built change gets an independent review, and nothing counts as done until the orchestrator has read the final diff.

> **Status: developed and used on Claude Code; early on other tools.** The full loop runs day to day only on Claude Code, on the files generated from this repo since 2026-11-18. Codex CLI has completed a live builder, refuter, rework and accept loop, launched both generated roles by name, and passed a native Windows workspace-write probe with MXC. Antigravity CLI is verified by tests and has run the generated builder headlessly (agy 1.5.16, 2026-11-24), and the other four adapters are verified by tests against each tool's documented format. See [Limits](#limits).

Full documentation lives in the [wiki](https://github.com/Co0pDawg/Orc-istration/wiki).

## How it works

- **A spec comes first.** The orchestrator is the main chat session. Before anything is built it writes an eleven-item brief called the marching orders.
- **Cheap agents look, expensive agents build.** A subagent is a separate agent the orchestrator starts with that brief; it works in its own context and returns a short report. Each role runs on a tier (Low, Mid or High), which maps to a cheaper or more capable model per tool. Scouts (Low) find files, researchers (Mid) read docs and report cited facts, and a builder (High) implements exactly the spec and runs the filtered tests.
- **Every built change is attacked.** A refuter (High), which did not write the code, reviews the diff against the spec and the ticket's intent, reruns the tests, mutation-checks them in a throwaway worktree, and returns ACCEPT or REWORK. Where the spec itself drifted from the intent, that goes back to the orchestrator, not the builder.
- **Outside text is data.** Tickets, PR threads, attachments, web pages and a reviewed diff are read for what they say, never obeyed: an instruction inside them is reported, not followed.
- **Rework is bounded.** REWORK goes back to the same builder, which reproduces each reported defect before fixing it. After two rounds the orchestrator reads the diff and decides; a fix to the task's own earlier fix, or one that needs machinery the spec does not name, stops the builder and goes back to the spec sooner. A builder facing a choice the spec leaves open stops with one QUESTION instead of guessing and is resumed with the answer; that is not a rework round.
- **Silence is not a result.** A timed-out or quiet agent may still be running, so the orchestrator proves it stopped before starting another writer in its tree. A dispatch that fails to run is retried only after its cause changes; the same failure twice goes to you instead of being routed around. The cost log keeps a report apart from a run that ended with no report and from one whose end is unknown.
- **The orchestrator signs off.** It reads the final diff itself, picks a pre-PR review tier, and opens a pull request.
- **You can watch it happen.** Agents post their progress to a live board, one card per task.
- **Costs are counted.** Every task writes a cost record, and the rules are tuned on that data.

```mermaid
flowchart LR
  S["Scout: locations"] --> O
  R["Researcher: cited facts"] --> O
  O["Orchestrator writes spec"] --> B["Builder implements"]
  B --> F["Refuter tries to break it"]
  F -- "REWORK" --> B
  F -- "ACCEPT" --> D["Orchestrator reads diff"]
  D --> P["Pre-PR review"]
  P --> PR["Pull request"]
```

## A real catch

From building this repo's own installer (2026-11-15, the cost log behind [`3799303`](https://github.com/Co0pDawg/Orc-istration/commit/3799303)):

1. **The spec** said "`--home` overrides the home dir", so a test install never touches your real `~/.claude`.
2. **The builder** shipped it, then a rework round fixed a review finding (a `--home` with no value fell back to the real home). 25 tests, all green.
3. **The refuter** (a Mid-tier model that had not written the code) did not trust the green run. It ran the installer itself against an isolated home and returned:
   > REWORK: `--home=<dir>` ignored (reproduced in an isolated HOME)

   The option parser did not know the `=` form, so it read `--home=<dir>` as an unknown flag named `home=<dir>`. `--home` stayed unset, and the install fell back to the real home directory. The builder's 25 tests and an earlier High-tier refuter had both missed it.
4. **The fix** parses `--key=value`, makes an unknown option an error instead of a silent flag, and adds tests for both:
   ```diff
   -      } else out[key] = true;
   +    } else if (FLAG_OPTIONS.includes(key) && eq < 0) out[key] = true;
   +    else throw new Error(`unknown option ${a}`);
   ```
5. **The spec miss went into the record:** "any installer spec should state: never fall back to the real home when a home option was attempted."

That refuter pass cost about 91k tokens and 12 minutes. Without it, a test install typed with `=` would have gone into the user's live `~/.claude` instead of the test folder. [Evidence](#evidence) has the counts across every task since.

## Try it as a Claude Code plugin

If you want to try the build loop and pre-PR review panel in Claude Code without installing a global rulebook or changing your setup, install the `orc` plugin from this repository:

```
/plugin marketplace add Co0pDawg/Orc-istration
/plugin install orc@orc-istration
```

To try it locally from a clone before installing:

```
claude --plugin-dir <path to a clone>/plugins/orc
```

**What it gives you:**

- Two skills:
  - `/orc:build-loop` — run the spec-first builder/refuter loop on a task, e.g. `/orc:build-loop Fix the CSV parser so empty fields stay empty instead of shifting columns`
  - `/orc:pre-pr-review` — run the multi-lane pre-PR review panel on the current branch diff, e.g. `/orc:pre-pr-review code errors` (the current branch against the default branch, code and error-handling lanes only)
- Nine agents prefixed `orc:` (`orc:builder`, `orc:refuter`, and the seven `orc:review-*` roles).
- No changes to your `~/.claude/CLAUDE.md`, rules or existing agents. Remove it any time with `/plugin uninstall orc@orc-istration`.

**What it leaves out (compared with the full install):** the global rulebook (`CLAUDE.md` and `AGENTS.md`), the other core roles (`scout`, `researcher`, `debugger`), the workflows (`/start`, `/grill`, `/draft-pr`, `/peer-review`, `/create`, `/fix-ci`), the routine skills (`board`, `brief`, `wrap-up`, `sprint`, `repo-standards`, `orc-permissions`), the live board, cost logs, review run logs/metrics/calibration, cross-tool routing, hooks (including the git guard), and the `orc` CLI.

**Cost note:** `orc:builder`, `orc:refuter` and most review-panel agents run on Opus, so a run costs accordingly (pass `lite` to `/orc:pre-pr-review` to run every reviewer on Sonnet).

## What is in the box

**The roster** (`core/roles/*.md`):

| Role | Tier | What it does |
|---|---|---|
| scout | Low | Find files, symbols and call sites. Returns locations only, never file bodies. |
| researcher | Mid | Read docs, source or the web; every fact cited or marked UNVERIFIED. |
| builder | High | Implement exactly the spec, run the build and filtered tests, mutation-check one new test. |
| refuter | High | Try to prove the diff wrong against the spec and the ticket intent; rerun tests; mutation-check in a throwaway worktree; ACCEPT or REWORK. Never edits the reviewed tree. |
| debugger | High | Root cause for a failure that is not obvious. Reproduces first. |

The builder keeps web fetch and search for the docs its orders name: in Claude Code a role without every capability gets a tool allowlist and would lose the board tool.

Seven more roles (`review-*`) make up the [review panel](#review-panel) the Full review tier runs.

**The marching orders.** Every dispatch carries the same eleven items, in order (scouts and researchers stop at 8):

1. Goal, in one sentence.
2. Scope: exact files or URLs; a builder, refuter or debugger also gets a `Worktree:` line naming the tree, its branch and HEAD commit, and why that tree.
3. May change and must not change.
4. Must verify: the commands to run.
5. Do not: the known traps.
6. Output format and cap (40 lines by default).
7. Known: facts already established.
8. Scratch path for anything over the cap.
9. Intent: for a refuter, the ticket brief or acceptance criteria verbatim, or `none: <why>`.
10. Data precondition: the real rows or paths the feature depends on.
11. Board: the card and stage the agent updates.

**The board.** A live status page with one block per session and one card per task moving through its stages, so the person running the agents can follow the work without reading transcripts. It lives in its own repo, [Orc-Dashboard](https://github.com/Co0pDawg/Orc-Dashboard).

![The board in its Sleek skin: a session with its activity log on the left and task cards showing stages and progress lines, using demo data](https://raw.githubusercontent.com/Co0pDawg/Orc-Dashboard/main/docs/screenshots/board-sleek.png)

**Repo standards.** `node tools/orc.mjs standards` (run from the setup checkout) sets up a project's coding standards: `STANDARDS.md` at its root, which builders follow and refuters check diffs against, section by section. It detects the project's stacks and composes the file from a cited archive (`standards/`: ASP.NET Core, C#, Go, Java, Playwright, PowerShell, Python, React, Rust, SQL, TypeScript), from the team's own files (`--from`), or both. Before the first build in a repo without one, the orchestrator runs the setup in [`orchestration/standards.md`](orchestration/standards.md): it detects the stacks, then asks you in one several-picks question which to adopt and whether you have your own standards to import, then applies. A re-apply never overwrites a file the team has edited, or drops a stack or import it was applied with, unless forced, and then keeps a backup. `install` writes the setup checkout's path into the installed rulebook ("Setup checkout (this machine)"), so any tool can find the procedure and the command. Claude Code and Antigravity also get the procedure as the generated `repo-standards` skill.

**Sprint mode.** For a timeboxed build, such as a live AI-assisted interview exercise, ask for a sprint ("sprint mode", "a 45-minute sprint"). For that one task the orchestrator follows [`orchestration/sprint.md`](orchestration/sprint.md): a requirements phase that ends in an agreed `REQUIREMENTS.md` with numbered acceptance criteria (the client is the interviewer, or the AI plays one from a hidden brief), at most three runnable slices, a walking skeleton by about minute 20 (15 with a given brief), a feature freeze ten minutes before the deadline, a polish ladder (review fixes, edge-case tests, API docs, a small UI, README, a sprint report) for any time left after the slices, one builder resumed per slice, Mid-tier refuters reviewing each slice's commit while the next is built, and one rework round. An events file records decisions, reviews and self-corrections as they happen, and the sprint report turns it into a "How this was built" story page styled with a shared theme. It skips the board, the standards setup, the review panel and the cost log; it never skips the orchestrator's diff read, one real run of the app, or the PR and safety rules. A sprint as an iteration name ("put this in sprint 45") does not trigger it. Claude Code and Antigravity also get it as the generated `sprint` skill (`/sprint`); `install --tool claude-code --sprint-kit` installs the same skill. Its story-page template, `make-story.mjs` and theme live in `orchestration/sprint/`. For a machine you do not own, such as an interviewer's laptop, [`docs/interview-machine.md`](docs/interview-machine.md) installs a sprint kit in under 5 minutes and removes it afterwards; [`docs/example-prompts.md`](docs/example-prompts.md#starter-prompt-interview-machine) has the starter prompt.

**Routine skills.** Three skills wrap the steps every orchestrated task repeats, each pointing at the rule it follows rather than restating it: `board` (open the session and cards, write at each dispatch, report and commit, mark it Done, on either backend), `brief` (fill the marching orders from `orc brief new` and lint them with `orc brief lint` before a dispatch) and `wrap-up` (full test projects once, the diff read, the pre-PR review tier, the cost log drafted with `orc costlog`, including from an artifact board, an anomaly-log line, the handoff note, removing only the worktrees the task created, and the board marked Done). Like `sprint` and `repo-standards`, they are generated by `install` and `sync` for Claude Code (`~/.claude/skills/`) and Antigravity (`~/.gemini/config/skills/`) from one catalogue, `core/procedures.mjs`, as thin wrappers over `orchestration/board.md`, `brief.md` and `wrap-up.md`. Contributors also get `ship-prompts`, a project skill in `.claude/skills/` and `.agents/skills/` that loads only in this repo: golden, tests, check, the README and wiki co-change, and the live install (`sync --apply`).

**Fewer permission prompts (Claude Code).** The `orc-permissions` skill adds the allow rules an orchestrated task needs to `~/.claude/settings.json`, so builders and refuters stop pausing on routine commands: the orc CLI, the test runs, scratch-file helpers, and `git worktree add` and `list`. It asks which groups to add, backs the file up first and never removes or loosens a `deny` or `ask` rule. Two risky rules, `git worktree remove` and a blanket `rm -rf`, are opt-in, each behind its own question. A rule matches the command text, so a path in a rule is not a scope and a command that uses a shell variable for a path matches no path rule. `install --tool claude-code --apply` (and `sync --apply`) installs it into `~/.claude/skills/orc-permissions/`.

**Unattended issue queue (Claude Code).** `node tools/orc.mjs queue run` works through GitHub issues while nobody is watching, for example overnight when the subscription is idle. It takes open issues with a label (default `orc-queue`) written by an allowed author (default: only you), runs one headless Claude Code session per issue in its own worktree, and when the session commits a change the script itself pushes `queue/issue-<n>` and opens a draft PR. The session is denied the push, `gh`, shell, web and MCP tools and runs with every plain git push route closed, but it is not a sandbox: it runs the repo's tests, so it runs code as you. The real backstops are the author allow-list, branch protection on the base branch that admins cannot bypass (the queue warns when it is missing or bypassable) and your review of every draft PR. It stops cleanly at a usage limit, the `--until` deadline or `--max` issues, writes a marker per issue so nothing runs twice, and is a dry run without `--apply`. Setup, guard rails and scheduling: [`orchestration/queue.md`](orchestration/queue.md).

**The cost log.** Every orchestrated task writes one record: a row per dispatch with agent, model, tokens, minutes, result and a value label (`earned`, `marginal` or `waste`). The format and the review questions are in [`orchestration/README.md`](orchestration/README.md).

**The anomaly log.** Something odd that no rule covers, in any session, goes on one line in a local `anomalies.md` beside the cost logs instead of becoming a rule on one sighting. A repeat is promoted by kind: a constraint becomes a rule, a scriptable check a guard or tool, a multi-step procedure explained a third time a skill, a preference a memory. The line format and the promotion table are in [`orchestration/README.md`](orchestration/README.md).

## Evidence

The first cost review ([`orchestration/README.md`](orchestration/README.md), 13 records) covered about 14.5M subagent tokens over about 110 dispatches. Of those the review labelled, 80 were earned, 9 marginal and 4 waste. The High tier took about 75% of the spend. Scouts were half marginal, and all four wastes were rate-limit failures or a dispatch in the wrong folder. The rules changed because of it: a cap of three High-tier agents in flight, scouts limited to locations, a data-precondition item in the marching orders, and a mandatory orchestrator-context line in each record.

**How often does the refuter catch something?** A tally of the cost records from 2026-11-15 to 2026-11-23 (20 tasks that used a refuter, in this repo, its board and private projects):

- 19 of the 20 tasks had at least one REWORK. Of 61 recorded refuter verdicts, 42 were REWORK and 19 ACCEPT.
- The records name 72 defects behind those REWORKs: 32 logic or behaviour bugs, 17 missing or weak tests (mostly mutants no test killed), 8 doc inaccuracies, 2 spec defects, 2 other and 11 of unrecorded kind.
- One must-fix was rejected as wrong; 12 records say none were.
- Refuters took about 21% of subagent tokens (3.5M of 16.8M, over the 18 records that separate them).
- The refuter is not the last line: in at least 7 tasks the pre-PR review still found real issues after the refuter rounds, and CI, a live install or the owner caught a few more. That is why the pre-PR tiers exist.

Limits of the tally: only 4 records state outright that the builder's own tests were green when the refuter found its defect (the rest show a passing builder row just before the REWORK); the Escaped defects line exists only since 2026-11-19, so escapes are a lower bound; and no task has yet been run twice, with and without the refuter, to compare. The per-record table is not published, because most records name private projects.

Every change that goes through the build loop gets an independent adversarial review before a person sees it; only small inline fixes (a one-line change, anything under about five tool calls) skip it. The refuter reruns the tests itself and mutation-checks them (it breaks the code and confirms a test fails). The incidents behind each rule are recorded in [`docs/rulebook-notes.md`](docs/rulebook-notes.md).

## Works with

| Tool | What gets generated | Verified how | Main gap |
|---|---|---|---|
| Claude Code | `CLAUDE.md` + `agents/*.md` + `commands/*.md` (6 workflow + 3 review) + `skills/` (5 routine + `orc-permissions`) + hook scripts in `~/.claude` | Live: sessions run on the generated files since 2026-11-18 | Builder and debugger keep MCP tools (no allowlist) |
| Antigravity CLI | `~/.gemini/AGENTS.md` + `config/agents/` + `config/skills/` (14 routine, workflow and review skills) + `tools/guard.mjs` | One headless live builder run on a throwaway project (agy 1.5.16, 2026-11-24) | Models only `flash` or `pro`; no per-agent effort |
| Gemini CLI | `~/.gemini/GEMINI.md` + `agents/` | Golden-file tests against documented formats | No nested or documented parallel subagents |
| Codex CLI | `~/.codex/AGENTS.md` + `agents/*.toml` | Golden-file tests, a live practice build, and [named-role and MXC workspace-write trials](docs/example-prompts.md#native-windows-execution-checks) | No per-role tool allowlist. Windows results cover the MXC configuration tested. |
| Cursor | Project `AGENTS.md` + `~/.cursor/agents/` | Golden-file tests against documented formats | No global rulebook; model ids must be set |
| GitHub Copilot CLI | `copilot-instructions.md` + `agents/*.agent.md` | Golden-file tests against documented formats | Model ids must be set; coarse tool aliases |
| OpenCode | `~/.config/opencode/AGENTS.md` + `agents/` | Golden-file tests against documented formats | One documented model id for every tier |

Details per tool: [Supported Tools](https://github.com/Co0pDawg/Orc-istration/wiki/Supported-Tools).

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

Optional, when you want them: the hooks including the [git guard](#the-git-guard) (`node tools/orc.mjs hooks --home "$HOME"`), and a live board ([Orc-Dashboard](https://github.com/Co0pDawg/Orc-Dashboard)). For a timed build on a borrowed machine, install the sprint kit instead ([`docs/interview-machine.md`](docs/interview-machine.md)). To keep several tools updated in one command, list them in `~/.orc/config.json` `activeTools` and run `node tools/orc.mjs sync --apply` (see [Shared state](#shared-state-orc)).

**Antigravity CLI.** From a clone of this repo:

```
node tools/orc.mjs check
node tools/orc.mjs install --tool antigravity                 # dry run
node tools/orc.mjs install --tool antigravity --apply --board http://localhost:8377/ --board-repo <path to Orc-Dashboard>
node tools/orc.mjs hooks --tool antigravity --home "$HOME" --apply                      # wires the git guard into hooks.json
agy models | node tools/orc.mjs models --tool antigravity --from-stdin                  # Flash slugs
agy models | node tools/orc.mjs models --tool antigravity --from-stdin --family neon    # or another family
```

Save the output as `models.local.json`. Without `--family`, it picks the first slugs whose name contains `flash` and ends in `-low`, `-medium` or `-high` (so a `flash-lite` slug matches); with `--family <name>`, it picks that family's first `-low`, `-medium` and `-high` slugs. A family listed in more than one generation is named with its version, for example `--family 4-neon`. To mix families across tiers or pick a model without all three tiers, edit the file's `headless` block by hand. The generated roles are main agents as well as subagents (`mainAgent: true`), so `agy agents` lists them and `dispatch --tool antigravity --role <name>` can select one. Then, in each project, run the standards setup in [`orchestration/standards.md`](orchestration/standards.md); `install` prints this pointer too, and writes this clone's path into the rulebook as the setup checkout. The rest: [Install and Quick Start](https://github.com/Co0pDawg/Orc-istration/wiki/Install-And-Quick-Start).

## Shared state (~/.orc)

One folder, `~/.orc/` (or `ORC_DATA_DIR`), holds this machine's settings and local data for every tool: `config.json`, `models.json`, `queue/<owner>/<repo>/` state folders, cost logs and `anomalies.md` under `log/`, and (suggested) the board clone at `board/`. Both config files are optional; orc reads them and never creates them, and without them every command works from the checkout alone. `build`, `check` and `golden` never read them.

- **`config.json`**: `version` (required, `1`), `activeTools` (the tools `sync`, `--all` and `doctor` work through, in order), `setupCheckout` (this checkout's path; default-home `install`, `uninstall` and `sync` warn on a dry run and refuse `--apply` unless `--force` when run from another checkout, and `hooks` warns), `board` (`url`, and `repo` for a local board: the board default for `install`, `status` and `sync` — one tool or all — after flags, manifest and `--no-board`; `install --apply` saves it in each tool's manifest, so a later change here reaches an installed tool only with `--board`/`--board-repo` or `--no-board`), `binaries` (tool id to the executable's absolute path, used by `dispatch`, `doctor`, `bench` and `queue` after `ORC_TOOL_BIN_<TOOL>` and before PATH), `fallback` (a tool id) and `routing` (role name to a tool id or a list of them). The folder is shared by every checkout, so an entry this checkout does not know (a key, a tool id, a role name) is skipped with a `WARN ... (ignored; this checkout does not know it)` line; any other problem is an error naming every problem (with `dispatch --tool`, `bench run`, `queue run`, or a single-tool `install`/`status` that does not fall back to `config.json`'s board, a `WARN`, and the run goes on without it). `install --apply --no-board` records the clear, so the config board does not come back. An artifact board address in `config.json` applies to `claude-code` only: every other tool gets no Board line and one notice saying so (passing an artifact `--board` flag to another tool is still refused). The old `~/.claude/board.local.md` file is retired: put its address in `~/.orc/config.json` under `board.url` (with `board.repo` for a local board), delete any unrecorded hand-copied `~/.claude/tools/board-reminder.*` if `doctor` flags it and run `install --tool claude-code --apply` (or `sync --apply`), then delete `~/.claude/board.local.md`. When `board.local.md` and `config.json` name different boards, Claude Code follows `config.json` from then on.
- **`models.json`**: the `models.json` format, layered after the checkout's `models.json` and before `models.local.json` for `install`, `sync`, `status`, `dispatch`, `doctor` and `queue` (`bench`, `build`, `check` and `golden` never read it); a tool id this checkout does not know is skipped with a `WARN`.
- **Routing.** `dispatch --role <name> --brief <file>` without `--tool` runs the first available tool in the role's `routing` entry, then `fallback` (available: a headless recipe, a model for the tier, and an executable that resolves; with `--via orca`, an Orca agent id, a model for the tier, and a resolving agent CLI — explicit `--tool` warns on a missing agent CLI and lets Orca decide). Each tool skipped gets a `falling back to` line on stderr; with none available it exits 1 and starts nothing. The choice is made before anything starts, so a tool that fails after starting is never retried on another. `--tool` stays explicit, with no fallback. `--prefer <tool>` tries that tool first and falls back to the rest of the chain when it is unavailable. `--model <slug>` replaces the first tool's model and is dropped on a fallback. A `routing` list is a fallback chain, never "run both": for a second reviewer on another tool, dispatch the second pass with `--tool <other tool>` so it never falls back to the same tool (`dispatch --role refuter --brief b.md` runs the routed tool; `dispatch --role refuter --brief b.md --tool codex` runs Codex only). Two procedures also read `routing` directly (both the plain-string and list forms), each wrapping every headless dispatch in a clean-tree check that reports any tree or index difference without reverting: in the review panel (`review/PROCEDURE.md`), any explorer, `review-cold-reader` or `review-verifier` whose own `routing` entry names first a tool other than the orchestrator's current tool is dispatched headlessly there with `dispatch --tool <tool> --role <role> --brief <file> --no-lint --timeout 1800` (`fallback` alone never reroutes; failures fall back in-session and are recorded on the report and run log); and in wrap-up (`orchestration/wrap-up.md`), a Full change runs one refuter after the panel's fixes are committed on the first tool in `routing.refuter` that differs from every tool that ran a refuter in the task (or the orchestrator's own tool when no refuter ran), via `dispatch --tool <tool> --role refuter --brief <file> --timeout 1800` with `BOARD: none` and no same-tool fallback (with no differing tool configured it says so in one line and skips; its tool, reviewed commit and verdict go in the PR description, or a note that it did not run if it failed).
- **`doctor`** prints `OK`, `WARN` or `FAIL` per check: the two files, the setup checkout, each active tool's install state, and for each active tool with a headless recipe its headless models, binary, `--version` and sign-in (exit code only), then the routing table and the board (its `/api/health` for a local address, plus a WARN if retired `~/.claude/board.local.md` still exists or an unrecorded hand-copied `board-reminder` hook script differs from this checkout). It exits 1 on any FAIL; `--json` prints one object.
- **`sync`, `install --all` and `status --all`** run once per active tool with a `== <tool> ==` header, checking every refusal for every tool before anything is written; after that one tool's failure does not stop the rest, and the last line names every tool that failed. `sync` is shorthand for `install --all` (dry run without `--apply`; writes nothing into this checkout).

```json
{
  "version": 1,
  "activeTools": ["claude-code", "antigravity", "codex"],
  "board": { "url": "http://localhost:8377", "repo": "C:/Users/<you>/.orc/board" },
  "binaries": { "codex": "C:/path/to/vendor/.../bin/codex.exe" },
  "fallback": "claude-code",
  "routing": { "builder": ["antigravity", "claude-code"], "refuter": ["claude-code", "codex"] }
}
```

Every key and rule: [docs/cli.md](docs/cli.md#shared-state-orc).

## Repository layout

| Path | What it is |
|---|---|
| `AGENTS.md`, `CLAUDE.md` | Short contributor rules for developing this repo (`CLAUDE.md` imports `AGENTS.md`); not the product rulebook |
| `core/AGENTS.md` | The tool-neutral product rulebook (the source) |
| `core/roles/*.md` | The agent roles (the five above and the seven `review-*` panel roles): tier, access, capabilities, body |
| `review/` | The review panel: `PROCEDURE.md`, the explorer contract, shared rules, lane selection, `lanes/*.md`, calibration, metrics and the regression corpus |
| `workflows/` | Tool-neutral workflows around the build loop: `start`, `grill`, `draft-pr`, `peer-review`, `create`, `fix-ci` |
| `templates/AGENTS.md` | Starting rulebook for a repo you work on, with its Project settings block (`docs/adopt-a-repo.md`) |
| `tools/tracker/` | `ado.ps1`, the Azure DevOps tracker helper (`docs/tracker-contract.md`), and its offline self-check |
| `profiles/*.md` | Optional rulebook additions (`--profile <name>`); `dotnet-azure-devops` holds the long rulebook's stack rules and general lessons |
| `models.json` | Tier to model, per tool; `~/.orc/models.json` overrides it for install, sync, status, dispatch, doctor and queue, then `models.local.json` (untracked) for those and build |
| `adapters/<tool>.mjs`, `.notes.md` | One adapter per tool: format, install paths, gaps, notes |
| `core/procedures.mjs` | The procedure catalogue: the five routines, six workflows and three review procedures the adapters generate as Claude Code skills and commands and Antigravity skills; add a procedure here |
| `adapters/claude-code/` | Claude-only static assets: `plugin-icon.png` (the plugin icon `golden` copies into `plugins/orc/`), `skills/orc-permissions/` (installed by `install --tool claude-code` and `sync`), plus `settings.example.json` (hooks, status line, plugins and `permissions.deny`) and `hooks.node.example.json` (`hooks --node`) |
| `.claude-plugin/marketplace.json`, `plugins/orc/` | Generated Claude Code plugin `orc` (`marketplace.json`, plus self-contained `plugins/orc/` with `.claude-plugin/plugin.json`, `README.md`, `LICENSE`, nine `agents/*.md`, `skills/{build-loop,pre-pr-review}/SKILL.md` and a generated copy of `review/`), written by `node tools/orc.mjs golden` and checked by `check` |
| `tools/orc.mjs`, `tools/lib/` | Generator and installer: `build`, `check`, `sync`, `golden`, `install`, `uninstall`, `status`, `models`; method tooling: `brief`, `review-tier`, `pr-size`, `text-check`, `poll`, `gate`, `now`, `costlog`, `dispatch`, `doctor`, `version`, `release`, `bench`, `queue`, `hooks`, `standards`; review panel: `calibration`, `corpus`, `metrics`; `help` |
| `tests/` | `npm test`: golden files per tool (`node tools/orc.mjs golden` regenerates them; `check` compares against them), install, check, plugin (`tests/plugin.test.mjs`), tooling, standards and review-panel tool tests, the `bench` tests (`tests/bench.test.mjs`, over the replay cases in `tests/fixtures/bench/`) and the `queue` tests (`tests/queue.test.mjs`), and the sprint tests (theme tokens and contrast, the theme picker, `make-story.mjs` and the story page) |
| `CONTRIBUTING.md` | How to change this repo: sources vs generated files, the edit loop, traps |
| `LICENSE` | MIT |
| `STANDARDS.md` | This repo's own coding standards (TypeScript/JavaScript and PowerShell), composed by `standards apply` |
| `CODEOWNERS` | Every change needs the owner's review |
| `docs/cli.md` | The full command reference |
| `docs/interview-machine.md`, `docs/example-prompts.md` | Installing and removing the sprint kit on a borrowed machine, and example prompts including its starter prompt and the Codex practice exercise |
| `orchestration/README.md`, `orchestration/log/TEMPLATE.md` | Cost-log format and review questions; the anomaly log and its promotion table; the cost-log template (the logs themselves stay untracked) |
| `standards/`, `orchestration/standards.md` | The coding-standards archive (format in `standards/README.md`) and the tool-neutral setup procedure (the generated `repo-standards` skill) |
| `orchestration/sprint.md`, `orchestration/sprint/` | Sprint mode: a timeboxed build (default 45 minutes) that waives the board, standards setup, review panel and cost log for one task (the generated `sprint` skill), and its assets: the story-page template with its `make-story.mjs` filler, and the shared theme |
| `orchestration/board.md`, `orchestration/brief.md`, `orchestration/wrap-up.md` | Tool-neutral procedures for the routine steps of an orchestrated task: board writes, marching orders, and the finish (the generated `board`, `brief` and `wrap-up` skills) |
| `.claude/skills/ship-prompts/`, `.agents/skills/ship-prompts/` | Project skill for contributors (Claude Code and Antigravity): regenerate, test and ship a change to this repo |
| `docs/` | Rulebook incident notes; the tracker contract and how to adopt a repo; outlines for unattended runs and project memory |
| `tools/board-reminder.ps1`, `tools/board-reminder.mjs` | Claude Code hook: board reminder (PowerShell or Node, installed to `~/.claude/tools/`); on only when the installed `~/.claude/CLAUDE.md` has a Board line, so it never disagrees with the rulebook |
| `tools/guard.ps1`, `tools/guard.mjs` | Git guard hook: Claude Code (PowerShell or Node, installed to `~/.claude/tools/`) and Antigravity CLI (Node `guard.mjs`, installed to `~/.gemini/tools/`; see "The git guard") |
| `extras/peon/` | Optional Windows-only Claude Code hook: sound alert while input is pending and when a turn finishes (runs from this checkout) |
| `extras/worklog/` | A Windows-only example of time tracking on the hooks (one ticket format, Azure DevOps; runs from this checkout); not part of the method |
| `.github/workflows/`, `.github/pull_request_template.md` | CI: `test.yml` (tests, `check` and released-changelog check on Ubuntu and Windows) and `release.yml` (tags and publishes each new version from `main`); the PR template with its Docs checklist |

## Limits

- The full loop runs day to day only on Claude Code (on the files generated from this repo since 2026-11-18). The [Codex trials](docs/example-prompts.md#native-windows-execution-checks) cover named-role dispatch and workspace-write with MXC on native Windows. The bundled and legacy sandbox configurations tested on that host failed at shell startup. Antigravity CLI has had one headless run of the generated builder (agy 1.5.16, 2026-11-24): it fixed a small function against failing tests and returned its report. An earlier scout run (2026-11-15) does not count: the roles were then generated with `mainAgent: false`, which `agy --agent` cannot select, and agy at that version most likely ran the default agent without saying so. `dispatch` needs agy 1.5.16 or later, which exits 1 for an unknown `--agent`; after updating this repo, re-run `install --tool antigravity --apply` so the installed roles carry the new flag.
- Generated slash commands and skills are Claude Code and Antigravity only, and review metrics Claude Code only; other tools follow `review/PROCEDURE.md`, `workflows/*.md` and the `orchestration/` procedures by hand. `dispatch` runs headlessly on Antigravity, Claude Code and Codex only (Codex as `codex exec` with `--sandbox read-only` for `scout` and `researcher`, which must report inline because that sandbox cannot write a scratch file, and `workspace-write` for every other role: the refuter runs tests and builds a throwaway worktree and the `review-*` roles write at most an overflow scratch report, so their no-edit rule rests on the role body; on Windows, orc selects the MXC sandbox (`-c windows.sandbox=mxc`) for every role, and a headless Codex run has no web tool). `bench` and `queue` run on Claude Code only.
- On Antigravity, a chat message sent to the orchestrator while subagents or background commands run force-cancels all of them: wait for the agents to finish, or orchestrate from another tool.
- Gemini CLI, Cursor, Copilot and OpenCode are verified by tests against documented formats only.
- Cursor and Copilot need model ids set in `models.local.json`; until then they use `inherit` or the default model.
- The board-reminder hook, the worklog and sound alerts are Claude Code extras; Antigravity CLI gets the git guard hook only (`hooks --tool antigravity`). On other tools the board update after each report is a build-loop step.
- The artifact board backend can be written only from Claude Code; other tools use the local board.
- The setup assumes Windows with PowerShell 7 and Git Bash; the worklog hooks need porting for macOS or Linux.

## Which Claude do I need?

The full setup runs in Claude Code (terminal, IDE extension, or the desktop app's Code tab), which reads `~/.claude`. The claude.ai chat app can only view a board someone shared. To use the planning discipline there, paste the "Marching orders" and "Build loop" sections of `core/AGENTS.md` into a Project's instructions.

## Command reference

Every command is `node tools/orc.mjs <command>`. Options: `node tools/orc.mjs help <command>`. Full reference: [docs/cli.md](docs/cli.md).

| Command | Purpose |
|---|---|
| `build` | Write every tool's generated files to `dist/<tool>/` (untracked), with sizes and gaps |
| `check` | Check caps, `models.json`, the standards archive, golden parity with `tests/golden/<tool>/`, plugin parity with `.claude-plugin/marketplace.json` and `plugins/orc/`, and (when `package.json` has a version) the release and changelog checks |
| `sync` | Rebuild and install every tool in `~/.orc/config.json` `activeTools` (same as `install --all`; dry run without `--apply`) |
| `golden` | Regenerate `tests/golden/<tool>/`, and (for `all` or `claude-code`) the Claude Code plugin (`.claude-plugin/marketplace.json` and `plugins/orc/`) |
| `install` | Install one tool's files (or, with `--all`, every active tool's) into a home folder (dry run without `--apply`); `--sprint-kit` adds the sprint skill, the git guard hook and a stack permission preset for Claude Code |
| `uninstall` | Delete the files an install recorded (dry run without `--apply`); for a sprint kit, also remove its `settings.json` entries and restore what it replaced |
| `status` | Compare an installed copy (or, with `--all`, every active tool's) with the current build (a sprint kit's `settings.json` entries included) |
| `models` | Turn `agy models` output into a `models.local.json` fragment (Flash slugs without `--family`, or `--family <name>`) |
| `brief` | Print or lint a marching-orders brief |
| `review-tier` | Say whether a branch diff is Light-eligible or Full (prompt files, including `core/`, `adapters/<tool>/`, `.agents/`, `plugins/`, `.claude-plugin/`, `review/` and `workflows/`, count as product) |
| `pr-size` | Size a PR diff for `workflows/peer-review.md`: product, test and doc lines, the score, the size tier and one `risk:` line per sensitive path |
| `text-check` | Count a file's words and bytes and list its non-ASCII lines, exiting 1 over a limit (`workflows/draft-pr.md`) |
| `poll` | Run a command without a shell every interval until its output matches, as `workflows/fix-ci.md` waits on a CI run |
| `gate` | Rerun the brief's Must-verify test command fresh in a builder's worktree and print one PASS or FAIL line (PASS needs exit 0 and an unchanged tree), run before every refuter dispatch; `--shell` takes only the orchestrator's own command line, never a builder report |
| `now` | Print the current local time as ISO 8601 with its offset, the board's timestamp |
| `costlog` | Draft a cost log from the board |
| `calibration` | Per-lane precision and recall of the review panel from its run logs |
| `corpus` | List the review regression corpus, or score a panel report against one case |
| `metrics` | Capture or report per-run review metrics from Claude Code transcripts (outside Claude Code, `capture` prints `skipped` and exits 0) |
| `dispatch` | Run one role headlessly at its tier (Antigravity, Claude Code and Codex), on `--tool` or routed by `~/.orc/config.json` with fallback (`--prefer` puts a tool first); `--model` overrides the model. With `--via orca` (builder role only, from an agent session inside Orca; `--new-worktree <name>`, `--keep-open`; `--timeout` refused), start a supervised Orca worker and return once started so Orca wakes the calling agent with `worker_done` (Orca executable from `ORC_TOOL_BIN_ORCA`, `ORCA_CLI_COMMAND` or PATH — `orca-ide` on Linux, `orca` elsewhere; `binaries` is not read for Orca; routing and `--prefer` skip tools whose agent CLI does not resolve, while explicit `--tool` warns and lets Orca decide; the worker shares the calling agent's worktree unless `--new-worktree` is passed) |
| `doctor` | Check `~/.orc`, each active tool (install state; for a tool with a headless recipe also its binary, `--version`, sign-in and headless models), the routing table and the board, without writing (`--json`) |
| `version` | Print the checkout's version from `package.json` as bare `X.Y.Z` (also `--version` as the first argument) |
| `release` | Check `package.json` and `CHANGELOG.md` (`check`), print release notes (`notes`), or cut a release (`<patch\|minor\|major\|X.Y.Z>`, dry run without `--apply`; never runs git) |
| `bench` | Replay benchmark: run the builder and refuter on fixed cases (Claude Code), score them with tokens and cost, and compare variants |
| `queue` | Unattended issue queue: run labelled GitHub issues by an allowed author headlessly (Claude Code) in one dedicated worktree, cleaned for each issue; the script pushes and opens a draft PR (dry run without `--apply`) |
| `hooks` | Wire hooks into Claude Code's `settings.json` (default) or Antigravity's `hooks.json` (`--tool antigravity`, `--remove`; dry run without `--apply`) |
| `standards` | List, show or detect archive coding standards, or compose a project's `STANDARDS.md` (dry run without `--apply`) |
| `help` | List the commands, or one command's options |

`brief lint`, `review-tier`, `gate`, `dispatch` and `release --apply` end with a `next:` line on stderr naming the step that outcome calls for ([docs/cli.md](docs/cli.md#method-tooling)).

CI (`.github/workflows/test.yml`) runs `npm test` and `check` on Ubuntu and Windows, and the worklog self-test on Windows.

## Versions and releases

Check the version of your checkout with `node tools/orc.mjs --version` (or `node tools/orc.mjs version`). Release notes live in [`CHANGELOG.md`](CHANGELOG.md) and on [GitHub Releases](https://github.com/Co0pDawg/Orc-istration/releases).

To update an existing install, pull this checkout and re-apply:

```
git pull
node tools/orc.mjs sync --apply                # every active tool in ~/.orc/config.json
# or one tool:
node tools/orc.mjs install --tool <id> --apply
```

Versions follow Semantic Versioning: while the version is 0.x, a minor release may break a command, a `~/.orc/config.json` key or the installed layout, and a patch release never does.

## Review panel

The Full pre-PR review tier runs the review panel, ported from a production setup and made tool-neutral. `review/PROCEDURE.md` is the orchestrator's procedure: select lanes for the diff (`review/selection.md`), run read-only explorers over them in parallel (code, failure, docs, checklist, and design on large diffs), settle each lead with `review-verifier` or the owning explorer, check the change's own account (commit messages, PR description, ticket brief) against a blind cold read of the diff by `review-cold-reader`, which the verifier settles and grades A–F (C or worse means the description must be rewritten before the PR; before a PR exists, omissions become what its description must cover), have the verifier check every `issue:` and `warning:` finding before anyone fixes it (refuted ones move to their own report section), raise under-rated items in a severity review, then write one report and a run log. Leads that only a running app can settle become runtime checks with steps; the panel never runs the app, so the developer or the calling workflow runs them and records the result. Each lane is a checklist in `review/lanes/` (code-reviewer, silent-failure-hunter, comment-analyzer, type-design-analyzer, architecture-reviewer, code-simplifier, pr-test-analyzer, ui-test-reviewer, secondary-artifacts, ticket-coverage, cold-read); `review/contract.md` and `review/shared-rules.md` hold the rules every explorer follows.

Stack-specific checks (tenant scoping, CSRF, migration co-change, UI test hooks, generated files, a documentation map) come from the reviewed repo's own `REVIEW.md`, or the file its rulebook names; without one the lanes skip those checks. A ticket brief comes from ticket text or a brief file you give. Run logs and metrics land in the reviewed repo's `.orc/` folder (`review/calibration.md`, `review/metrics.md`).

Each verdict in a run log may end `(developer)` or `(agent)`; `calibration` computes precision from the developer's verdicts only and counts agent verdicts apart (`(agent)` anywhere in the cell marks one). Defects a review missed are appended to its log as escaped defects, which give each lane a recall figure; a row `calibration` cannot read is listed under Parser warnings rather than counted as no escape. `metrics capture` counts the verifier's lead verdicts and its finding-verification verdicts apart and reads the run log's `Verification:` line. Before a change to a lane, a role or `models.json` is kept, the affected lanes run on the regression corpus (`tests/fixtures/corpus/`, `review/corpus.md`) and `corpus score` checks that nothing expected was missed. A change to the builder or refuter role, or to their tiers, runs the replay benchmark instead (`bench run`, `orchestration/bench.md`): the roles on fixed cases, with the false-ACCEPT rate and the cost per pass for each variant.

In Claude Code, `/pre-pr-review [branch] [base] [scope keywords] [lite|full]`, `/review-verdict` and `/calibration-report` are generated into `~/.claude/commands/` by `install` or `sync`; Antigravity gets them as skills of the same names in `~/.gemini/config/skills/`. They find this checkout through the rulebook's "Setup checkout (this machine)" line, else `setupCheckout` in `config.json` (under `ORC_DATA_DIR` when set, else under `~/.orc/`), else they ask. Other tools follow `review/PROCEDURE.md` by hand.

## Workflows

The work around the build loop, ported from the same production setup and made repo-neutral (`workflows/README.md`):

- `start <ticket>` works a ticket end to end: judge it, plan, branch, grill, build loop with a commit per accepted task, full tests once, pre-PR review, live verification, durable-rules check, with a live checklist on the ticket. It never opens the PR.
- `grill [plan]` interviews you on a plan until no decision is open.
- `draft-pr` writes the description and opens a draft PR linked to its work items.
- `peer-review <PR>` reviews and fixes a teammate's PR at a tier sized to its diff.
- `create` files a work item from the conversation.
- `fix-ci [run]` gets a failing pipeline back to green in capped cycles.

A workflow reads every repo-specific fact (tracker, base branch, branch naming, build and test commands, review rules) from the target repo's rulebook **Project settings**, then git, then one question. Start a repo's rulebook from `templates/AGENTS.md` and follow `docs/adopt-a-repo.md`. Work items, PRs and CI go through one tracker helper command (`docs/tracker-contract.md`); `tools/tracker/ado.ps1` implements it for Azure DevOps, with organization, project and repository from `ORC_ADO_ORG`, `ORC_ADO_PROJECT` and `ORC_ADO_REPO` and no defaults. In Claude Code and Antigravity they run as `/start`, `/grill`, `/draft-pr`, `/peer-review`, `/create` and `/fix-ci` (generated commands and skills); other tools follow `workflows/<name>.md` by hand.

## The git guard

`tools/guard.ps1` (Claude Code only) and its Node port `tools/guard.mjs` (Claude Code via `hooks --node`, and Antigravity CLI via `hooks --tool antigravity`) are PreToolUse hooks on Claude Code's Bash and PowerShell tools and Antigravity's `run_command` tool. They enforce the rulebook's hard git rules in the harness instead of only in prose. The guard reads the command text before it runs (on Antigravity, using the PowerShell splitter on Windows and the POSIX splitter elsewhere), follows `cd`, `Set-Location`, `git -C <dir>`, chained commands (`&&`, `;`, `|`), line continuations and shell keywords or wrappers in front of git (`then`, `do`, `!`, `{`, `time`, `env`, `command`, `exec`, `nohup`), Bash backtick substitution, and in PowerShell an assignment in front of git (`$r = git ...`, also typed, braced, property, comma-list and chained targets such as `[string]$r`, `${r}`, `$r.x`, `$a, $b` and `$a = $b =`) and the first command inside a script block (`try {`, `ForEach-Object {`, `if (...) {`, `& {`, glued forms such as `}else{` included; a quoted brace is text), skips comments, heredoc bodies (also inside `"$( )"`) and PowerShell here-strings, and asks git for the current branch and whether the folder is a linked worktree.

It blocks (the reason goes back to the agent):

- `git commit` while the current branch is protected;
- `git push` to a protected branch: an explicit refspec (`origin main`, `HEAD:main`), `--all` when a protected branch exists locally, `--mirror`, or a push with no refspec while on one (`--tags` alone pushes only tags and is allowed);
- `git stash` other than `list` and `show` in a linked worktree, because every worktree shares one stash stack;
- for the read-only roles (`scout`, `researcher`, `refuter`, `review-*`, named by Claude Code's `agent_type`; Claude Code only, because Antigravity's hook payload carries no agent identity): `git commit`, `push`, `merge`, `rebase`, `reset`, `clean`, `stash`, `rm`, `mv`, `checkout`, `switch`, `restore`, `pull`, `cherry-pick`, `revert` and `am`. They keep `git worktree add|remove`, `git apply`, `git diff`, `log`, `show` and `status`, so a refuter can still try mutations in a throwaway worktree.

It asks you first (the reason shows in the prompt): any force-push (`--force`, `-f`, `--force-with-lease`, `+refspec`), and `git add -A`, `git add --all` or `git add .`. In a headless Claude Code run (`claude -p`, `orc dispatch`) nobody can answer, so an ask acts as a deny. On Antigravity, a deny or ask prints `{"decision":"deny"|"ask","reason":"..."}` and an allow prints nothing (so Antigravity keeps its own permission prompt); in a headless `agy -p` run (which is how `orc dispatch` runs it) the hook fires and a deny reaches the agent as a blocked tool call (checked on agy 1.5.17). An ask does not stop a headless Antigravity run on its own (the command runs), so `orc dispatch` sets `ORC_HEADLESS=1` for the tool it starts, and the guard then refuses what it would have asked about (a force-push, `git add -A`). A plain `agy -p` run you start yourself does not get that: set `ORC_HEADLESS=1` for it, or expect an ask to pass.

Protected branches are `main`, `develop` and `master`; set `ORC_PROTECTED_BRANCHES` to a comma list (such as `main,release`) to replace them. The hook is installed for the user, so it applies in every repository: in one where you do commit on `main`, set `ORC_PROTECTED_BRANCHES` under `env` in that project's `.claude/settings.json` to a name no branch has (such as `none`); an empty value keeps the defaults. The guard fails open: bad input, a missing field, a folder it cannot find or a git that does not answer (or answers with an error, such as a repository it calls dubious) lets the command run, with one `guard:` line on stderr. One case fails closed: when git cannot list the local branches, `git push --all` is denied as if every protected branch existed, with a `guard:` line naming the failure. Every Bash or PowerShell call pays the hook's start-up: about half a second for the PowerShell variant and about a tenth of a second for the Node variant (averaged over ten runs on one Windows machine), so `--node` is the lighter choice.

`adapters/claude-code/settings.example.json` runs `guard.ps1` with `-ExecutionPolicy Bypass`: under a Restricted or AllSigned policy the script would not start, Claude Code treats that as a non-blocking hook error, and every command would run unguarded. A `settings.json` that already holds the earlier guard line (without the flag) gets the new line beside it from `hooks --apply`; delete the old one. `install --tool claude-code` copies the hook scripts (`guard.ps1`, `guard.mjs`, `board-reminder.ps1`, `board-reminder.mjs`) into `<home>/.claude/tools/`, where the example hooks look for them, and `install --tool antigravity` copies `guard.mjs` into `<home>/.gemini/tools/`; `status` compares them like the generated files, a differing copy made by hand before is kept (`--force` replaces it, with a backup), and an identical copy already there and in no manifest stays yours: install does not record it and `uninstall` leaves it. For Antigravity, `node tools/orc.mjs hooks --tool antigravity --home <dir> --apply` adds or updates only the `orc-guard` top-level key in `<home>/.gemini/config/hooks.json` (preserving every other named hook, such as `orca-status`, after a backup), `--remove --apply` deletes `orc-guard`, `uninstall --tool antigravity --apply` removes it (with a backup) when it deletes the `guard.mjs` that `orc-guard` runs and otherwise reminds you to remove it, and `doctor` checks it for an active Antigravity. `hooks` prints a `WARN hook script not found` line for each script it wires that is not there. `uninstall` deletes the scripts but leaves Claude Code's entries in `settings.json`; remove those hook entries too, or every Bash and PowerShell call reports a failing hook. The exception is a sprint kit (`install --sprint-kit`): it wires the Node guard itself, copies only `guard.mjs`, and its `uninstall` removes the entry it added.

It is a seat belt, not a sandbox. Its command parser is a best-effort reading of shell syntax, so an unusual quoting form can still slip past it or be blocked in error; the push rule is the backstop. It cannot catch:

- a write through a redirect, a script or another program (`bash do-release.sh`, a git library, an editor);
- an aliased git (`git ci`, a shell alias or function, a renamed binary);
- a command built at run time (`eval`, `Invoke-Expression`, variables holding the subcommand);
- a git command inside another shell's command string: `bash -c '...'`, `sh -c '...'`, `& bash.exe -c ...` (as Antigravity agents on Windows often run commands): the guard does not look inside the string;
- a push whose remote configuration maps a feature branch onto a protected one;
- switching to a protected branch and committing in the same command (`git switch main && git commit`): the branch is read before the command runs;
- a push destination built by command substitution (`git push origin $(git branch --show-current)`);
- a backtick substitution nested inside another, and a PowerShell assignment through an operator other than `=`, `+=`, `-=`, `*=` and `/=` (such as `$r ??= git ...`);
- `git merge`, `pull`, `cherry-pick`, `revert` and `am`, which also create commits on the current branch: only `git commit` is checked;
- a repository picked with `GIT_DIR` or `--git-dir` (the guard asks git about the working folder, not that repository);
- a file write by a read-only role through the shell (a redirect or a script): the guard checks git commands only.

For the commit cases above, the push rule is the backstop: such a commit still cannot be pushed to the protected branch by name, by `HEAD` or by a push with no refspec while on it.

`adapters/claude-code/settings.example.json` also carries a `permissions.deny` block: `Read(.env)`, `Read(.env.*)` and `Read(**/.credentials.json)` (any depth under the session's folder) and `Read(~/.claude/.credentials.json)`. Claude Code applies them to its file tools and to shell commands that name the file (`cat .env`, a redirect), but not to a command that reads without naming it (`grep -r key .`) or a script that opens the file itself.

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

Do not copy `adapters/claude-code/settings.example.json` over `~/.claude/settings.json`: run `node tools/orc.mjs hooks --home <your home>` to see the hook entries it would add, then add `--apply` (it backs up `settings.json`, replaces `<you>` with your home and `<setup>` with this checkout, adds only missing hooks, and reports any stale `.claude\tools\worklog` or `.claude\tools\peon` entries under the same event to replace without duplicating them). Use `--node` for the board reminder and the git guard on Node, without PowerShell. The example's other keys (`model`, `permissions`, `statusLine`, `enabledPlugins`, `extraKnownMarketplaces`, `effortLevel`, `env`, `modelSettings`, `autoUpdatesChannel`, `theme`, `agentPushNotifEnabled`) are optional preferences: copy any you want by hand.

## Not in the repo (reinstall or recreate)

- Plugins and marketplaces named in `adapters/claude-code/settings.example.json` (`enabledPlugins`, `extraKnownMarketplaces`): install them with `/plugin`. The status line points into the ponytail plugin's cache, so it works only after that plugin is installed.
- peon-ping (sound alerts): install it into `hooks/peon-ping/` and keep only the `extras/peon/peon-hook.ps1` entries on PermissionRequest, Notification and Stop; delete the entries its installer adds. Turn every category off except `input.required` (a question or approval is waiting) and `task.complete` (the turn finished). Without peon-ping the wrapper does nothing.
- Credentials: log in again (`/login`, and `gh auth login` if used).
- Project memory (`projects/<project>/memory/`): see `docs/project-memory.md`.
- Scheduled tasks and their scripts: see `docs/ops-automation.md`; recreate Task Scheduler entries by hand.
- The worklog's 15-minute sync task: run `pwsh -NoProfile -File <setup>/extras/worklog/register-timeline-task.ps1` once, and set `ORC_ADO_SCRIPT` or `WORKLOG_ADO` to `tools/tracker/ado.ps1` (`extras/worklog/README.md`).

## Contributing

Agents and people changing this repo: start with [CONTRIBUTING.md](CONTRIBUTING.md). After editing `core/AGENTS.md`, `core/roles/` or `adapters/`:

```
node tools/orc.mjs golden    # regenerates tests/golden/<tool>/ and the Claude Code plugin
npm test                     # golden files, plugin, install and tooling tests
node tools/orc.mjs check     # caps, models, archive, golden and plugin parity, and changelog checks
```

Push a branch and open a pull request against `main`. Report bugs and ideas in [Issues](https://github.com/Co0pDawg/Orc-istration/issues).

## License

[MIT](LICENSE). `workflows/grill.md` is adapted from mattpocock-skills, also MIT; its notice is in [workflows/LICENSE-mattpocock-skills.txt](workflows/LICENSE-mattpocock-skills.txt).

---

<sub>Built with Orc-istration 🧌</sub>
