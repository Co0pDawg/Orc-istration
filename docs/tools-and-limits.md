# Supported tools and limits

What is generated for each tool, how each was verified, and what does not work yet. Moved here from the [README](../README.md), which keeps a short summary.

## Status

> **Status: developed and used on Claude Code; early on other tools.** The full loop runs day to day only on Claude Code, on the files generated from this repo since 2026-11-18. Codex CLI has completed a live builder, refuter, rework and accept loop, launched both generated roles by name, and passed a native Windows workspace-write probe with MXC. Antigravity CLI is verified by tests and has run the generated builder headlessly (agy 1.5.16, 2026-11-24), and the other four adapters are verified by tests against each tool's documented format. See [Limits](#limits).

## Works with

| Tool | What gets generated | Verified how | Main gap |
|---|---|---|---|
| Claude Code | `CLAUDE.md` + `agents/*.md` + `commands/*.md` (6 workflow + 3 review) + `skills/` (5 routine + `orc-permissions`) + hook scripts in `~/.claude` | Live: sessions run on the generated files since 2026-11-18 | Builder and debugger keep MCP tools (no allowlist) |
| Antigravity CLI | `~/.gemini/AGENTS.md` + `config/agents/` + `config/skills/` (14 routine, workflow and review skills) + `tools/guard.mjs` | One headless live builder run on a throwaway project (agy 1.5.16, 2026-11-24) | Subagent models only `flash` or `pro` (headless runs use Gemini Helium); no per-agent effort |
| Gemini CLI | `~/.gemini/GEMINI.md` + `agents/` | Golden-file tests against documented formats | No nested or documented parallel subagents |
| Codex CLI | `~/.codex/AGENTS.md` + `agents/*.toml` | Golden-file tests, a live practice build, and [named-role and MXC workspace-write trials](example-prompts.md#native-windows-execution-checks) | No per-role tool allowlist. Windows results cover the MXC configuration tested. |
| Cursor | Project `AGENTS.md` + `~/.cursor/agents/` | Golden-file tests against documented formats | No global rulebook; model ids must be set |
| GitHub Copilot CLI | `copilot-instructions.md` + `agents/*.agent.md` | Golden-file tests against documented formats | Model ids must be set; coarse tool aliases |
| OpenCode | `~/.config/opencode/AGENTS.md` + `agents/` | Golden-file tests against documented formats | One model id for every tier |

Details per tool: [Supported Tools](https://github.com/Co0pDawg/Orc-istration/wiki/Supported-Tools).

## Limits

- The full loop runs day to day only on Claude Code (on the files generated from this repo since 2026-11-18). The [Codex trials](example-prompts.md#native-windows-execution-checks) cover named-role dispatch and workspace-write with MXC on native Windows. The bundled and legacy sandbox configurations tested on that host failed at shell startup. Antigravity CLI has had one headless run of the generated builder (agy 1.5.16, 2026-11-24): it fixed a small function against failing tests and returned its report. An earlier scout run (2026-11-15) does not count: the roles were then generated with `mainAgent: false`, which `agy --agent` cannot select, and agy at that version most likely ran the default agent without saying so. `dispatch` needs an agy with `--settings` (checked on 1.6.3), which also exits 1 for an unknown `--agent` (since 1.5.16); after updating this repo, re-run `install --tool antigravity --apply` so the installed roles carry the new flag.
- Generated slash commands and skills are Claude Code and Antigravity only, and review metrics Claude Code only; other tools follow `review/PROCEDURE.md`, `workflows/*.md` and the `orchestration/` procedures by hand. `dispatch` runs headlessly on Antigravity, Claude Code and Codex only (Codex as `codex exec` with `--sandbox read-only` for `scout` and `researcher`, which must report inline because that sandbox cannot write a scratch file, and `workspace-write` for every other role: the refuter runs tests and builds a throwaway worktree and the `review-*` roles write at most an overflow scratch report, so their no-edit rule rests on the role body; on Windows, orc selects the MXC sandbox (`-c windows.sandbox=mxc`) for every role, and web search in a headless Codex run is untested). `bench` and `queue` run on Claude Code only.
- On Antigravity, a chat message sent to the orchestrator while subagents or background commands run force-cancels all of them: wait for the agents to finish, or orchestrate from another tool.
- Gemini CLI, Cursor, Copilot and OpenCode are verified by tests against documented formats only.
- Cursor and Copilot need model ids set in `models.local.json`; until then they use `inherit` or the default model.
- The board-reminder hook, the worklog and sound alerts are Claude Code extras; Antigravity CLI gets the git guard hook only (`hooks --tool antigravity`). On other tools the board update after each report is a build-loop step.
- The artifact board backend can be written only from Claude Code; other tools use the local board.
- The setup assumes Windows with PowerShell 7 and Git Bash; the worklog hooks need porting for macOS or Linux.

## Models in Claude Code

Each installed role names its tier alias (`model: opus`), which wins over `CLAUDE_CODE_SUBAGENT_MODEL`. When `settings.json` sets that variable and `CLAUDE_CODE_SUBAGENT_EFFORT` (the example settings do; `install` does not add them), a bare Agent call or an agent definition with no model runs on that model; otherwise it inherits the session model. Agents marked `model: inherit` follow the session, and built-in Explore and Plan keep their own model. The example settings also pin what each alias resolves to (`ANTHROPIC_DEFAULT_OPUS_MODEL`, `_SONNET_`, `_HAIKU_`), so review those pins when a model is released or retired.

## Enforcement in Claude Code

A rule a tool can hold should not rely on the model reading it. In Claude Code, three layers do that:

- **Deny rules.** `adapters/claude-code/settings.example.json` denies credential reads and `gh pr merge --admin`, which would skip a branch's required checks. Deny rules run before auto mode's classifier. Bash and PowerShell rules match command text only, so the rule against migrating a non-local database stays a written rule.
- **Ask rules.** Any other `gh pr merge`, and a merge through `gh api`, prompts you each time, in bypass mode too; a `claude -p` run is refused instead. Tests-and-docs PRs can merge without a prompt through `orc automerge` once you set `autoMerge` ([`config.json`](cli.md#method-tooling)). These rules match command text, so they stop a routine merge, not a determined workaround: also require CI on the base branch in GitHub, with "Do not allow bypassing the above settings" on.
- **The git guard.** `tools/guard.ps1`, a PreToolUse hook, blocks commits to protected branches and writing git verbs from read-only roles, and asks before a force-push.
- **A Stop hook for a repo's checks.** This is per project, not in the shared example, because a global one would run tests in every repo. Put it in the project's `.claude/settings.json`. Exit 2 sends stderr back and keeps Claude working, exit 0 lets it stop, and any other code reads as a broken hook. Hooks are cancelled after ten minutes, so set a `timeout` or leave slow suites to CI. A script such as:

  ```sh
  npm test >&2 || { echo "Tests failed" >&2; exit 2; }
  ```

  registered as `"Stop": [{ "hooks": [{ "type": "command", "command": "bash", "args": ["${CLAUDE_PROJECT_DIR}/.claude/hooks/on-stop.sh"], "timeout": 600 }] }]`. Run `/hooks` to check that it loaded.

Auto mode is tuned with `autoMode` in `~/.claude/settings.json`. Review yours with `claude auto-mode critique`, and after a model change run `/doctor prompt-audit` on the installed `CLAUDE.md`. Native Windows has no `/sandbox`.

## Which Claude do I need?

The full setup runs in Claude Code (terminal, IDE extension, or the desktop app's Code tab), which reads `~/.claude`. The claude.ai chat app can only view a board someone shared. To use the planning discipline there, paste the "Marching orders" and "Build loop" sections of `core/AGENTS.md` into a Project's instructions.
