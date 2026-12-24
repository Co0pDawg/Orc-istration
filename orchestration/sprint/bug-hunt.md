# Bug hunt: a sprint in an existing code base

A sprint whose job is to trace bugs in code somebody else wrote, fix them at the root and cover them with tests, such as a live interview round on a legacy code base. Everything in [`../sprint.md`](../sprint.md) still holds except what this file replaces.

Why it is separate: a normal sprint starts from an empty folder and is judged on what it builds. A bug hunt starts from code that already half works, and is judged on finding the real cause, changing little and proving the fix.

## What it replaces

| In `sprint.md` | In a bug hunt |
|---|---|
| Discover, Grill the brief | Baseline, then Map and rank (below) |
| Slices and ACs | Bugs, worked one at a time in ranked order. Use the ticket's id, else `BUG-1`, `BUG-2` |
| The Timebox table | The clock below |
| The theme copy | Skipped |
| `REQUIREMENTS.md`, `WALKTHROUGH.md`, the sprint report | One `NOTES.md` (below); the story page stays an option: run `make-story.mjs` after `finish`, with `--events`, `--meta` and `--out` all naming full paths in the record folder, never in the repo |
| The sprint record (`sprint-log.mjs`) | Kept outside the repo, because that belongs to someone else: in `.orc/sprints/<yyyy-mm-dd>-<repo>` under the home folder. Start it with `--kind bug-hunt`, and pass `--dir` with that folder's full path (not `~`) on every command. One `item` per bug (stages: `Reproduce, Cause, Fix, Review`; `--cut --note` for parked or declined bugs); catches as `correction` events; `tests` after baseline and final runs; `finish` at T-5 |
| The polish ladder | "Time left over" below |
| The Walkthrough section, its timing included | The walkthrough under "NOTES.md" below. Only "check that it landed" carries over |
| No full-suite run until the end, and only under 2 minutes | One at the baseline and one before the freeze, whatever the suite takes, as long as it fits the marks |
| The Finish report | "Report" below |

The repo belongs to someone else. Follow its conventions for code, tests and commits. Add only what a fix needs, its tests, an approved test framework and `NOTES.md`; keep `sprint-log.mjs` output outside the repo (under `~/.orc/sprints/`). When it already has a `NOTES.md`, ask for another name.

## The clock

| By | 45 min | 60 min | 90 min | State |
|---|---|---|---|---|
| a fifth | 9 | 12 | 18 | Baseline recorded, map written, bugs ranked |
| 70% | 31 | 42 | 63 | Last bug fixed and committed; start no new bug after this |
| five sixths | 37 | 50 | 75 | Every review back and its must-fixes in, every end-to-end test in, then a full run on that last commit. This is the freeze: it replaces T-10 |
| T-5 | 40 | 55 | 85 | Final diff read, app run once, change report shown, `NOTES.md` up to date, committed. The sprint is recorded as finished |

The user goes over each fix as it lands, not only at the end. The walkthrough starts at the freeze, while the orchestrator does the T-5 work, and may use the last five minutes, when nothing is edited any more.

The marks do not move: cut the lowest-ranked bug instead. After the freeze the only code change allowed is a must-fix from a late review, followed by a fresh run of the tests that cover it. When there is no time for both, revert that bug's commit instead, with any later commit that builds on it, run those tests on the result, and mark the bug parked. Stop waiting for reviews two minutes before T-5: the orchestrator reads that fix itself, and `NOTES.md` says it had no second review. A must-fix that comes later still is reported, not fixed. A defect the orchestrator finds in the final diff read follows the same rule: fix and rerun, or revert.

## 1. Baseline

Before changing anything:

1. Read the repo's README, its contributor or agent instructions, and the tickets.
2. **Check what it connects to, before running anything.** Read the configuration of the app and of the tests: databases, queues, mail, payments, any outside service. Point each at a local or throwaway one. When something names a shared one, stop and ask, because a test run or an app start can write to it or migrate it. Repoint with environment variables or an untracked override, never an edit to a tracked file that could reach a commit. **Every other checkout** (a reviewer's, a throwaway one) starts from the committed configuration: apply the same override there and check it before anything runs, and put it in each reviewer's brief.
3. Build it. When it does not build, that is the first bug, and the failed build is its failing test: find the cause, have the user confirm it, fix it, commit, then go on with this list.
4. Run the existing tests and start the app once. Record what was already red, skipped or flaky, so nobody mistakes it for your change later, and so a green run at the end means something. Run a slow suite in the background while you write the map; when it will not finish by the first mark, run the areas the tickets touch (with no tickets, those that cover the main flow) and record what was not run.

## 2. Map and rank

- Write the map in `NOTES.md`, half a page at most: the entry points, the main flow from request to stored data as `file:line`, where data is written, and what the tests cover.
- **When nobody lists the bugs,** look for them first: walk the main flows in the running app, then read the skipped tests, the error handling, the code that writes data and the code that checks access. Mark each one "suspected" until it is reproduced.
- List the bugs with the harm each does, worst first: lost or wrong data, money, access to someone else's data, a crash, a wrong display. The user confirms the order.
- Ask one round of at most 4 questions, as "Grill the brief" describes, about behaviour that could be intended. Old code often does something odd on purpose.
- **When the repo has no unit tests or no end-to-end tests,** use one of those questions to ask whether to add what is missing (the stack's usual unit test framework; Playwright for end-to-end). With a yes, install each in its own test project in the background now, with one opening test, and commit it on its own before the first fix. With a no, prove each fix by hand as section 4 describes.

## 3. One bug at a time

1. **Reproduce** it by hand or with a request, with real values. When about an eighth of the clock has gone on it (6 minutes of 45, 8 of 60, 11 of 90) and it still does not reproduce, say so, write down what was tried, park it and take the next.
2. **Trace the root cause:** follow the value to the line where it first goes wrong, and name what rules out the other explanations. The place where the symptom shows is often not the cause. When the same amount of time again has gone and the cause is still not clear, tell the user what is known and let them choose: go on, or park it.
3. **The user confirms the cause** before any fix. Give it in two or three plain sentences: what goes wrong, where (`file:line`), and the fix you recommend. The user may approve several at once. Where your tool notes say a chat message cancels running agents (Antigravity), wait for the agents before you ask.
4. **Write the failing test** at the lowest level that shows the bug, and run it. It must fail for the reason in step 2, not from a setup error. When the code cannot be tested as it stands, make the smallest opening that allows it and say so. When the code around the fix has no tests, first pin down its present behaviour with one or two. When a user would see the bug, write its end-to-end test now too (section 4).
5. **Fix the cause** where every caller passes through, with the smallest change that does it. Grep the callers first.
6. **Look for the same mistake elsewhere.** The same bug in a sibling path is part of this fix; a different bug goes on the list.
7. **Run** the new tests and the tests around them. Commit the tests and the fix together, with the bug's id in the subject, and tell the user in two lines what changed.

Rules for every fix:

- No clean-up, renames, reformatting or package upgrades in a fix commit. Write the idea in `NOTES.md` as a follow-up.
- Never weaken, skip or delete an existing test to get a green run. When a test asserts the bug, change it, and say why in the commit.
- "Works as intended" and "not worth the risk now" are valid outcomes, with the reason in `NOTES.md`.

## 4. End-to-end tests

- Write one with each fix whose bug a user would see in the interface, and none for the rest: the unit test already guards those.
- Use the framework the repo has, or the one approved in section 2. With neither, check each bug by hand in the running app before and after the fix, and write the steps and both results in `NOTES.md`.
- Wait for a visible state, never a fixed time. Each test makes its own data and does not depend on another test having run.
- Confirm each one can fail: write it before the fix and watch it fail. When the fix came first, run it with the fix taken out, in a throwaway checkout.
- Before the freeze, run the full unit suite and the end-to-end suite on the last code commit, and compare with the baseline. When the full run will not fit the clock, run what covers the changed code and say what was not run.

## Agents

- **Investigate in parallel, fix one at a time.** While you reproduce the first bug, up to 3 `debugger` agents can each trace another. Their brief says: read only, edit nothing, do not start the app or a test run. It asks for a **static lead** (the role's name for this): the likely cause as `file:line`, the evidence, the callers, what was ruled out, and the test that would prove it. It stays a lead until you have reproduced it.
- **Check a lead yourself.** Read the lines it names before you show it to the user.
- **One writer.** Fixes are usually small enough to do inline; otherwise one builder, resumed for each bug.
- **Review each fix** as `sprint.md` describes for a slice, from its commit. The brief asks for three things on top: is this the cause or only the symptom, does the test fail without the fix, and which caller does the change break. A fix of only the symptom, a test that passes without the fix, and a broken caller are each a must-fix here.

## NOTES.md

One page a maintainer would want to read:

- the map;
- a table of the bugs: id, symptom, root cause (`file:line`), fix, the test that guards it, commit, and status (fixed, declined, parked);
- the baseline and the final test run, side by side;
- what was noticed and left alone, with the risk of each;
- what the reviews caught, how AI was used and who decided what.

It is the repo's own short record: one table row per bug, with no risk rating and no code. Those are in the change report ("Report" below), which stays out of the repo.

It takes the walkthrough's place as the file, not as the step. From the freeze, go through each fix with the user in the chat, riskiest first: what went wrong, why the change belongs there, and what it does not cover. When time is short, cover the riskiest one or two. Then offer the check that it landed, unless they are live with an interviewer.

## Time left over

Before the 70% mark, the next bug on the list comes first. Between that mark and the freeze, once the reviews are in, use the time in this order, one commit each, and stop early enough for the full run to come after the last one:

1. The reviewers' logged should-fixes, each with a test.
2. Edge cases beside each fix: empty, zero, duplicate, two at once, another tenant's record.
3. Mutation testing on the changed lines only, as the ladder in `sprint.md` describes.

A change to product code here is reviewed like a fix, so start one only when its review can be back before the freeze. Changes that touch only tests get the orchestrator's own read.

## Report

Give the change report as "Finish" in `sprint.md` says, after the app run and before T-5, with one item per fixed bug and its id in `ids`. A declined or parked bug has no code to show: it goes in the summary below. A hunt that changed no code has no change report.

Then a summary in under 10 lines: bugs fixed, declined and parked; tests added at each level; the baseline against the final run; the riskiest thing left; the branch and last commit; the elapsed time.
