# Workflows

The work around the build loop. Moved here from the [README](../README.md), which keeps a short summary.

The work around the build loop, ported from the same production setup and made repo-neutral (`workflows/README.md`):

- `start <ticket>` works a ticket end to end: judge it, plan, branch, grill, build loop with a commit per accepted task, full tests once, pre-PR review, live verification, durable-rules check, change report, with a live checklist on the ticket. It never opens the PR.
- `grill [plan]` interviews you on a plan until no decision is open.
- `draft-pr` writes the description, led by the change report (`orchestration/change-report.md`: each change with its risk, cause, lines, tests and what is open, low-risk ones in one line, checked against the commit), and opens a draft PR linked to its work items. In a repo under your own GitHub account, wrap-up marks it ready for review once CI and the reviews have passed; elsewhere it stays a draft.
- `peer-review <PR>` reviews and fixes a teammate's PR at a tier sized to its diff.
- `create` files a work item from the conversation.
- `fix-ci [run]` gets a failing pipeline back to green in capped cycles.

A workflow reads every repo-specific fact (tracker, base branch, branch naming, build and test commands, review rules) from the target repo's rulebook **Project settings**, then git, then one question. Start a repo's rulebook from `templates/AGENTS.md` and follow `docs/adopt-a-repo.md`. Work items, PRs and CI go through one tracker helper command (`docs/tracker-contract.md`); `tools/tracker/ado.ps1` implements it for Azure DevOps, with organization, project and repository from `ORC_ADO_ORG`, `ORC_ADO_PROJECT` and `ORC_ADO_REPO` and no defaults. In Claude Code and Antigravity they run as `/start`, `/grill`, `/draft-pr`, `/peer-review`, `/create` and `/fix-ci` (generated commands and skills); other tools follow `workflows/<name>.md` by hand.
