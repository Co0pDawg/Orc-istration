# Sprint report

A timed, AI-assisted build of the "Room booking form" practice exercise (TypeScript, browser front end) against a 45-minute clock.

> **Copied from the sprint's own repo (not public) on 2026-12-02.** The text is the report as it stands in that repo (written at the end of the sprint, with the note below added the next day); only this note and the link to the usage doc changed. The source files, commits and branches it names are in that repo. [`screenshot.png`](screenshot.png) shows the page with the later theme applied.

> **Note (added after the sprint):** this report covers the timed build only, on the branch `sprint/booking-form` up to commit `eacec1b`. The shared theme and look picker on the branch `showcase/theme` were added later, outside the clock, and are not part of the times below.

| | |
|---|---|
| Clock | 45 minutes, started 7:13:26 PM, deadline 7:58:26 PM |
| Core complete | 3 min 20 s (all three slices committed) |
| Polish complete | 12 min 19 s (all six polish steps, plus a Lighthouse audit) |
| Tests | 40 passing in 5 files (`npm test`) |
| Reviews | 4 independent reviews, all ACCEPT, 0 must-fixes |
| Lighthouse (desktop) | Accessibility 100, Best Practices 100 |

## The brief

A community hall rents out three rooms by the hour. Build a single-page booking form: pick a room, a date and a time range, see whether the slot is free, and book it. Keep bookings in the browser or a small mock API, show clear validation messages, and keep the form usable with a keyboard.

| Acceptance criterion | Where it is met | How it is tested |
|---|---|---|
| Refuses an end time at or before the start, and a past date, with a visible message | `src/rules.ts` `validateTimes`, messages under each field | `tests/rules.test.ts`, `tests/ui.test.ts` |
| An overlapping slot for the same room shows as taken and blocks submission | `src/rules.ts` `findConflict`, the availability line, the submit guard | `tests/overlap.test.ts`, `tests/ui.test.ts` |
| A successful booking appears in that room's upcoming list | `src/main.ts` `renderList` | `tests/ui.test.ts` |
| Every field has a label; the whole flow works by keyboard | Native controls, `<label for>`, focus moves to the field to fix | `tests/ui.test.ts`, checked by hand in Chrome |
| Tests cover the overlap rule and time validation; one command starts the app | `npm test`; `npm run dev` | The suite itself; the app was run in Chrome |

## Timeline

Times are commit times, measured from the start of the clock.

| Elapsed | Commit | Step |
|---|---|---|
| 1:02 | `e78d151` | Slice 1: form skeleton (labelled fields, localStorage, list per room) |
| 2:34 | `2226d86` | Slice 2: time validation |
| 3:20 | `ee4dd70` | Slice 3: overlap check (**core complete**) |
| 5:04 | `8696de8` | Polish 1: review fixes (stored data checked, failed saves reported, other tabs picked up) |
| 6:11 | `547a1fd` | Polish 2: edge-case tests (the real page in jsdom, driven like a keyboard user) |
| 6:37 | `2deb137` | Polish 3: usage docs (`docs/USAGE.md` in the sprint's own repo, which is not published) |
| 8:43 | `4e96af3` | Polish 4: day timeline (beyond the brief), built in parallel in its own worktree |
| 9:10 | `55a54f1` | Test for a defect found during polish (see below) |
| 9:43 | `801fbc0` | Polish 5: README with screenshot |
| 10:33 | `430ee0a` | Review fixes for the day timeline |
| 11:41 | `0b7f479` | Lighthouse audit fix |
| 12:19 | `92aea58` | Polish 6: sprint report (this file) |

## Reviews

Each slice, and the day timeline, got a separate review: a reviewer agent read the commit, reran the tests in a throwaway checkout, and tried small code mutations to see whether the tests noticed.

| Reviewed | Verdict | Logged suggestions | Fixed in polish |
|---|---|---|---|
| Slice 1 | ACCEPT | 5 | 4 (the 5th was guidance for slice 3, followed) |
| Slice 2 | ACCEPT | 5 | 2 (an untested boundary, now tested; markup indentation) |
| Slice 3 | ACCEPT | 3 plus 2 nits | 3 plus 1 nit (interface tests now exist) |
| Day timeline | ACCEPT | 3 plus 2 nits | 3 plus 1 nit (clipped labels get a tooltip); the other nit was checked in the browser |

Each mutation a reviewer saw survive now makes a test fail, except two the reviewers judged equivalent or unreachable from the page.

**A defect found during polish.** The first polish commit used a scripted text replacement that matched more lines than intended. It pasted the "another tab" storage listener into the submit and room-change handlers, so every submit or room change added another listener. The tests stayed green. The builder agent working on the day timeline noticed it, reported it and removed the copies. A regression test (`55a54f1`) now fails on the faulty version. Lesson: a bulk replacement needs a check that it matched exactly once.

## What was cut or left as known limits

- **Bookings live in one browser.** Two tabs that submit the same slot at the same instant could both succeed; a server would need to check again inside a transaction. Another tab's bookings are otherwise picked up at once.
- **Any minute is accepted**, although the hall rents by the hour.
- **The date picker's minimum** is set when the page loads, so a page left open past midnight still offers the previous day. Submitting it is still refused.
- **Field messages are not live regions.** After a refused submit, focus moves to the field and its message is read with it, rather than being announced.
- **A stored booking with malformed times** passes the load check, which only checks field types. The overlap check and the timeline then ignore it.
- **The SEO robots.txt audit fails** only because the dev server returns the page for every path. It does not apply to a local app.

## How AI was used, and who drove

The candidate chose the exercise and a folder to keep the result in, then started the clock. From then on, Claude Code ran the build without further input:

- **Orchestrator (Claude Opus 5.5).** Planned three vertical slices, wrote the slices and most of the polish itself, ran the app in Chrome through DevTools, read every diff, and wrote the docs.
- **One builder agent (Claude Opus 5.5).** Built the day timeline in a separate git worktree while the orchestrator wrote the tests and docs; the orchestrator then cherry-picked its commit.
- **Four reviewer agents (Claude Sonnet).** Each slice and the timeline got an adversarial review with test reruns and mutation checks. A reviewer never saw its own work.

The candidate wrote no code in this run. The procedure followed is the sprint mode of [Orc-istration](https://github.com/Co0pDawg/Orc-istration): a fixed clock, at most three slices, a review per slice, then a "polish ladder" for the leftover time (review fixes, edge-case tests, docs, a small UI, README, this report).

## Why it ended early

All six polish steps were finished at 12 minutes 19 seconds, so the build stopped there rather than idling to the five-minute mark. Anything more, such as cancel and edit or a server API, would add features beyond the brief, not polish.
