# Sprint mode

A timeboxed build: something working and reviewed inside a fixed clock (default 45 minutes), such as a live AI-assisted interview exercise or a spike. Sprint mode keeps the build loop's core — a spec, a builder, an adversarial read, the orchestrator's own diff read — and drops the ceremony that dominates wall clock on normal tasks.

Why: in the cost logs, agent runs take 2 to 7 minutes each, but tasks take hours. One multi-slice task ran 3h 40m, most of it slice REWORK chains, a three-reviewer pre-PR stage, a 21-item fix round and a 19-minute refuter of that round. Sprint mode cuts those, not the agents.

## When it applies

Only when the user explicitly asks for a timeboxed build: "sprint mode", "sprint 45 min", "a 45-minute sprint", or the `sprint` skill or command that `install` generates (your tool notes name it). The number is the clock in minutes (default 45). A mention of a sprint as an iteration or backlog period ("put this in sprint 45", "this sprint's tickets") is not a request. When unsure, confirm in one line before starting. It lasts for that one task; nothing switches it on by itself.

Sprint mode overrides the lite modes (`Orc orchestration: lite`, `Orc review: lite`) for that task. On a `start` workflow run (`workflows/start.md`), it skips Step 12 (the review panel) like any other review; the rest of that workflow runs as written.

## Start (the first minutes)

1. Note the start time and the deadline (12-hour clock). Every status line to the user carries the elapsed time, for example `[12/45 min]`.
2. Create a branch (never `main` or `develop`). Create `sprint-events.json` at the project root (see "The events file" below).
3. Run Discover (below), or take the given brief.
4. Then restate the goal in one sentence and the demo you will show at the end. The sprint delivers a package, not only a build: the working app plus whatever polish the clock allows (see "Leftover time" below).
5. Copy `<setup>/orchestration/sprint/theme/` into the project (for example `src/theme/`). The story page needs it, and so does any UI. Its README also describes a hidden look picker.
6. Write the plan as at most 3 vertical slices, each runnable on its own and each naming the ACs it delivers. Slice 1 is the thinnest end-to-end path (a walking skeleton). Show it as the visible checklist.
7. Say who does the work, in one or two lines with the plan: which model builds (the orchestrator inline, or a builder), which model reviews, and why. When `routing` in `~/.orc/config.json` puts another tool first for a role, name that tool and, unless it is the sprint's reviewer, say the sprint is not using it, because sprint roles run in-session (see "Waived for the sprint"), so the user can ask for it. Say it again when a role changes hands mid-sprint.

## Discover (on the clock, before the slices)

The sprint starts by finding out what the client needs. The person driving the sprint (the user) leads it in one of two modes:

- **Live.** The interviewer or stakeholder is the client, and the user asks the questions. The AI may suggest questions and turn the user's notes into the document, but it never invents a requirement the client did not state. An assumption the user makes is written as an assumption, then confirmed or left open.
- **Practice.** The AI plays the client from a brief it keeps hidden. It answers in character and only what is asked, never volunteers the hidden criteria, and reveals the full hidden list at core complete, so the user can score how many they found.
  - **Source.** The hidden brief is an exercise the user has not read (pasted unread, or named as a file kept outside the project repo), or one the AI writes for the user's chosen stack.
  - **Storage.** Until the reveal it stays in the orchestrator's own context. If it must be a file, that file sits outside the project repo and outside the session scratchpad that agents share, is never named in a brief, and is never opened by an agent. It also stays out of `REQUIREMENTS.md` and the events file.
  - **Reveal.** At core complete, right after the last slice's commit and before the polish ladder, the AI shows the full hidden list and the score: hidden criteria found out of the total. Missed criteria are not built during the polish ladder. The sprint report and the story page include the score, and the hidden brief may be added to the repo as `docs/hidden-brief.md`, with that score.

The output is `REQUIREMENTS.md`:

- the client's goal in one sentence;
- who uses it;
- numbered acceptance criteria (`AC-1`, `AC-2`, and so on), each testable;
- assumptions, each marked confirmed or open;
- out of scope;
- open questions.

The user reads it back and the client agrees; record that agreement in the file. It is the sprint's first commit, with the subject "Requirements agreed".

**When the user gives a finished brief instead,** skip discovery: copy the brief into `REQUIREMENTS.md` marked "as given", commit it with the subject "Requirements as given", then run "Grill the brief" below. Say in the report that the requirements were given; never present a given brief as discovered.

**Traceability.** Each slice in the plan names the ACs it delivers. Test names or descriptions carry the AC id they prove (for example `AC-2: rejects an end time before the start`). The sprint report maps each AC to its code and test.

**Change requests.** A new or changed requirement mid-sprint updates `REQUIREMENTS.md` with a note of when and why, is recorded as an event, and gets a decision: in scope or deferred.

## Grill the brief (a given brief, before the slices)

A finished brief still has gaps, and finding them before building is part of the work the user is judged on. Read it against how the domain normally works, not only for what it leaves out: look for a rule that contradicts usual practice, a field a rule needs but no entity has, a limit that several records could pass together, a state nothing sets, and a word with two readings.

- **Ask one round of at most 4 questions**, through the tool's question prompt, before writing feature code. Ask only what would change the code, highest cost of a wrong guess first. Each question says what the brief says, what is unclear and what each answer changes, with your recommendation first. Fewer than 4 is fine; when nothing would change the code, say so and go on.
- **Keep the clock moving.** While the questions are open, do only work no answer can change: the project skeleton, the install, the theme copy.
- **Live:** mark the questions the user should put to the interviewer or client, worded so they can be read aloud. The user relays the answers.
- **Record it.** Each answer goes into `REQUIREMENTS.md` as a settled decision with who settled it, and as an event. A smaller gap, or a question left unanswered at the timebox mark, becomes an open assumption with the default you chose.

## The events file

`sprint-events.json` at the project root is a JSON array, recorded as things happen so the story is not rebuilt from memory afterwards. Each entry:

```json
{ "at": "2026-01-05T10:28:00-05:00", "kind": "correction", "title": "List lost items on reload", "detail": "Items were kept only in memory.", "caughtBy": "the refuter; the tests missed it", "fix": "Persist the list after each change.", "guard": "Regression test AC-1: keeps items after reload (<commit sha>)", "refs": ["<commit sha>", "AC-1", "src/list.js"] }
```

- Required: `at`, `kind` and `title`. `kind` is one of `requirement`, `decision`, `build`, `review`, `correction`, `milestone`.
- Optional: `detail`, `refs` (commit shas, AC ids, file paths) and `late` (`true` for an event noticed late).
- For a `correction`, also `caughtBy`, `fix` and `guard`. Write all three; `make-story.mjs` warns about a missing one, and the story page shows "not recorded" for a missing `caughtBy`.
- Append an entry when the event happens, with `at` read from the clock at that moment (ISO time with offset).
- An event noticed late is written with the time it was noticed plus `"late": true`. Never back-date one, and never reconstruct events afterwards from memory or `git log`.
- Commit the file with the next commit.
- A `correction` records what was wrong (`detail`), what caught it (`caughtBy`: a test, a refuter, a builder's read, the orchestrator's diff read, the client), how it was fixed (`fix`), and the guard added (`guard`, for example a regression test and its commit). Typical corrections: a refuter must-fix, a surviving mutant turned into a test, a defect a builder or reviewer found in earlier work, a failing run fixed, a requirement misunderstanding the client corrected.
- Name what actually caught it. If the tests missed it, say so; never credit the tests with a catch a review or a person made.

## Timebox

For the default 45 minutes, discovery ends by about minute 8 (about a sixth of the clock) and slice 1 by about minute 20 (about 45% of the clock); scale both for other clocks. When discovery is skipped for a given brief, the grill ends by about a ninth of the clock (minute 5 of 45) and slice 1 is due by about a third of it (minute 15 of 45).

| By | State |
|---|---|
| ~8 min | `REQUIREMENTS.md` agreed and committed (a given brief: copied and grilled by ~5 min); the slice plan written |
| ~20 min | Slice 1 runs end to end and is committed |
| Core done | The last slice is committed: note the time ("core complete at 32 min"), in practice mode reveal the hidden list and the score, then give the walkthrough and start the polish ladder |
| T-10 | Feature freeze: no new slices or code rungs, only fixes to what exists |
| T-5 | Final diff read done, app run once, committed |

If a slice is not done at its mark, cut its scope rather than move the mark. At T-10, an unfinished slice or rung is reverted or left behind a clear "not done" note, never shipped half-wired.

## Walkthrough: teach the user what was built

The agents can finish long before the user understands the result, and the user is the one who has to explain it and vouch for it. So the build is followed by a walkthrough written for the user, not for the repo's next reader. Give it as soon as the core is complete and the last slice's must-fixes are applied, before anyone asks the user a question about the code. The polish ladder runs while the user reads.

Write `WALKTHROUGH.md` from the code as committed, not from the plan or from memory, and show it in the chat in full; a path alone does not count. It takes about 5 minutes to read, in plain words, with every domain or technical term explained the first time it appears:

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

`WALKTHROUGH.md` holds only what anyone reading the repo may see. Practice questions, answers and coaching stay in the chat.

At T-5, bring the file up to date with what the ladder changed, line numbers included, and tell the user in a few lines what is different since they read it.

## Leftover time: the polish ladder

Finishing the slices early is not the end of the sprint: the clock is the budget, and the time left goes into making the work presentable. Climb the ladder in order, one commit per rung with a subject naming it, so stopping at any rung leaves a demoable, committed state. Skip a rung that does not fit the project.

1. **Review fixes.** Fix the refuters' logged should-fixes, each with a test (a redundant-test should-fix is folded or dropped instead).
2. **Edge-case tests.** The bad inputs and boundaries the refuters probed by hand become tests.
3. **API and usage docs.** The stack's usual form: OpenAPI or Swagger for a web API, `--help` text for a command-line tool, a `.http` file or a curl demo script.
4. **A small UI or mockup**, when it shows the work better: one page served by the app that drives the main flow, styled with the copied theme. Say in the report that it goes beyond the brief.
5. **README.** What it does, how to run and test it, the design decisions and trade-offs, and what would come next.
6. **Sprint report** (`SPRINT.md` or the README's last section): whether the requirements were discovered or given, each AC mapped to its code and test, the ACs met out of the total, in practice mode the hidden list revealed at core complete and the score (hidden criteria found out of the total), a timeline from `git log` (slice and rung commits with times), when the core was complete, the tests, the refuters' verdicts, the self-corrections from the events file, what was cut, and a plain statement of how AI was used and who drove. The rung also produces the story page, "How this was built". Write `story-meta.json` at the project root: `title`, `clock` (minutes), `start`, `deadline`, `coreComplete` (ISO times with offset), `acs` (each `{"id", "text", "status": "met" | "not met"}`), `tests` (`{"passed", "total"}`) and, in practice mode, `hidden` (`{"found", "total"}`, the score). Then run `node <setup>/orchestration/sprint/make-story.mjs --events sprint-events.json --meta story-meta.json --out docs/story.html`. It fills the template's `sprint-events` block with `sprint-events.json` as recorded and escapes it so no event text can break out of the block. It checks every event: `at` is an ISO time with an explicit offset (`Z`, `+HH:MM` or `-HH:MM`), `kind` is one of the six kinds, `title` is a non-empty string, and `late`, if present, is `true` or `false`. It checks the meta: `start`, `deadline` and `coreComplete`, if present, are ISO times with an offset; `acs`, if present, is an array of objects with a non-empty `id`, a string `text` and a `status` of exactly `"met"` or `"not met"`; `tests` and `hidden`, if present, hold non-negative integers, with `found` no more than `total`. On the first violation it exits 1 and names the field, such as `events[3].at`. A `correction` missing `caughtBy`, `fix` or `guard` gets a warning on stderr, and the page is still written. Open `docs/story.html` once to check it renders. The page loads nothing else, so it works opened from disk; adjust its theme link if the theme is not at `src/theme/`.

Rules for the ladder:

- Polish never changes behaviour the brief defines unless a test covers the change.
- Before rung 1, the last slice's refuter report is in and its must-fixes are applied (by the builder, resumed, or inline). A REWORK still pending for the last slice comes first: there is no next slice to queue it behind.
- Each rung gets the same treatment as a slice: a commit, and a refuter when it changes code (rungs 1 to 4). Docs-only rungs get the orchestrator's read.
- Builders for separate rungs (tests, a UI page, docs) own separate files, so parallel builders in their own worktrees can pay off here when 20 minutes or more are left; otherwise keep one builder.
- The freeze and the T-5 mark still hold. Stop starting code rungs at T-10. The docs-only rungs (README, sprint report) and the walkthrough update may be written between T-10 and T-5, since they record what exists rather than add to it.

## The loop, shrunk

- **Inline first.** The orchestrator does a slice itself when it is under ~10 tool calls. Most scaffolding (create the app, install, hello-world) is inline.
- **Builder.** One builder for the sprint, resumed for each slice so it keeps context (the tool notes say how to resume). Brief: Goal, Scope, May change, Must verify, Do not. Skip Known/Data/Board unless they matter. Builders run the smoke test for their slice only.
- **One writer at a time.** The orchestrator edits only while no builder is running.
- **Pipelining.** While the builder works on slice N+1, a refuter reviews slice N statically from its commit (`git show <slice-N sha>`), never from the working tree the builder is editing. Its targeted test runs after the builder stops, or in a checkout the orchestrator makes with `git worktree add <path> <sha>` and passes to the refuter.
- **Refuter.** Mid tier (a per-dispatch tier override; your tool notes say how), static read plus the slice's targeted test, report capped at 15 lines, must-fixes only (anything that breaks the demo, loses data, or is a security hole). Should-fixes and nits are logged, not actioned during the slices; they are the first rung of the polish ladder.
- **Refuter on another tool.** When `sprint.reviewer` is set in `~/.orc/config.json`, or the user names a tool or model for the reviews, that is the sprint's refuter; the user's word in the session wins.
  - Make it a checkout at the slice's commit (`git worktree add --detach <path> <sha>`) and, from there and in the background, run `node "<setup>/tools/orc.mjs" dispatch --tool <tool> --model <model> --role refuter --brief '<file>' --no-lint --timeout <seconds>` (leave out `--model` when none is set). Give it a timeout that ends before the next mark on the timebox, and never past T-10.
  - It cannot be resumed, so a second look is a new dispatch with the earlier report quoted in the brief.
  - When it cannot start, times out or returns no report, use the in-session refuter for that slice and tell the user in one line. A slice never goes unreviewed because a tool was missing.
- **Rework.** At most one REWORK round per slice. A REWORK for slice N is queued and sent to the builder when it finishes N+1. Anything left after that round the orchestrator fixes inline (with no builder running) or cuts.
- **Parallel builders.** Only with clean file ownership and their own worktrees (make each with `git worktree add`; the tool notes say how). Usually not worth the setup for the slices inside 45 minutes; the polish ladder is the exception above.
- **Tests.** During the slices, smoke and happy-path tests that prove the demo; edge cases wait for the ladder's rung 2. No full-suite runs until the end, and then only if the suite takes under 2 minutes.
- **Commit per slice.** Each green slice is a commit, so there is always a demoable state to fall back to.

## Waived for the sprint

Each of these is a standing rule that sprint mode turns off for this task only:

- the live board (Start/During/Finish writes): skip it, or write one card at the end if the user wants a record; ignore board-reminder hook markers during the sprint;
- the standards setup before the first build: use the language's common conventions and say so;
- scouts and researchers: the orchestrator greps and reads docs inline;
- the inline threshold: ~10 tool calls instead of ~5;
- marching-orders items 6 to 11 in a brief (a headless `orc dispatch` then needs `--no-lint`), so `routing` is not consulted: sprint roles run in-session, except a refuter set by `sprint.reviewer` or named by the user;
- the Light/Full pre-PR review (the review panel, `review/PROCEDURE.md`): replaced by the per-slice refuter and the orchestrator's diff read; run the review panel after the clock if the work will ship;
- the 2-round REWORK limit: it is 1;
- the end-of-task full suite when it takes 2 minutes or more;
- live-app verification by its own builder, worktree and DB copy: the orchestrator runs the app once itself, on a local or throwaway database;
- the cost log before reporting done: write a short one afterwards, outside the clock, if wanted;
- the durable-rules question and the handoff doc.

## Never waived

- The orchestrator reads the final diff before calling it done.
- The user gets the walkthrough, even when the core finishes late: cut polish rungs before cutting it. With under 10 minutes left, sections 1, 3 and 4 are enough.
- The app is run once, for real, before the deadline.
- No commits to `main` or `develop`; PRs are drafts.
- Confirm anything destructive or outward-facing.
- No migrations against a non-local database.
- No secrets in the code or the commit.

## Finish (T-5)

Normally, the sprint ends at T-5, not when the slices land; a sprint that is recorded somewhere (such as a practice log) is recorded as finished then.

When every rung of the polish ladder is done before T-5, the sprint may end then rather than idle, and the report says so. The T-5 gates still come first: the final diff read, the one real run of the app and the commit.

Report in under 10 lines: what works (the demo steps), the ACs met out of the total, in practice mode the score revealed at core complete (hidden criteria found out of the total), the polish rungs done, what was cut, known defects (the should-fixes not fixed), the branch and the last commit, when the core was complete and the total elapsed time. Point to the package: the walkthrough and whichever of the README, the sprint report, the story page and a UI exist.

## Before the clock starts (optional prep)

Permission prompts cost minutes under a clock. Before a timed session, have the toolchain installed and pre-approve the stack's read-only and build commands in the tool's permission settings (your tool notes say where, and what else speeds up a timed session).
