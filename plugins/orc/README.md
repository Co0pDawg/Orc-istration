# orc

Spec-first build loop (builder and refuter) and multi-lane pre-PR review panel for Claude Code, packaged from [Orc-istration](https://github.com/Co0pDawg/Orc-istration).

## Install

```
/plugin marketplace add Co0pDawg/Orc-istration
/plugin install orc@orc-istration
```

Installing this plugin makes no changes to your `~/.claude/CLAUDE.md`, rules or existing agents. Remove it any time with `/plugin uninstall orc@orc-istration`.

## Skills

- `/orc:build-loop` — run the spec-first builder/refuter loop on a task, e.g. `/orc:build-loop Fix the CSV parser so empty fields stay empty instead of shifting columns`
- `/orc:pre-pr-review` — run the multi-lane pre-PR review panel on the current branch diff, e.g. `/orc:pre-pr-review code errors` (the current branch against the default branch, code and error-handling lanes only)

## Agents

9 agents prefixed `orc:`:

- `orc:builder`, `orc:refuter`
- `orc:review-checklist-explorer`, `orc:review-code-explorer`, `orc:review-cold-reader`, `orc:review-design-explorer`, `orc:review-docs-explorer`, `orc:review-failure-explorer`, `orc:review-verifier`

## Cost note

`orc:builder`, `orc:refuter` and most review-panel agents run on the High tier (`opus`), so a run costs accordingly. Pass `lite` to `/orc:pre-pr-review` to run every reviewer on the Mid tier (`sonnet`).

## Notes

- The files under `review/` in this plugin are generated copies from the main repository.
- For the full multi-tool setup (global rulebook, workflows, hooks, live board and `orc` CLI), see [Co0pDawg/Orc-istration](https://github.com/Co0pDawg/Orc-istration).

## License

[MIT](LICENSE)
