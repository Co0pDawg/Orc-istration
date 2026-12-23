# Cost log: <YYYY-MM-DD> <project> <slug>

- Date: YYYY-MM-DD
- Project: <project>
- Branch: <branch>
- Task: <ticket or one line>
- Outcome: <shipped | partial | abandoned> — <what verification passed>

| # | Agent | Model | Purpose | Card | Tokens | Tools | Time | Result | Value |
|---|---|---|---|---|---|---|---|---|---|
| 1 | <scout\|researcher\|builder\|refuter\|debugger\|review-*\|orchestrator> | <model> | <one line> | <card id or -> | <integer \| ~N \| Nk \| N.NM \| n/a (<why>) \| see card \| (in <row #>)> | <tools> | <min> | <status word, then free text: DONE\|BLOCKED\|PARTIAL\|QUESTION (builder), ACCEPT\|REWORK (refuter), approved\|needs changes\|informational (review-*), no report (exited) \| no report (timed out) \| unknown (may still run)> | <earned\|marginal\|waste: reason> |

The per-dispatch table above is mandatory. A `## Per card` table (one row per board card) may follow it as a supplement, never instead of it.

## Totals

- Tokens: <sum of subagent tokens>
- Wall clock: <minutes> min across <n> dispatch(es)
- Orchestrator context: <start>k → <end>k
- Orchestrator share: <n>% of cost

## Loop signal

- Spec defects found by builder: <none | list>
- Refuter must-fixes: <n> confirmed, <n> rejected
- REWORK rounds: <n> - <optional prose>
- First-pass ACCEPT: <n> of <n> tasks
- SPEC VS INTENT entries: <n>
- Escaped defects: <n | none | not yet known> - <for not yet known: which of the second review and in-game check have not run>
  - found by <codex second review | review panel | later refuter | orchestrator | user in game | other>; lane <lane or none>: <what>; missed because <why>

## Spec misses

- <none | what the marching orders got wrong that cost a dispatch or rework round>
