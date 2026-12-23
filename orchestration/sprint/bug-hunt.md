# Bug hunt: a sprint in an existing code base

A sprint whose job is to trace bugs in code somebody else wrote, fix them at the root and cover them with tests, such as a live interview round on a legacy code base. Everything in [`../sprint.md`](../sprint.md) still holds except what this file replaces.

Why it is separate: a normal sprint starts from an empty folder and is judged on what it builds. A bug hunt starts from code that already half works, and is judged on finding the real cause, changing little and proving the fix.

## What it replaces

| In `sprint.md` | In a bug hunt |
|---|---|
| Discover, Grill the brief | Baseline, then Map and rank (below) |
| Slices and ACs | Bugs, worked one at a time in ranked order. Use the ticket's id, else `BUG-1`, `BUG-2` |
| The Timebox table | The clock below |
| The theme copy and the story page | Skipped |
| `REQUIREMENTS.md`, `WALKTHROUGH.md`, the sprint report | One `NOTES.md` (below) |
| `sprint-events.json` at the project root | The same file, kept outside the repo |
| The polish ladder | "Time left over" below |

The repo belongs to someone else. Follow its conventions for code, tests and commits, and add no file to it beyond tests and `NOTES.md`. When it already has a `NOTES.md`, ask for another name.

## The clock

| By | 45 min | 60 min | 90 min | State |
|---|---|---|---|---|
| a fifth | 9 | 12 | 18 | Baseline recorded, map written, bugs ranked |
| 70% | 31 | 42 | 63 | Last bug fixed and committed; start no new bug after this |
| five sixths | 37 | 50 | 75 | End-to-end tests in, full run done. This is the freeze: it replaces T-10 |
| T-5 | 40 | 55 | 85 | Final diff read, app run once, `NOTES.md` up to date, committed |

Between the freeze and the end the user goes over the result, so they can explain each fix. The marks do not move: cut the lowest-ranked bug instead.

## 1. Baseline

Before changing anything:

- Read the repo's README, its contributor or agent instructions, and the tickets.
- Build it, run the existing tests, and start the app once. Record what was already red, skipped or flaky, so nobody mistakes it for your change later, and so a green run at the end means something.
- Point it at a local or throwaway database. When the configuration names a shared one, stop and ask.
- When it does not build, that is the first bug.

## 2. Map and rank

- Write the map in `NOTES.md`, half a page at most: the entry points, the main flow from request to stored data as `file:line`, where data is written, and what the tests cover.
- List the bugs with the harm each does, worst first: lost or wrong data, money, access to someone else's data, a crash, a wrong display. The user confirms the order.
- **When nobody lists the bugs,** look for them: walk the main flows in the running app, then read the skipped tests, the error handling, the code that writes data and the code that checks access. Mark each one "suspected" until it is reproduced.
- Ask one round of at most 4 questions, as "Grill the brief" describes, about behaviour that could be intended. Old code often does something odd on purpose.

## 3. One bug at a time

1. **Reproduce** it by hand or with a request, with real values. When about an eighth of the clock has gone on one bug (6 minutes of 45, 8 of 60) and it still does not reproduce, say so, write down what was tried, park it and take the next.
2. **Trace the root cause:** follow the value to the line where it first goes wrong, and name what rules out the other explanations. The place where the symptom shows is often not the cause.
3. **The user confirms the cause** before any fix. Give it in two or three plain sentences: what goes wrong, where (`file:line`), and the fix you recommend. The user may approve several at once.
4. **Write the failing test** at the lowest level that shows the bug, and run it. It must fail for the reason in step 2, not from a setup error. When the code cannot be tested as it stands, make the smallest opening that allows it and say so. When the code around the fix has no tests, first pin down its present behaviour with one or two.
5. **Fix the cause** where every caller passes through, with the smallest change that does it. Grep the callers first.
6. **Look for the same mistake elsewhere.** The same bug in a sibling path is part of this fix; a different bug goes on the list.
7. **Run** the new test and the tests around it. Commit the test and the fix together, with the bug's id in the subject.

Rules for every fix:

- No clean-up, renames, reformatting or package upgrades in a fix commit. Write the idea in `NOTES.md` as a follow-up.
- Never weaken, skip or delete an existing test to get a green run. When a test asserts the bug, change it, and say why in the commit.
- "Works as intended" and "not worth the risk now" are valid outcomes, with the reason in `NOTES.md`.

## 4. End-to-end tests

- Add one for each fixed bug a user would see in the interface, and none for the rest: the unit test already guards those.
- Use the framework the repo has. When it has none, ask before adding one (Playwright is a good default), in its own test project.
- Wait for a visible state, never a fixed time. Each test makes its own data and does not depend on another test having run.
- Confirm each one can fail: run it with the fix taken out, in a throwaway checkout.
- Then run the full unit suite and the end-to-end suite fresh, and compare with the baseline. When the full run will not fit the clock, run what covers the changed code and say what was not run.

## Agents

- **Investigate in parallel, fix one at a time.** While you reproduce the first bug, up to 3 `debugger` agents can each trace another. Their brief says: read only, edit nothing, do not start the app or a test run, and return the likely cause as `file:line` with the evidence, the callers, what was ruled out, and the test that would prove it. Label it a lead until you have reproduced it.
- **Check a lead yourself.** Read the lines it names before you show it to the user.
- **One writer.** Fixes are usually small enough to do inline; otherwise one builder, resumed for each bug.
- **Review each fix** as `sprint.md` describes for a slice, from its commit. The brief asks for three things on top: is this the cause or only the symptom, does the test fail without the fix, and which caller does the change break.

## NOTES.md

One page a maintainer would want to read:

- the map;
- a table of the bugs: id, symptom, root cause (`file:line`), fix, the test that guards it, commit, and status (fixed, declined, parked);
- the baseline and the final test run, side by side;
- what was noticed and left alone, with the risk of each;
- how AI was used and who decided what.

It takes the walkthrough's place as the file, not as the step. Before the end, go through each fix with the user in the chat: what went wrong, why the change belongs there, and what it does not cover. Then offer the check that it landed, unless they are live with an interviewer.

## Time left over

When the full run is green before the freeze, use the time in this order, one commit each. Start none of it after the freeze, and give the time after the freeze to the walkthrough:

1. The reviewers' logged should-fixes, each with a test.
2. Edge cases beside each fix: empty, zero, duplicate, two at once, another tenant's record.
3. Mutation testing on the changed lines only, as the ladder in `sprint.md` describes.

Before the 70% mark, the next bug on the list comes ahead of all three.

## Report

In under 10 lines: bugs fixed, declined and parked; tests added at each level; the baseline against the final run; the riskiest thing left; the branch and last commit; the elapsed time.
