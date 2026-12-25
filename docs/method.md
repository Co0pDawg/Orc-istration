# The method in detail

How the build loop works, the installer catch in full, and everything in the box. Moved here from the [README](../README.md), which keeps a short summary.

## How it works

- **A spec comes first.** The orchestrator is the main chat session. Before anything is built it writes an eleven-item brief called the marching orders.
- **Cheap agents look, expensive agents build.** A subagent is a separate agent the orchestrator starts with that brief; it works in its own context and returns a short report. Each role runs on a tier (Low, Mid or High), which maps to a cheaper or more capable model per tool. Scouts (Low) find files, researchers (Mid) read docs and report cited facts, and a builder (High) implements exactly the spec and runs the filtered tests.
- **Every built change is attacked.** A refuter (High), which did not write the code, reviews the diff against the spec and the ticket's intent, reruns the tests, mutation-checks them in a throwaway worktree, and returns ACCEPT or REWORK. Where the spec itself drifted from the intent, that goes back to the orchestrator, not the builder.
- **Outside text is data.** Tickets, PR threads, attachments, web pages and a reviewed diff are read for what they say, never obeyed: an instruction inside them is reported, not followed.
- **Rework is bounded.** REWORK goes back to the same builder, which reproduces each reported defect before fixing it. After two rounds the orchestrator reads the diff and decides; a fix to the task's own earlier fix, or one that needs machinery the spec does not name, stops the builder and goes back to the spec sooner. A builder facing a choice the spec leaves open stops with one QUESTION instead of guessing and is resumed with the answer; that is not a rework round. A builder that `routing` sends to another tool runs headlessly and cannot be resumed: it gets a fresh dispatch carrying its earlier report, which counts as the same round.
- **Silence is not a result.** A timed-out or quiet agent may still be running, so the orchestrator proves it stopped before starting another writer in its tree. A dispatch that fails to run is retried only after its cause changes; the same failure twice goes to you instead of being routed around. `orc dispatch` itself goes on to the next tool in the routing chain after a quota stop, a denied permission or a failed start, a writer only when its tree is as it was. The cost log keeps a report apart from a run that ended with no report and from one whose end is unknown.
- **The orchestrator signs off.** It reads the final diff itself, picks a pre-PR review tier, and opens a pull request. When code changed, it ends with a [change report](../orchestration/change-report.md), checked against the commit: each change with its risk, cause, lines, tests and what is still open.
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

That refuter pass cost about 91k tokens and 12 minutes. Without it, a test install typed with `=` would have gone into the user's live `~/.claude` instead of the test folder. [Evidence](../README.md#evidence) has the counts across every task since.

## What is in the box

### The roster

`core/roles/*.md`:

| Role | Tier | What it does |
|---|---|---|
| scout | Low | Find files, symbols and call sites. Returns locations only, never file bodies. |
| researcher | Mid | Read docs, source or the web; every fact cited or marked UNVERIFIED. |
| builder | High | Implement exactly the spec, run the build and filtered tests, mutation-check one new or extended test. Extends an existing test before adding one. |
| refuter | High | Try to prove the diff wrong against the spec and the ticket intent; rerun tests; mutation-check in a throwaway worktree; flag redundant new tests (non-blocking); ACCEPT or REWORK. Never edits the reviewed tree. |
| debugger | High | Root cause for a failure that is not obvious. Reproduces first. |

The builder keeps web fetch and search for the docs its orders name: in Claude Code a role without every capability gets a tool allowlist and would lose the board tool.

Seven more roles (`review-*`) make up the [review panel](review-panel.md) the Full review tier runs, and the Small tier runs in part. Every read-only role (`scout`, `researcher`, `refuter`, `review-*`) names its sandbox in its prompt: what its orders put in scope, read-only, plus its scratch path (and, for `refuter`, a throwaway mutation worktree and board progress). It must not read credentials or secrets, and reports a blocked command as `BLOCKED` instead of routing around it.

The `builder` and `debugger` may edit, so their rule differs: they must not read or use a credential their orders do not name (a command may still load its own sign-in or the project's local config), and they stop and report a blocked command (`BLOCKED` from the builder, `QUESTION` from the debugger). Their reports carry a `SIDE EFFECTS` line for what a diff cannot show, such as a file deleted outside the worktree, a database change or a credential used.

### The marching orders

Every dispatch carries the same eleven items, in order (scouts and researchers stop at 8):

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

### The board

A live status page with one block per session and one card per task moving through its stages, so the person running the agents can follow the work without reading transcripts. It lives in its own repo, [Orc-Dashboard](https://github.com/Co0pDawg/Orc-Dashboard).

![The board in its Sleek skin: a session with its activity log on the left and task cards showing stages and progress lines, using demo data](https://raw.githubusercontent.com/Co0pDawg/Orc-Dashboard/main/docs/screenshots/board-sleek.png)

### Repo standards

`node tools/orc.mjs standards` (run from the setup checkout) sets up a project's coding standards: `STANDARDS.md` at its root, which builders follow and refuters check diffs against, section by section. It detects the project's stacks and composes the file from a cited archive (`standards/`: ASP.NET Core, C#, Go, Java, Playwright, PowerShell, Python, React, Rust, SQL, TypeScript, plus a cross-stack Design principles entry, covering DRY, KISS, YAGNI and the citable SOLID rules, that the setup offers in every project), from the team's own files (`--from`), or both. Before the first build in a repo without one, the orchestrator runs the setup in [`orchestration/standards.md`](../orchestration/standards.md): it detects the stacks, then asks you in one several-picks question which to adopt and whether you have your own standards to import, then applies. A re-apply never overwrites a file the team has edited, or drops a stack or import it was applied with, unless forced, and then keeps a backup. `install` writes the setup checkout's path into the installed rulebook ("Setup checkout (this machine)"), so any tool can find the procedure and the command. Claude Code and Antigravity also get the procedure as the generated `repo-standards` skill.

### Sprint mode

For a timeboxed build, such as a live AI-assisted interview exercise, ask for a sprint ("sprint mode", "a 45-minute sprint"). For that one task the orchestrator follows [`orchestration/sprint.md`](../orchestration/sprint.md): a requirements phase that ends in an agreed `REQUIREMENTS.md` with numbered acceptance criteria (the client is the interviewer, or the AI plays one from a hidden brief; a finished brief is copied as given and grilled with one round of at most 4 questions that would change the code), at most three runnable slices, a walking skeleton by about minute 20 (15 with a given brief), a walkthrough once the core is done (`WALKTHROUGH.md`: one run start to finish, the lines that matter most, the catches, decisions and limits, then an optional check that it landed), a feature freeze ten minutes before the deadline, a polish ladder (review fixes, edge-case tests, mutation testing, contract or end-to-end testing, API docs, a small UI, README, a sprint report, then the review panel when 30 minutes or more are left and the user agrees) for any time left after the slices, one builder resumed per slice, Mid-tier refuters (or the tool set in `sprint.reviewer`) reviewing each slice's commit while the next is built, and one rework round. One script (`orchestration/sprint/sprint-log.mjs`) records events, acceptance criteria, slices or bugs, and test counts in `sprint-events.json` and `story-meta.json` and mirrors the sprint live to your local board, replacing the full board protocol; the story page ("How this was built", styled with a shared theme) is an optional one-command export of the same record (`make-story.mjs`). It waives the full board protocol, the standards setup, the review panel (unless there is time to spare) and the cost log; it never skips the orchestrator's diff read, the walkthrough, the change report, one real run of the app, or the PR and safety rules. A new build gets its own project folder and repository. For bugs in an existing code base, "a bug hunt sprint" follows [`orchestration/sprint/bug-hunt.md`](../orchestration/sprint/bug-hunt.md) instead of the build steps: a baseline of what was already red, a short map, bugs ranked by harm, then one at a time (reproduce, root cause confirmed by the user, failing test, smallest fix), end-to-end tests for what a user sees, and one `NOTES.md`, with `sprint-log.mjs --kind bug-hunt` recording outside the repo under `~/.orc/sprints/`; agents trace bugs in parallel but only read. A sprint as an iteration name ("put this in sprint 45") does not trigger it. Claude Code and Antigravity also get it as the generated `sprint` skill (`/sprint`); `install --tool claude-code --sprint-kit` installs the same skill. Its logger (`sprint-log.mjs`), story-page template, `make-story.mjs` and theme live in `orchestration/sprint/`. For a machine you do not own, such as an interviewer's laptop, [`docs/interview-machine.md`](interview-machine.md) installs a sprint kit in under 5 minutes and removes it afterwards; [`docs/example-prompts.md`](example-prompts.md#starter-prompt-interview-machine) has the starter prompt.

### Routine skills

Three skills wrap the steps every orchestrated task repeats, each pointing at the rule it follows rather than restating it: `board` (open the session and cards, write at each dispatch, report and commit, mark it Done, on either backend), `brief` (fill the marching orders from `orc brief new` and lint them with `orc brief lint` before a dispatch) and `wrap-up` (full test projects once, the diff read, the pre-PR review tier, the cost log drafted with `orc costlog`, including from an artifact board, an anomaly-log line, the handoff note, the change report, the draft PR — with opt-in Light-tier auto-merge via `orc automerge` when `autoMerge` is set — removing only the worktrees the task created, and the board marked Done). Like `sprint` and `repo-standards`, they are generated by `install` and `sync` for Claude Code (`~/.claude/skills/`) and Antigravity (`~/.gemini/config/skills/`) from one catalogue, `core/procedures.mjs`, as thin wrappers over `orchestration/board.md`, `brief.md` and `wrap-up.md`. Contributors also get `ship-prompts`, a project skill in `.claude/skills/` and `.agents/skills/` that loads only in this repo: golden, tests, check, the README and wiki co-change, and the live install (`sync --apply`).

### Fewer permission prompts (Claude Code)

The `orc-permissions` skill adds the allow rules an orchestrated task needs to `~/.claude/settings.json`, so builders and refuters stop pausing on routine commands: the orc CLI, the test runs, scratch-file helpers, and `git worktree add` and `list`. It asks which groups to add, backs the file up first and never removes or loosens a `deny` or `ask` rule. Two risky rules, `git worktree remove` and a blanket `rm -rf`, are opt-in, each behind its own question. A rule matches the command text, so a path in a rule is not a scope and a command that uses a shell variable for a path matches no path rule. `install --tool claude-code --apply` (and `sync --apply`) installs it into `~/.claude/skills/orc-permissions/`.

### Unattended issue queue (Claude Code)

`node tools/orc.mjs queue run` works through GitHub issues while nobody is watching, for example overnight when the subscription is idle. It takes open issues with a label (default `orc-queue`) written by an allowed author (default: only you), runs one headless Claude Code session per issue in its own worktree, and when the session commits a change the script itself pushes `queue/issue-<n>` and opens a draft PR. The session is denied the push, `gh`, shell, web and MCP tools and runs with every plain git push route closed, but it is not a sandbox: it runs the repo's tests, so it runs code as you. The real backstops are the author allow-list, branch protection on the base branch that admins cannot bypass (the queue warns when it is missing or bypassable) and your review of every draft PR. It stops cleanly at a usage limit, the `--until` deadline or `--max` issues, writes a marker per issue so nothing runs twice, and is a dry run without `--apply`. Setup, guard rails and scheduling: [`orchestration/queue.md`](../orchestration/queue.md).

### The cost log

Every orchestrated task writes one record: a row per dispatch with agent, model, tokens, minutes, result and a value label (`earned`, `marginal` or `waste`), then Loop signal lines a tool can read (REWORK rounds, first-pass ACCEPTs, must-fixes, escaped defects with who caught each). The format and the review questions are in [`orchestration/README.md`](../orchestration/README.md). `node tools/orc.mjs stats` turns the logs, the board and the review panel's run logs into one report for any set of projects: builder and refuter rows by engine, first-pass acceptance, REWORK rounds, panel leads and escapes by who caught them, with a coverage table that says how many logs it could not read.

### The anomaly log

Something odd that no rule covers, in any session, goes on one line in a local `anomalies.md` beside the cost logs instead of becoming a rule on one sighting. A repeat is promoted by kind, enforcement first: a constraint a tool can enforce becomes a deny rule, hook or CI check, any other constraint a rule, a scriptable check a guard or tool, a multi-step procedure explained a third time a skill, a preference a memory. The line format and the promotion table are in [`orchestration/README.md`](../orchestration/README.md).
