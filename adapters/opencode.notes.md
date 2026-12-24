# OpenCode

- **Dispatch:** agents live in `~/.config/opencode/agents/<name>.md` with `mode: subagent`; ask for one by name. Read-only roles carry a `permissions` rule denying `edit`. Pass `--from opencode` to `brief lint`.
- **Tiers:** models are `provider/model#variant`; every tier uses `anthropic/claude-sonnet-5-6#high` (the documented example names Sonnet 5.5), so set others in `models.local.json`.
- **Board:** local backend only; `install` adds this machine's Board line from `--board <address> --board-repo <path>`, else `board` in `~/.orc/config.json`.
- **Review panel:** no slash command here: follow `review/PROCEDURE.md` in the setup checkout, dispatching the `review-*` agents by name. `metrics capture` reads Claude Code transcripts only, so it is unsupported here.
