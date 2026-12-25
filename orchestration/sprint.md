# Sprint mode

A timeboxed build: something working and reviewed inside a fixed clock (default 45 minutes), such as a live AI-assisted interview exercise or a spike. Sprint mode keeps the build loop's core — a spec, a builder, an adversarial read, the orchestrator's own diff read — and drops the ceremony that dominates wall clock on normal tasks.

Why: in the cost logs, agent runs take 2 to 7 minutes each, but tasks take hours. One multi-slice task ran 3h 40m, most of it slice REWORK chains, a three-reviewer pre-PR stage, a 21-item fix round and a 19-minute refuter of that round. Sprint mode cuts those, not the agents.

## When it applies

Only when the user explicitly asks for a timeboxed build: "sprint mode", "sprint 45 min", "a 45-minute sprint", or the `sprint` skill or command that `install` generates. The number is the clock in minutes (default 45). A mention of a sprint as an iteration or backlog period ("put this in sprint 45", "this sprint's tickets") is not a request. When unsure, confirm in one line before starting. It lasts for that one task; nothing switches it on by itself.

Sprint mode overrides the lite modes (`Orc orchestration: lite`, `Orc review: lite`) for that task. On a `start` workflow run (`workflows/start.md`), it skips Step 12 (the review panel); the ladder's last rung is the only way a panel runs in a sprint. The rest of that workflow runs as written.

**Bug hunt.** When the job is to find and fix bugs in code that already exists, rather than to build something ("a bug hunt sprint", "60 minutes to fix this legacy app", or a brief that hands over a repo and tickets), follow [`sprint/bug-hunt.md`](sprint/bug-hunt.md) with this file: it says what it replaces here. When a brief asks for both, ask which matters more.

## The project folder (before the clock)

Settle where the sprint lives before noting the start time, so the user sees its files and nothing else:

- **A folder the user named or opened for the sprint** is the project folder, also when it is already a repo (an exercise folder on an interviewer's machine). This rule comes before the others.
- **A new build started anywhere else,** such as from a session in an unrelated repo, gets a new folder with its own git repository, beside the user's other projects and outside that repo. Ask where when no place is obvious.
- **Work on an existing code base** uses that repo; when it is the user's own and they named no folder, a separate checkout of it, with its dependencies installed and its untracked configuration set up before the clock starts.
- **A project folder that is not a git repository yet** gets `git init` and the sprint's branch straight away, then a first commit there of what is in it, never on `main` or `master`. Before that commit, a `.gitignore` leaves out secrets (such as `.env`), dependencies and build output. Start then keeps that branch.
- **When the user's app shows files per project** and this session is not already open in the project folder, add the folder there (in Orca, with its CLI: `repo add --path <folder>`) and ask the user to open a session in it. Give them the line to paste: the minutes, the task and any brief. That session runs the sprint and starts the clock; this one stops. When they would rather stay, or cannot move, run it from here with full paths and tell them where the files are.

## Start (the first minutes)

1. Note the start time and the deadline (12-hour clock). Every status line to the user carries the elapsed time, for example `[12/45 min]`.
2. Create a branch (never `main` or `develop`). Start the sprint record with `node "<setup>/orchestration/sprint/sprint-log.mjs" start --title "<title>" --minutes <n> --branch <branch>` (writes `sprint-events.json` and `story-meta.json` in the project root; when an earlier sprint's record is there, add `--dir sprints/<slug>`, here and on every later command). When a local board is set in `config.json`, tell the user the sprint is live on their board and give its address.
3. Say who does the work, in one or two lines, before any question or build: which model builds (the orchestrator inline, or a builder), which model reviews, and why. When `routing` in the shared `config.json` puts another tool first for a role, name that tool and, unless it is the sprint's reviewer, say the sprint is not using it, because sprint roles run in-session (see "Waived for the sprint"), so the user can ask for it. Say it again when a role changes hands mid-sprint.
4. Run Discover (below), or take the given brief.
5. Then restate the goal in one sentence and the demo you will show at the end. The sprint delivers a package, not only a build: the working app plus whatever polish the clock allows (see "Leftover time" below).
6. Copy `<setup>/orchestration/sprint/theme/` into the project (for example `src/theme/`). The story page needs it, and so does any UI. Its README also describes a hidden look picker.
7. Write the plan as at most 3 vertical slices, each runnable on its own and each naming the ACs it delivers. Slice 1 is the thinnest end-to-end path (a walking skeleton). Show it as the visible checklist.

## Discover (on the clock, before the slices)

The sprint starts by finding out what the client needs. The person driving the sprint (the user) leads it in one of two modes:

- **Live.** The interviewer or stakeholder is the client, and the user asks the questions. The AI may suggest questions and turn the user's notes into the document, but it never invents a requirement the client did not state. An assumption the user makes is written as an assumption, then confirmed or left open.
- **Practice.** The AI plays the client from a brief it keeps hidden. It answers in character and only what is asked, never volunteers the hidden criteria, and reveals the full hidden list at core complete, so the user can score how many they found.
  - **Source.** The hidden brief is an exercise the user has not read (pasted unread, or named as a file kept outside the project repo), or one the AI writes for the user's chosen stack.
  - **Storage.** Until the reveal it stays in the orchestrator's own context. If it must be a file, that file sits outside the project repo and outside the session scratchpad that agents share, is never named in a brief, and is never opened by an agent. It also stays out of `REQUIREMENTS.md`, the events file and every logger command before core complete (the user watches the board live).
  - **Reveal.** At core complete, right after the last slice's commit and `sprint-log.mjs core` (before the polish ladder), the AI shows the full hidden list and the score: hidden criteria found out of the total, recorded with `sprint-log.mjs hidden <found> <total>`. Missed criteria are not built during the polish ladder. The sprint report and the story page include the score, and the hidden brief may be added to the repo as `docs/hidden-brief.md`, with that score.

The output is `REQUIREMENTS.md`:

- the client's goal in one sentence;
- who uses it;
- numbered acceptance criteria (`AC-1`, `AC-2`, and so on), each testable;
- assumptions, each marked confirmed or open;
- out of scope;
- open questions.

The user reads it back and the client agrees; record that agreement in the file. It is the sprint's first commit, with the subject "Requirements agreed".

**When the user gives a finished brief instead,** skip discovery: copy the brief into `REQUIREMENTS.md` marked "as given", commit it with the subject "Requirements as given", then run "Grill the brief" below. Say in the summary that the requirements were given; never present a given brief as discovered.

**Traceability.** Each slice in the plan names the ACs it delivers. Test names or descriptions carry the AC id they prove (for example `AC-2: rejects an end time before the start`). The sprint report maps each AC to its code and test.

**Change requests.** A new or changed requirement mid-sprint updates `REQUIREMENTS.md` with a note of when and why, is recorded as an event, and gets a decision: in scope or deferred.

## Grill the brief (a given brief, before the slices)

A finished brief still has gaps, and finding them before building is part of the work the user is judged on. Read it against how the domain normally works, not only for what it leaves out: look for a rule that contradicts usual practice, a field a rule needs but no entity has, a limit that several records could pass together, a state nothing sets, and a word with two readings.

- **Ask one round of at most 4 questions**, through the tool's question prompt, before writing feature code. Ask only what would change the code, highest cost of a wrong guess first. Each question says what the brief says, what is unclear and what each answer changes, with your recommendation first. Fewer than 4 is fine; when nothing would change the code, say so and go on.
- **Keep the clock moving.** A question prompt can hold your turn until it is answered, so first start the work no answer can change (the project skeleton, the install, the theme copy) in the background, then ask; where your tool notes say a chat message cancels background work, let it finish before you ask. Tell the user the minute by which you need the answers, and that skipping a question accepts your recommendation.
- **Live:** mark the questions the user should put to the interviewer or client, worded so they can be read aloud. The user relays the answers.
- **Record it.** Each answer goes into `REQUIREMENTS.md` as a settled decision with who settled it, and as an event. A smaller gap, or a question skipped or still unanswered when the prompt returns, becomes an open assumption with the default you chose.

## The events file

`node "<setup>/orchestration/sprint/sprint-log.mjs"` owns `sprint-events.json` and `story-meta.json` (in the project root by default, or `--dir <folder>`) and mirrors the sprint to the user's local board when `config.json` configures one. Never edit those JSON files by hand.

```
node "<setup>/orchestration/sprint/sprint-log.mjs" start --title "<t>" --minutes 45 --branch <branch>
node "<setup>/orchestration/sprint/sprint-log.mjs" acs --from REQUIREMENTS.md
node "<setup>/orchestration/sprint/sprint-log.mjs" item slice-1 --title "<t>" --stage Build --state active
node "<setup>/orchestration/sprint/sprint-log.mjs" met AC-1 AC-2
node "<setup>/orchestration/sprint/sprint-log.mjs" tests 12 12
node "<setup>/orchestration/sprint/sprint-log.mjs" event decision "<short plain title>" --detail "<why>"
node "<setup>/orchestration/sprint/sprint-log.mjs" event correction --stdin <<'EOF'
{"title": "<what broke>", "detail": "<what was wrong>", "caught-by": "<who>", "fix": "<fix>", "guard": "<test>", "ref": ["AC-1"]}
EOF
node "<setup>/orchestration/sprint/sprint-log.mjs" core
node "<setup>/orchestration/sprint/sprint-log.mjs" finish --now "<closing line>"
```

An event's kind is `requirement`, `decision`, `build`, `review`, `correction` or `milestone`. Move each slice's stages (`Build`, `Review`, `Commit`) as they happen. A record kept outside the current folder needs `--dir <folder>` on every command. Use `--stdin` for any text with a backtick, a quote, a `$` or a `/`, which a shell would change without an error (in PowerShell, pipe a `@'...'@` string in; Windows PowerShell 5.1 turns dashes, curly quotes and accents into `?`, so keep to plain ASCII there or use `pwsh` or Git Bash). Run `--help` on the script for the rest (`unmet`, `hidden`, `sync`, `--cut --note`, `--late`).

- **Orchestrator only.** Agents never call the logger. Run one logger command per moment; several facts of one moment can share one shell call.
- **Board errors never hold up the sprint.** If the board is down or slow, the logger saves the local files, prints one line and exits 0. A board that hangs or fails slowly is left alone for two minutes. Never debug the board on the clock; the next command that reaches it rebuilds it from the local files.
- **Honest times.** The logger stamps every entry from the clock when it runs (ISO with offset). An event noticed late takes `--late`; never back-date an event or reconstruct the log afterwards from memory or `git log`.
- **Corrections.** Record what was wrong (`--detail`), what caught it (`--caught-by`: a test, a refuter, a builder's read, the orchestrator's diff read, the client), how it was fixed (`--fix`), and the guard added (`--guard`, such as a regression test and its commit). Name what actually caught it: if the tests missed it, say so; never credit the tests with a catch a review or a person made.
- Commit `sprint-events.json` and `story-meta.json` with the next commit.

## Timebox

For the default 45 minutes, discovery ends by about minute 8 (about a sixth of the clock) and slice 1 by about minute 20 (about 45% of the clock); scale both for other clocks. When discovery is skipped for a given brief, the grill ends by about a ninth of the clock (minute 5 of 45) and slice 1 is due by about a third of it (minute 15 of 45).

| By | State |
|---|---|
| ~8 min | `REQUIREMENTS.md` agreed and committed (a given brief: copied and grilled by ~5 min); the slice plan written |
| ~20 min | Slice 1 runs end to end and is committed |
| Core done | The last slice is committed: note the time ("core complete at 32 min"), in practice mode reveal the hidden list and the score, then give the walkthrough and start the polish ladder |
| T-10 | Feature freeze: no new slices or code rungs, only fixes to what exists |
| T-5 | Walkthrough up to date, final diff read done, app run once, change report shown, `finish` recorded, committed |

If a slice is not done at its mark, cut its scope rather than move the mark. At T-10, an unfinished slice or rung is reverted or left behind a clear "not done" note, never shipped half-wired.

## Walkthrough: teach the user what was built

The agents can finish long before the user understands the result, and the user is the one who has to explain it and vouch for it. So the build is followed by a walkthrough written for the user, not for the repo's next reader. Give it as soon as the core is complete and the last slice's must-fixes are applied, before anyone asks the user a question about the code. The polish ladder runs while the user reads: start its next code rung in a background builder before you offer the check below, since each question ends your turn (except where your tool notes say a chat message cancels running agents, as on Antigravity: there, start it after the check).

Write `WALKTHROUGH.md` from the code as committed, not from the plan or from memory, commit it with the subject "Walkthrough", and show it in the chat in full; a path alone does not count. It takes about 5 minutes to read, in plain words, with every domain or technical term explained the first time it appears:

1. **In one minute.** What it does, for whom, and the one rule that matters most, in 3 to 5 sentences the user could say aloud.
2. **One run, start to finish.** The main flow followed with real values: each step, what the system stores or decides, and what comes back. Take the values from an actual run.
3. **Focus points.** The 2 to 4 places where a mistake would cost the most (money, data, access, concurrency), most important first. For each: `file:line` and the function name, the question it answers, how it works step by step, and what would go wrong without it. Name the single most important line.
4. **Catches.** What was wrong or unclear in the brief and how it was settled; each bug found along the way, and what caught it; what surprised you.
5. **Decisions.** Each real choice, the alternative, and why.
6. **Limits.** What it does not do, what is untested, and what you would do next.
7. **See it yourself.** The commands to run it, with what to look for, and the order to read the files in.

Then **check that it landed**, in the chat only. Offer it, and skip it when the user declines or is live with an interviewer:

- Ask 3 questions, one at a time: a "what happens if" case with real values that has to be worked out, a "why is it built this way", and a "what does this not cover".
- After each answer, say plainly what was right and what was missing, and point to the line that settles it. When the answer missed the point, explain it another way and ask again with different values.
- A full answer has three parts: what it does, why, and what it does not cover.

**Walkthrough or change report.** The walkthrough teaches how the finished code works, and is a file in the repo. The change report ("Finish" below) is for reviewing what changed: the risk of each change, its cause, the code before and after, its tests and what is open; it is not a file in the repo. So "Focus points" explains the code as it stands and gives no risk rating or old code, and "Catches" gives each bug one line: what it was and what caught it.

`WALKTHROUGH.md` holds only what anyone reading the repo may see. Practice questions, answers and coaching stay in the chat.

Before the final commit (between T-10 and T-5, or before ending early), bring the file up to date with what the ladder changed, line numbers included, commit it, and tell the user in a few lines what is different since they read it.

## Leftover time: the polish ladder

Finishing the slices early is not the end of the sprint: the clock is the budget, and the time left goes into making the work presentable. Climb the ladder in order, one commit per rung with a subject naming it, so stopping at any rung leaves a demoable, committed state. Skip a rung that does not fit the project.

1. **Review fixes.** Fix the refuters' logged should-fixes, each with a test (a redundant-test should-fix is folded or dropped instead).
2. **Edge-case tests.** The bad inputs and boundaries the refuters probed by hand become tests.
3. **Break it on purpose** (mutation testing). Pick 10 to 20 single-line changes to the rules that guard money, data, access and concurrency (drop a condition, move a limit by one, skip a state check), apply each in its own throwaway copy, and run the tests. A change no test notices is a gap: add the missing test, or say why the change cannot cause a wrong result. Never mutate the project's own tree. Report how many were caught before and after.
4. **Test it from outside.** For a web API with a schema, contract testing: a tool such as Schemathesis sends generated requests to the running app and checks the answers against its own schema. For a UI, one end-to-end run of the main flow (Playwright or the stack's equivalent). Run it against a throwaway database, and install the tool outside the project. Fix crashes and wrong answers; list the rest as known limits.
5. **API and usage docs.** The stack's usual form: OpenAPI or Swagger for a web API, `--help` text for a command-line tool, a `.http` file or a curl demo script.
6. **A small UI or mockup**, when it shows the work better: one page served by the app that drives the main flow, styled with the copied theme. Say in the summary that it goes beyond the brief.
7. **README.** What it does, how to run and test it, the design decisions and trade-offs, and what would come next.
8. **Sprint report** (`SPRINT.md` or the README's last section): whether the requirements were discovered or given, each AC mapped to its code and test, the ACs met out of the total, in practice mode the hidden list revealed at core complete and the score (hidden criteria found out of the total), a timeline from `git log` (slice and rung commits with times), when the core was complete, the tests, the mutation result, the refuters' verdicts with the tool and model that gave each one, the self-corrections from the events file, what was cut, and a plain statement of how AI was used and who drove. The story page (`docs/story.html`, "How this was built") is an optional export of the same record: generate it when someone who cannot see your board will read the work (an interviewer, a repo reader), when there is no board, or when the user asks — one command: `node "<setup>/orchestration/sprint/make-story.mjs" --events sprint-events.json --meta story-meta.json --out docs/story.html`. When the sprint was started with `--dir`, `--events` and `--meta` name the files in that folder, since the ones in the project root belong to an earlier sprint. Export after `finish`, or again then, so the page has the closing entry. Open it once to check it renders; it loads nothing else, so it works from disk (adjust its theme link if the theme is not at `src/theme/`).
9. **The review panel** (`review/PROCEDURE.md` in the setup checkout), only with 30 minutes or more left on the clock and the user's yes, because it is the most expensive rung. It is the one rung taken out of order: start it on the latest commit once rung 4 is done, and climb the rungs that change no code (7 and 8, and 5 when it touches no source file) while it runs. In a repo with no remote, skip the panel's fetch and use the sprint's first commit as the base. Run every panel agent in-session, whatever `routing` says, since a routed one may take 30 minutes. At T-10 stop waiting: fix nothing new, and log what is unfixed or unfinished in the sprint report. A fix made before T-10 gets a refuter like any other code change.

Rules for the ladder:

- Polish never changes behaviour the brief defines unless a test covers the change.
- Before rung 1, the last slice's refuter report is in and its must-fixes are applied (by the builder, resumed, or inline). A REWORK still pending for the last slice comes first: there is no next slice to queue it behind.
- Each rung gets the same treatment as a slice: a commit, and a refuter when it changes code (rungs 1 to 6, and any fix from rung 9). Docs-only rungs get the orchestrator's read.
- Builders for separate rungs (tests, a UI page, docs) own separate files, so parallel builders in their own worktrees can pay off here when 20 minutes or more are left; otherwise keep one builder.
- The freeze and the T-5 mark still hold. Stop starting code rungs at T-10. The docs-only rungs (README, sprint report) and the walkthrough update may be written between T-10 and T-5, since they record what exists rather than add to it.

## The loop, shrunk

- **Inline first.** The orchestrator does a slice itself when it is under ~10 tool calls. Most scaffolding (create the app, install, hello-world) is inline.
- **Builder.** One builder for the sprint, resumed for each slice so it keeps context (the tool notes say how to resume). Brief: Goal, Scope, May change, Must verify, Do not. Skip Known/Data/Board unless they matter. Builders run the smoke test for their slice only.
- **One writer at a time.** The orchestrator edits only while no builder is running.
- **Pipelining.** While the builder works on slice N+1, a refuter reviews slice N statically from its commit (`git show <slice-N sha>`), never from the working tree the builder is editing. Its targeted test runs after the builder stops, or in a checkout the orchestrator makes with `git worktree add <path> <sha>`, passes to the refuter and removes afterwards with `--force`.
- **Refuter.** Mid tier (a per-dispatch tier override; your tool notes say how), static read plus the slice's targeted test, report capped at 15 lines, must-fixes only (anything that breaks the demo, loses data, or is a security hole). Should-fixes and nits are logged, not actioned during the slices; they are the first rung of the polish ladder.
- **Refuter on another tool.** When `sprint.reviewer` is set in the shared `config.json` (under `ORC_DATA_DIR` when set, else `~/.orc/`), or the user names another tool for the reviews, that is the sprint's refuter; the user's word in the session wins. A model of the tool you are running in is only a per-dispatch override of the in-session refuter; when your tool notes say it has no per-dispatch model override (Antigravity), run it headlessly as below instead. When `config.json` exists but cannot be read or parsed, tell the user and review in-session.
  - **Checkout:** `git worktree add --detach <path outside the project> <sha>`. It has no installed dependencies: install them there, or name the project's interpreter by absolute path in the brief. Once the report is read, remove it with `git worktree remove --force <path>`: the install and the reviewer leave files behind, and nothing in it is worth keeping.
  - **Run**, from that checkout, in the background, with stdout and stderr saved to separate files outside the project: `node "<setup>/tools/orc.mjs" dispatch --tool <tool> --model <model> --role refuter --brief '<file>' --no-lint --timeout <seconds>`. With no model set, pass the tool's Mid model: `headless.mid` when the tool defines it, else `mid`, from the checkout's `models.json`, the shared `models.json` beside that `config.json`, and the checkout's `models.local.json`, the later file winning.
  - **Time:** cap it at about a ninth of the clock (5 minutes of 45), and end it early enough to fit an in-session review before the next mark. When that does not fit, review in-session at once.
  - **Verdict:** the brief asks for one line, `VERDICT: ACCEPT` or `VERDICT: REWORK`. For a tool that prints a JSON result object (Antigravity), look for it in that object's `response`. A test the reviewer lists as `NOT RUN`, or that its sandbox refused, is not a defect: run it yourself. It cannot be resumed, so a second look is a new dispatch with the earlier report quoted in the brief.
  - **Fallback:** a run that cannot start, exits non-zero, times out or returns no verdict line did not review the slice. Use the in-session refuter, keeping any concrete must-fix the partial report named; this overrides the run's own `next:` line. Read the reason at the end of stderr and tell the user in one line: the tool, the reason, any reset time, and who reviews now.
  - **After a usage limit or a failed start,** stay with the in-session refuter for the rest of the sprint. After a timeout, try the tool once more on the next slice.
  - **Record it:** each `review` event names the tool and model that did the review, and a fallback gets its own event with the reason.
- **Rework.** At most one REWORK round per slice. A REWORK for slice N is queued and sent to the builder when it finishes N+1. Anything left after that round the orchestrator fixes inline (with no builder running) or cuts.
- **Parallel builders.** Only with clean file ownership and their own worktrees (make each with `git worktree add`; the tool notes say how). Usually not worth the setup for the slices inside 45 minutes; the polish ladder is the exception above.
- **Tests.** During the slices, smoke and happy-path tests that prove the demo; edge cases wait for the ladder's rung 2. No full-suite runs until the end, and then only if the suite takes under 2 minutes; rung 3 runs only the tests that cover the changed rule when the suite takes more than a few seconds.
- **Commit per slice.** Each green slice is a commit, so there is always a demoable state to fall back to.

## Waived for the sprint

Each of these is a standing rule that sprint mode turns off for this task only:

- the full live-board protocol (Start/During/Finish writes, card progress by agents): `sprint-log.mjs` replaces it for the sprint; ignore board-reminder hook markers during the sprint;
- the standards setup before the first build: use the language's common conventions and say so;
- scouts and researchers: the orchestrator greps and reads docs inline;
- the inline threshold: ~10 tool calls instead of ~5;
- marching-orders items 6 to 11 in a brief (a headless `orc dispatch` then needs `--no-lint`), so `routing` is never used to pick who runs (Start only reads it to tell the user): sprint roles run in-session, except a refuter set by `sprint.reviewer` or named by the user;
- the pre-PR review (the review panel, `review/PROCEDURE.md`): replaced by the per-slice refuter and the orchestrator's diff read; run the review panel after the clock if the work will ship, or as the ladder's last rung;
- the 2-round REWORK limit: it is 1;
- the end-of-task full suite when it takes 2 minutes or more;
- live-app verification by its own builder, worktree and DB copy: the orchestrator runs the app once itself, on a local or throwaway database;
- the cost log before reporting done: write a short one afterwards, outside the clock, if wanted;
- the durable-rules question and the handoff doc.

## Never waived

- The orchestrator reads the final diff before calling it done.
- The user gets the walkthrough, even when the core finishes late: cut polish rungs before cutting it. With under 10 minutes left, sections 1, 3 and 4 are enough.
- The app is run once, for real, before the deadline.
- The user gets the change report (`change-report.md`), checked and shown in full in the chat. When time is short, cut a polish rung, not the report.
- No commits to `main` or `develop`; PRs open as drafts.
- Confirm anything destructive or outward-facing.
- No migrations against a non-local database.
- No secrets in the code or the commit.

## Finish (T-5)

**Change report.** Write, check and show it between the freeze and T-5, as [`change-report.md`](change-report.md) says, after the final diff read and the one real run of the app, whose result goes in `checked`, when no more code will be committed. Most of it exists by then: the `correction` events hold causes and guards, and the refuters' reports hold what is open. `--session` takes the `session` value in `story-meta.json`; `finish` and `sync` leave the report on the board. The commits that follow it (the walkthrough, the finished record) change no code, so it stays valid. A late code fix means redoing it.

Normally, the sprint ends at T-5, not when the slices land; run `sprint-log.mjs finish --now "<summary>"` before the last commit, so the commit holds the finished record (the logger takes no more entries after it). When it says the board was not updated, run `sprint-log.mjs sync` after the summary, then the change report's check again with `--session`.

When every rung of the polish ladder is done before T-5, the sprint may end then rather than idle, and the summary says so. The T-5 gates still come first: the final diff read, the one real run of the app, the change report and the commit.

Then give a summary in under 10 lines, beside the change report and not instead of it: what works (the demo steps), the ACs met out of the total, in practice mode the score revealed at core complete (hidden criteria found out of the total), the polish rungs done, what was cut, known defects (the should-fixes not fixed), the branch and the last commit, when the core was complete and the total elapsed time. Point to the package: the walkthrough and whichever of the README, the sprint report, the story page and a UI exist.

## Before the clock starts (optional prep)

Permission prompts cost minutes under a clock. Before a timed session, have the toolchain installed and pre-approve the stack's read-only and build commands in the tool's permission settings (the generated `sprint` skill or your tool notes say where, and what else speeds up a timed session).
