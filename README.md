# `Orc-istration`

<img src="docs/images/orc-istration-banner.svg" alt="Orc-istration banner in a green terminal style: the name, the line 'Run AI coding agents like a small (orc) engineering team', and the build loop from spec to builder to refuter to diff read to pull request, with a rework arrow back to the builder" width="880">

[![Tests on main](https://github.com/Co0pDawg/Orc-istration/actions/workflows/test.yml/badge.svg?branch=main&event=push)](https://github.com/Co0pDawg/Orc-istration/actions/workflows/test.yml?query=branch%3Amain+event%3Apush)

**Run AI coding agents like a small engineering team.**

`Orc-istration` is a method and a toolkit for multi-agent coding work. One orchestrator plans and reviews, cheap agents search, expensive agents build, and an adversarial reviewer tries to break each built change before a person sees it.

It is not an autonomous swarm. A person stays in charge: a spec is written before any code, each built change gets an independent review, and nothing counts as done until the orchestrator has read the final diff.

Built by Cooper Davis and used on most working days on Petsoft, a production multi-tenant SaaS, from September to November 2026.

<!-- TODO(Cooper): add a contact link. -->

> **Status:** built and run daily on Claude Code. The same rulebook is generated for six more tools, and those are early: two have had live trial runs and four are verified by tests only. See [Limits](#limits).

Try the build loop in Claude Code without changing your setup ([details](#try-it-as-a-claude-code-plugin)):

```
/plugin marketplace add Co0pDawg/Orc-istration
/plugin install orc@orc-istration
```

## See it run

<!-- TODO(Cooper): demo GIF/video (60 to 90 s) goes here; see the demo-recording handoff. -->

A practice sprint on 2026-11-22: a room booking form in TypeScript, built against a 45-minute clock.

| | |
|---|---|
| Core complete (all three slices committed) | **3 min 20 s** |
| Polish complete (review fixes, edge-case tests, docs, a day timeline, a report) | 12 min 19 s |
| Tests | 40 passing |
| Independent reviews | 4, all ACCEPT, 0 must-fixes |
| Lighthouse (desktop) | Accessibility 100, Best Practices 100 |

The agents did all the typing. The developer picked the exercise and started the clock, and from then on the agents ran the build without further input. No code was written by hand. The [sprint report](docs/examples/booking-form-sprint/SPRINT.md) has the timeline by commit, each review, a defect found during polish and the known limits. The screenshot shows a theme applied after the clock stopped; the times above cover the timed build only.

<img src="docs/examples/booking-form-sprint/screenshot.png" alt="The booking form from the sprint: room, date and time fields, a 'Taken' message for an overlapping slot, a day timeline showing two bookings and the overlapping slot, and the upcoming bookings list" width="640">

While agents work, a live board shows one card per task, so the person in charge can follow along without reading transcripts:

![The board in its Sleek skin: a session with its activity log on the left and task cards showing stages and progress lines, using demo data](https://raw.githubusercontent.com/Co0pDawg/Orc-Dashboard/main/docs/screenshots/board-sleek.png)

## A real catch

**On product code.** On Petsoft, a change to the shared public demo login had already passed three adversarial reviews and a live check of the running app. The pre-PR review (a panel of read-only reviewer agents, run before a pull request opens) then flagged that a visitor could set their own password on the shared demo login. It was fixed before merge.

**On this repo's own installer.** The spec said `--home` keeps a test install out of your real `~/.claude`. The builder's 25 tests were green and an earlier review had missed it. A refuter (the adversarial reviewer agent, which had not written the code) ran the installer itself and found that `--home=<dir>` was ignored, so the install fell back to the real home directory. The fix made an unknown option an error, and the lesson went into the record: "any installer spec should state: never fall back to the real home when a home option was attempted." That review pass cost about 91k tokens and 12 minutes. [The full story, with the diff](docs/method.md#a-real-catch).

## How it works

- **A spec comes first.** The orchestrator is the main chat session. Before anything is built it writes an eleven-item brief called the marching orders.
- **Cheap agents look, expensive agents build.** Each role runs on a tier (Low, Mid or High), which maps to a cheaper or more capable model. Scouts find files, researchers report cited facts, and a builder implements exactly the spec and runs the tests.
- **Every built change is attacked.** A refuter, which did not write the code, reviews the diff against the spec and the ticket's intent, reruns the tests, mutation-checks them (it breaks the code and confirms a test fails), and returns ACCEPT or REWORK.
- **Outside text is data.** Tickets, PR threads, web pages and a reviewed diff are read for what they say, never obeyed.
- **Rework is bounded.** REWORK goes back to the same builder. After two rounds the orchestrator reads the diff and decides.
- **The orchestrator signs off.** It reads the final diff itself, picks a pre-PR review tier, and opens a pull request. When code changed, it ends with a [change report](orchestration/change-report.md) you can review from, riskiest change first.
- **Progress and cost are visible.** Agents post to a live board, and every task writes a cost record that the rules are tuned on.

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

Every rule in full, including what happens when an agent goes quiet: [docs/method.md](docs/method.md#how-it-works).

## Evidence

The first cost review ([`orchestration/README.md`](orchestration/README.md), 13 records) covered about 14.5M subagent tokens over about 110 dispatches. Of those the review labelled, 80 were earned, 9 marginal and 4 waste. The High tier took about 75% of the spend. Scouts were half marginal, and all four wastes were rate-limit failures or a dispatch in the wrong folder. The rules changed because of it: a cap of three High-tier agents in flight, scouts limited to locations, a data-precondition item in the marching orders, and a mandatory orchestrator-context line in each record.

**How often does the refuter catch something?** A tally of the cost records from 2026-11-15 to 2026-11-23 (20 tasks that used a refuter, in this repo, its board and private projects):

- 19 of the 20 tasks had at least one REWORK. Of 61 recorded refuter verdicts, 42 were REWORK and 19 ACCEPT.
- The records name 72 defects behind those REWORKs: 32 logic or behaviour bugs, 17 missing or weak tests (mostly mutants no test killed), 8 doc inaccuracies, 2 spec defects, 2 other and 11 of unrecorded kind.
- One must-fix was rejected as wrong; 12 records say none were.
- Refuters took about 21% of subagent tokens (3.5M of 16.8M, over the 18 records that separate them).
- The refuter is not the last line: in at least 7 tasks the pre-PR review still found real issues after the refuter rounds, and CI, a live install or the owner caught a few more. That is why the pre-PR tiers exist.

Limits of the tally: only 4 records state outright that the builder's own tests were green when the refuter found its defect (the rest show a passing builder row just before the REWORK); the Escaped defects line exists only since 2026-11-19, so escapes are a lower bound; and no task has yet been run twice, with and without the refuter, to compare. The per-record table is not published, because most records name private projects.

**A second tally, 2026-11-24 to 2026-12-01** (16 more tasks, all with a refuter): 15 of the 16 had at least one REWORK. Of 56 recorded refuter verdicts, 39 were REWORK and 17 ACCEPT, and 2 more refuter runs ended with no verdict. The records name 114 defects: 35 logic or behaviour bugs, 16 missing or weak tests, 7 doc inaccuracies, 18 spec defects, 1 other and 37 of unrecorded kind. Three must-fixes were rejected or declined; 11 records say none were. Refuters took about 21% of subagent tokens (5.95M of 28.06M, over the 15 records that separate them). In 14 of the 16 tasks a later stage still found real issues after the refuter: the pre-PR review or a second review in 13, and the full test suite in one. The first window was recounted the same way as a check: its tasks, verdicts, defect total and token share matched, and the split by kind differed by at most 2.

Limits of the second tally: it is not like for like with the first. It includes refuters run on a second tool (9 verdicts, all REWORK) and builders on another tool, so the token totals mix models, and some runs' tokens were not captured. Three of its REWORK verdicts are inferred from a record's summary, not a verdict row (6 in the first window). Spec defects are higher because newer records log every gap between spec and intent, and unrecorded kinds are higher because second-tool reviews give a count without kinds.

Every change that goes through the build loop gets an independent adversarial review before a person sees it; only small inline fixes (a one-line change, anything under about five tool calls) skip it. The incidents behind each rule are recorded in [`docs/rulebook-notes.md`](docs/rulebook-notes.md).

**The pre-PR review on Petsoft, June to November 2026:** 289 review runs raised 4,342 findings. Of those given a real-or-false verdict, 2,787 were confirmed and 96 were false positives (97% precision). The developer running each review set the verdicts, mostly me, and most findings are suggestions and nits, so this does not show how many would have reached production.

## Try it as a Claude Code plugin

The `orc` plugin gives you the build loop and the pre-PR review panel in Claude Code without installing a global rulebook or changing your setup:

```
/plugin marketplace add Co0pDawg/Orc-istration
/plugin install orc@orc-istration
```

- **`/orc:build-loop`** runs the spec-first builder/refuter loop on a task, e.g. `/orc:build-loop Fix the CSV parser so empty fields stay empty instead of shifting columns`.
- **`/orc:pre-pr-review`** runs the multi-lane pre-PR review panel on the current branch diff, e.g. `/orc:pre-pr-review code errors` (the current branch against the default branch, code and error-handling lanes only).
- **Agents:** nine, prefixed `orc:` (`orc:builder`, `orc:refuter`, and the seven `orc:review-*` roles).
- **No changes** to your `~/.claude/CLAUDE.md`, rules or existing agents. Remove it any time with `/plugin uninstall orc@orc-istration`. To try it from a clone before installing: `claude --plugin-dir <path to a clone>/plugins/orc`.
- **Cost:** `orc:builder`, `orc:refuter` and most review-panel agents run on Opus, so a run costs accordingly (pass `lite` to `/orc:pre-pr-review` to run every reviewer on Sonnet).
- **Left out, compared with the full install:** the global rulebook (`CLAUDE.md` and `AGENTS.md`), the other core roles (`scout`, `researcher`, `debugger`), the workflows (`/start`, `/grill`, `/draft-pr`, `/peer-review`, `/create`, `/fix-ci`), the routine skills (`board`, `brief`, `wrap-up`, `sprint`, `repo-standards`, `orc-permissions`), the live board, cost logs, review run logs/metrics/calibration, cross-tool routing, hooks (including the git guard), and the `orc` CLI.

## Quick start

The full install. Requires Node 22 or later. No dependencies. Clone the repo anywhere (not inside `~/.claude`), then install from it:

```
git clone https://github.com/Co0pDawg/Orc-istration.git
cd Orc-istration
node tools/orc.mjs install --tool claude-code           # dry run: lists what it would write
node tools/orc.mjs install --tool claude-code --apply   # backs up anything it replaces
```

That writes the rulebook, the agents, the commands, the skills and the hook scripts into `~/.claude`; `uninstall` with the same options takes out what it installed. Then open Claude Code in a project and give it a real task, such as a bug with a clear expected behaviour. The session becomes the orchestrator: it writes the marching orders, dispatches a builder, sends a refuter at the diff and reads the result itself before it reports done. Ask it to "use the build loop" if it starts to edit inline.

Every file it writes, the optional hooks and board, Antigravity CLI, several tools in one command, updating, and restoring on a new machine: [docs/install.md](docs/install.md).

### Which Claude do I need?

The full setup runs in Claude Code (terminal, IDE extension, or the desktop app's Code tab), which reads `~/.claude`. The claude.ai chat app can only view a board someone shared. To use the planning discipline there, paste the "Marching orders" and "Build loop" sections of `core/AGENTS.md` into a Project's instructions.

## Sprint mode

For a timeboxed build, such as a live AI-assisted interview exercise, ask for "a 45-minute sprint". The orchestrator agrees numbered acceptance criteria with you (or questions you on the gaps in a brief you hand it), builds at most three runnable slices, has each slice reviewed while the next is built, walks you through what was built so you can explain it, freezes features ten minutes before the deadline, and spends any time left on a polish ladder. It waives the full board protocol (the sprint logger `orchestration/sprint/sprint-log.mjs` records the sprint locally and mirrors it live to your local board, with the story page as an optional export), the standards setup, the review panel (unless there is time to spare) and the cost log; it never skips the orchestrator's diff read, the walkthrough, the change report, one real run of the app, or the PR and safety rules. For bugs in an existing code base, ask for "a 60-minute bug hunt sprint": it records a baseline, maps the code, then takes one bug at a time from a failing test to a root-cause fix ([`orchestration/sprint/bug-hunt.md`](orchestration/sprint/bug-hunt.md)). For a machine you do not own, such as an interviewer's laptop, [`docs/interview-machine.md`](docs/interview-machine.md) installs a sprint kit in under 5 minutes and removes it afterwards. The procedure is [`orchestration/sprint.md`](orchestration/sprint.md), and [See it run](#see-it-run) shows one sprint's result.

## What is in the box

| Role | Tier | What it does |
|---|---|---|
| scout | Low | Find files, symbols and call sites. Returns locations only. |
| researcher | Mid | Read docs, source or the web; every fact cited or marked UNVERIFIED. |
| builder | High | Implement exactly the spec, run the build and filtered tests. Extends an existing test before adding one. |
| refuter | High | Try to prove the diff wrong; rerun tests; mutation-check; flag redundant new tests; ACCEPT or REWORK. Never edits the reviewed tree. |
| debugger | High | Root cause for a failure that is not obvious. Reproduces first. |

Every role is told to leave credentials alone and to report a block instead of working around it; the builder and debugger, which can edit, also report side effects a diff cannot show ([roles](docs/method.md#the-roster)).

- **[The marching orders](docs/method.md#the-marching-orders):** the same eleven-item brief on every dispatch, from the goal and exact scope to the commands to verify with.
- **[The board](docs/method.md#the-board):** a live status page with one card per task, in its own repo, [Orc-Dashboard](https://github.com/Co0pDawg/Orc-Dashboard).
- **[Review panel](docs/review-panel.md):** the Full pre-PR review; a small change with nothing sensitive in it runs three of its checklists (`orc review-tier` says which applies). Read-only explorer agents run checklists over the diff in parallel, and a verifier checks every issue and warning against the code before anyone fixes it. On large diffs (or with `cold`), the PR description is graded against a blind cold read of the diff. Run logs feed `orc calibration`: per-lane precision from the developer's own verdicts (blanket fixes count as agent verdicts) and recall from escaped defects, including those a second reviewer, CI or a live run finds after the panel.
- **[Workflows](docs/workflows.md):** `start <ticket>` works a ticket end to end, and `grill`, `draft-pr`, `peer-review`, `create` and `fix-ci` cover the work around the loop. Each reads the repo's own tracker, branches and commands from its rulebook.
- **[Repo standards](docs/method.md#repo-standards):** `orc standards` composes a project's `STANDARDS.md` from a cited archive (eleven stacks, plus design principles for every project) or the team's own files. Builders follow it and refuters check diffs against it.
- **[Routine skills](docs/method.md#routine-skills):** `board`, `brief` and `wrap-up` wrap the steps every orchestrated task repeats.
- **[Fewer permission prompts](docs/method.md#fewer-permission-prompts-claude-code) (Claude Code):** the `orc-permissions` skill adds the allow rules a task needs, and never loosens a `deny` or `ask` rule.
- **[Unattended issue queue](docs/method.md#unattended-issue-queue-claude-code) (Claude Code):** `orc queue run` works through labelled GitHub issues overnight, one headless session per issue and a draft PR for each one that commits a change. It is not a sandbox; the backstops are an author allow-list, branch protection and your review.
- **Agents can merge, two ways:** tests-and-docs PRs through the opt-in auto-merge below, and any other PR when you ask, with a prompt you approve in Claude Code once you copy the example's `ask` rules ([enforcement](docs/tools-and-limits.md#enforcement-in-claude-code)). In your own GitHub repos a PR is marked ready once its CI and reviews pass; ready is never permission to merge.
- **[Opt-in Light-tier auto-merge](docs/cli.md#method-tooling):** `orc automerge` is opt-in and off by default (`autoMerge` in `~/.orc/config.json`), merges tests-and-docs changes only once CI is green and the PR is mergeable, and caps itself to a trial of 10 merges logged in `~/.orc/log/automerge.md`.
- **[Change report check](orchestration/change-report.md):** `orchestration/change-report.mjs` checks a change report's code, line numbers, method names and test names against the commit, and that each range of lines touches a change and the code shown holds a changed line where the change has one on that side (before or after). It lists the changed files no item describes, then prints the report for the chat or the pull request and writes it to the local board.
- **[Stacked PR check](docs/cli.md#method-tooling):** `orc stack-check` scans pull requests through `gh` for commits stranded on a dead base branch, open PRs that need retargeting onto the branch their base went to, and open stacked PRs.
- **[The cost log](docs/method.md#the-cost-log) and [the anomaly log](docs/method.md#the-anomaly-log):** one record per task with a row per dispatch (`orc stats` compiles them, with the board and the review panel's logs, into run statistics). `orc costlog` drafts it with every agent's tokens, model and time and the orchestrator's share of the cost, read from the session transcript and from a ledger of the runs `orc dispatch` made on other tools; `orc costlog check` finds what a finished log leaves out. The anomaly log is one line per oddity that is promoted only when it repeats: to a deny rule, hook or CI check when a tool can enforce it, otherwise to a rule.
- **[The CLI](docs/cli.md):** every command is `node tools/orc.mjs <command>` (written `orc` above), and `help` lists them. `orc quota` shows what is left of each tool's usage quota, and `orc doctor` checks this machine's setup and names the week's unfinished cost logs (the wrap-up procedure runs it).

### The git guard

A hook that reads each shell command before it runs, so the hard git rules hold in the harness and not only in prose (Claude Code and Antigravity CLI).

- **Blocks:** a commit on a protected branch or a push to one (`main`, `develop` and `master` unless you set others), `git stash` in a linked worktree, and a listed set of state-changing git commands (commit, push, reset, checkout and others) when they come from a read-only role such as the refuter (Claude Code only).
- **Asks first:** any force-push, and `git add -A`, `git add --all` or `git add .`.
- **It is a seat belt, not a sandbox.** It fails open on its own errors, and a script, or outside the read-only roles an alias or a `bash -c` string, can get past it. Everything it reads and cannot catch: [docs/git-guard.md](docs/git-guard.md).

## Works with

Built and run daily on Claude Code. The same rulebook and roles are generated for six more tools, which are early. Golden files are checked-in copies of every generated file, compared on each test run.

| Tool | Verified how | Main gap |
|---|---|---|
| Claude Code | Live: sessions run on the generated files since 2026-11-18 | Builder and debugger keep MCP tools (no allowlist) |
| Antigravity CLI | One headless live builder run on a throwaway project (2026-11-24) | Subagent models only `flash` or `pro` (headless runs use Gemini Helium); no per-agent effort |
| Codex CLI | Golden-file tests, a live practice build, and [named-role and sandbox trials on Windows](docs/example-prompts.md#native-windows-execution-checks) | No per-role tool allowlist |
| Gemini CLI | Golden-file tests against documented formats | No nested or documented parallel subagents |
| Cursor | Golden-file tests against documented formats | No global rulebook; model ids must be set |
| GitHub Copilot CLI | Golden-file tests against documented formats | Model ids must be set; coarse tool aliases |
| OpenCode | Golden-file tests against documented formats | One model id for every tier |

What gets generated for each tool: [docs/tools-and-limits.md](docs/tools-and-limits.md#works-with) and the wiki's [Supported Tools](https://github.com/Co0pDawg/Orc-istration/wiki/Supported-Tools).

## Limits

- The full loop runs day to day only on Claude Code, on the files generated from this repo since 2026-11-18.
- Codex CLI has completed one live builder, refuter, rework and accept loop. Its Windows results cover only the sandbox configuration tested (MXC); the bundled and legacy sandbox configurations tested on that machine failed at shell startup.
- Antigravity CLI has had one headless run of the generated builder (2026-11-24). An earlier run does not count: it most likely ran the default agent, not the generated role. A chat message sent to the orchestrator while its subagents or background commands run cancels all of them.
- Gemini CLI, Cursor, Copilot and OpenCode are verified by tests against documented formats only. Cursor and Copilot also need model ids set by hand.
- Generated slash commands and skills exist for Claude Code and Antigravity only, and headless `dispatch` runs on Antigravity, Claude Code and Codex only. `bench`, `queue` and review metrics are Claude Code only. Other tools follow the procedures by hand.
- The board-reminder hook, the worklog and sound alerts are Claude Code extras, and the artifact board backend can be written only from Claude Code.
- The setup assumes Windows with PowerShell 7 and Git Bash; the worklog hooks need porting for macOS or Linux.

Each limit in full, with versions and commands: [docs/tools-and-limits.md](docs/tools-and-limits.md#limits). Deny rules, the git guard and a per-project Stop hook for checks: [Enforcement in Claude Code](docs/tools-and-limits.md#enforcement-in-claude-code).

## More

- **Full documentation:** the [wiki](https://github.com/Co0pDawg/Orc-istration/wiki).
- **[Install, update, restore and migrate](docs/install.md):** every install step, Antigravity CLI, moving off a `~/.claude` checkout, a new machine, and what is not in the repo.
- **[Command reference](docs/cli.md)** and **[shared state (`~/.orc`)](docs/shared-state.md):** every command and flag, `config.json`, routing between tools (which `brief lint` follows when it names the dispatch step) and `doctor`.
- **[Repository layout](docs/repository-layout.md):** what each path is.
- **Versions:** `node tools/orc.mjs --version`; release notes are in [`CHANGELOG.md`](CHANGELOG.md) and on [GitHub Releases](https://github.com/Co0pDawg/Orc-istration/releases).

## Contributing

Agents and people changing this repo: start with [CONTRIBUTING.md](CONTRIBUTING.md). After editing `core/AGENTS.md`, `core/roles/` or `adapters/`, run `node tools/orc.mjs golden` (regenerates `tests/golden/<tool>/` and the Claude Code plugin), `npm test` and `node tools/orc.mjs check`. Push a branch and open a pull request against `main`. Report bugs and ideas in [Issues](https://github.com/Co0pDawg/Orc-istration/issues).

## License

[MIT](LICENSE). `workflows/grill.md` is adapted from mattpocock-skills, also MIT; its notice is in [workflows/LICENSE-mattpocock-skills.txt](workflows/LICENSE-mattpocock-skills.txt).

---

<sub>Built with [Orc-istration](https://github.com/Co0pDawg/Orc-istration) 🧌 in [Orca ADE](https://github.com/stablyai/orca) 🐋</sub>
