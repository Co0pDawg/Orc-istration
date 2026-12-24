# Orchestration Cost Log

Scope: one record per orchestrated task (a session where the orchestrator dispatched roster agents: scouts, researchers, builders, refuters, debuggers, or the `review-*` panel). The analog of the pre-PR review calibration log: it captures what each dispatch cost and whether it earned its keep, so the roster and the marching orders can be tuned on data after a few rounds.

## Where

`~/.orc/log/<date>-<project>-<slug>.md` (`ORC_DATA_DIR` when set), from `orchestration/log/TEMPLATE.md` in the setup checkout. User-level, not in any repo — the roster applies to every project. `node tools/orc.mjs costlog --session <id>` drafts a record from the board, the session transcript and the dispatch ledger (`docs/cli.md`).

The cost log records live tasks. To measure a change to the builder or refuter role, a rule or a model tier before keeping it, run the replay benchmark on fixed cases: `bench.md`. Unattended runs of labelled GitHub issues, outside any orchestrated task and the board, are `queue.md`.

What the task changed in the code, for the owner to review, is not in this log: that is the change report, `change-report.md`.

## How a dispatch ends

Keep three things apart, in the cost log, on the board and in what you tell the user:

- **The report**: what the agent said: a builder's DONE, BLOCKED, PARTIAL or QUESTION, a refuter's ACCEPT or REWORK, a scout's locations. Only a report settles a dispatch, and a reported failure stays a failure.
- **The run ended**: the tool says the agent finished. A run that ended without a report is `no report`, never DONE and never a verdict.
- **The process is gone**: the tool or the process list shows it. Until then a quiet or timed-out agent may still be running, and nothing else writes in its tree (rulebook, Test runs).

In the Result column, write the report, or how the dispatch ended without one: `no report (exited)`, `no report (timed out)`, or `unknown (may still run)` when not even the end is proven.

## Record format

Header lines: Date, Project, Branch, Task (ticket or one line), Outcome (shipped / partial / abandoned, and what verification passed).

One table row per dispatch, in dispatch order. The per-dispatch table is mandatory in every log, even when tokens are known only per card; a `## Per card` table (one row per board card) may follow it as a supplement, never instead of it. A resumed agent (a rework sent to the same agent; your tool notes say how to resume one) is one row in a `costlog` draft that read the transcript, because the transcript is one per agent; in a log written by hand it is its own row with the token delta, not the cumulative figure the resume notification reports (or, when the tokens are only known on the first row, `(in <row #>)`). A `costlog` draft also has a `Start` column (the dispatch time) after `Card`; a log may keep or drop it.

| Column | Meaning |
|---|---|
| # | dispatch order |
| Agent | roster name (`scout`, `researcher`, `builder`, `refuter`, `debugger`, a `review-*` agent) or `orchestrator` for inline work |
| Model | as run |
| Purpose | one line |
| Card | the board card the dispatch worked on, or `-` |
| Tokens | the agent's context when it finished plus its last answer, as the completion notification and `costlog` both give it (a routed Codex run: uncached input plus output; Antigravity: its own total). It is a size, not a bill: price is the `Orchestrator share` line's job. One of: an integer; `~N`, `Nk` or `N.NM` when approximate; `n/a (<why>)`; `see card` when the board holds them only per card and the `## Per card` table has that card's number; `(in <row #>)` for a resumed agent whose tokens are counted on that earlier row |
| Tools | tool uses |
| Time | wall clock, minutes |
| Result | a status word, then free text: a builder's `DONE`, `BLOCKED`, `PARTIAL` or `QUESTION`; a refuter's `ACCEPT` or `REWORK`; a review agent's own verdict (`approved`, `needs changes`, `informational`); for a dispatch that ended without a report, `no report (exited)`, `no report (timed out)` or `unknown (may still run)` (see How a dispatch ends). Where one row holds a verdict and then a later outcome, the first status word is the verdict: `REWORK (2 must-fix), accepted inline after`. A scout's, researcher's or debugger's report has no status word; write what came back (rows located, the root cause) |
| Value | `earned` / `marginal` / `waste` plus the reason — the verdict column. `earned` = the output changed what the orchestrator did next or caught a real defect; `marginal` = correct but the orchestrator could have done it in under five tool calls; `waste` = wrong, ignored, or duplicated |

Below the table:

- **Totals** — tokens and wall clock across dispatches, plus an `Orchestrator context: <start>k → <end>k` line and an `Orchestrator share: <n>% of cost` line. `costlog` reads both from the session transcript. Asking the orchestrator to copy them off the status line never worked, because it cannot see the status line, and most records said `not read`. The share is of cost at API list prices, since the orchestrator rereads a large cached context every turn and a token sum would count that at full weight. A tool with no transcript writes `unmeasured (<tool>)`. `costlog check <file>` fails a log with a `TODO`, a dispatch without a token count, or either of these lines missing (a tool with no transcript needs no share line).
- **Loop signal** — what the builder→refuter loop actually caught. This is the precision/recall analog. Each line starts with its label, then a number or a fixed word, so a tool can read it; any prose goes after ` - `:
  - `- Spec defects found by builder: <none | list>`
  - `- Refuter must-fixes: <n> confirmed, <n> rejected`
  - `- REWORK rounds: <n>` (digits first: `2 - one builder round, one accepted inline`)
  - `- First-pass ACCEPT: <n> of <n> tasks`
  - `- SPEC VS INTENT entries: <n>`
  - `- Escaped defects: <n | none | not yet known>` — defects found after the loop accepted. `none` means the second review and the in-game check ran and found nothing; `not yet known` means they have not run yet (say which after ` - `), and the cost log writer replaces it once they have. Below it, one sub-bullet per defect: `  - found by <codex second review | review panel | later refuter | orchestrator | user in game | other>; lane <lane or none>: <what>; missed because <why>`.
  - `costlog` counts `REWORK rounds` and `First-pass ACCEPT` from the refuters' verdict lines on the cards (`board.md`, "Verdict lines"); the other lines come from the reports.
- **Spec misses** — anything the orchestrator's marching orders got wrong that cost a dispatch or a rework round. These are the source material for tightening the marching orders in the rulebook (`core/AGENTS.md`).

## First review (2026-09-15, 13 records)

~14.5M subagent tokens, ~110 dispatches; 80 earned / 9 marginal / 4 waste. Opus ~75% of spend. Refuters earned in 6 of 7 runs but twice missed requirement-level defects the pre-PR review agents caught. Scouts were half marginal (overlapping briefs; design questions). All 4 wastes were rate-limit deaths or a wrong-cwd dispatch. Changes made: the orchestrator-context line, Opus fan-out cap of 3, scouts for locations only, data-precondition line in the marching orders.

## Review questions

Run a review every 10 records or so (the same cadence as re-testing single-incident rules, `docs/rulebook-notes.md`). Answer each question from the records since the last review; every one is a yes/no or a number, so the review takes minutes, not a session.

1. **Did the orchestrator's share stay under target?** Read the `Orchestrator share` lines. Target: the orchestrator under 20% of the task's cost. A record missing the line failed the format, unless its context is `unmeasured (<tool>)`.
2. **Did any dispatch die on a rate or session limit?** Target: zero. If any, was the cap of three high-tier agents in flight broken, or is the cap too high?
3. **Did defects escape the loop?** Count the Escaped defects sub-bullets. For each, did the marching orders carry the data precondition and the intent? If they did, the refuter missed it; if not, the spec did.
4. **Are scouts worth keeping?** Value column for scouts. If half or more are `marginal`, replace scouts with the orchestrator's own grep.
5. **Is the researcher still earning?** If every researcher row is `earned`, look for builder work that was really research (reading before editing) and move it down a tier.
6. **Refuter precision.** Must-fixes confirmed vs. rejected, and REWORK rounds per task. If a second REWORK round ever changed nothing, drop to one round.
7. **Where did builder tokens go?** For each builder, was the spend dominated by the edit, by verification, or by rediscovery of something the spec should have stated? If rediscovery appears, the Known line is underused.
8. **Spec misses by category** (wrong precedent, missing test guidance, contradicting rules across specs, wrong cwd or worktree, CRLF or tooling, intent the spec dropped). Which one is recurring? That is the next marching-orders line.
9. **Wastes.** List every `waste` row and its cause. Any cause that appears in two reviews gets a rule.
10. **Open anomalies.** Read the `open` lines of the anomaly log (below). Promote each one that has met its row's threshold, drop each one that is stale, and set the status on both.

Write the answers as a dated section under **First review** and log which questions produced a change.

## Reviewing the data

After roughly five records, read the `Value` column per agent type and the Spec misses across records. Questions to answer: which agent type is most often `marginal` (candidate for a cheaper model or for inlining); whether refuters find defects the orchestrator's own diff read did not; whether scout fan-out beats one researcher; and whether builder cost is dominated by verification (Playwright runs) rather than the edit.

## Anomaly log

Scope: something that went wrong or behaved oddly and that no existing rule covers, in any session (orchestrated, inline or sprint). The cost log takes only orchestrated tasks, the review calibration log takes only review-panel findings, and `docs/rulebook-notes.md` takes an incident only once it has a rule. Without a holding place, an oddity is either lost or turned into a rule on one sighting.

`anomalies.md` in the folder that holds the cost logs (`~/.orc/log/`, or `$ORC_DATA_DIR/log/`): one append-only file, local and untracked. One line per entry:

`<date> | <project> | <what happened> | <what was expected> | <how it was caught> | <status>`

Status is `open`, or a closed one: `ruled` (name the rule), `tooled` (name the guard, tool or skill), `memory`, `dropped` or `closed` (settled some other way). A repeat that is to be promoted or fixed says `due for <what>` in its line, and `orc doctor` warns about each such line until a closed status ends it, at the start of its last sentence, or last after a colon or in the last column, with an optional note in parentheses. Something an existing rule already covers is not an anomaly: it goes in the cost log's Spec misses or Escaped defects.

Before adding a line, search the file for the same cause. A second occurrence is promoted, and what it becomes depends on what repeated. The one exception is a procedure: it becomes a skill on the third explanation, so a procedure explained twice stays `open`.

| The repeat is | It becomes |
|---|---|
| A constraint the tool can enforce (a command, a path, a branch) | A deny rule, hook or CI check, which holds without being read |
| A constraint no tool can enforce ("never do X") | A rulebook line in plain words with its reason, and its incident in `docs/rulebook-notes.md` |
| Something a script can check | A guard or a tool |
| A multi-step procedure the user explains a third time | A skill |
| A personal preference | A memory or a standing preference |

A single occurrence is promoted at once only when the consequence was severe: lost data or work, or something that left the session (a push, a post, a message). A repeated one-line instruction becomes a rule or a memory, not a skill, because every skill's description loads into every session.
