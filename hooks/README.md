# Kaizen hooks
Hooks for Claude Code, plain Node 20+ with no dependencies. They import the helper tools in `../tools`, so keep the `hooks/` and `tools/` folders side by side.

| Hook | Event | Matcher | What it does | How to test |
| --- | --- | --- | --- | --- |
| `memcheck-hook` | PreToolUse | `Agent\|Task\|Bash` | Denies a subagent launch or heavy Bash command (tests, builds) when free memory is below the need (default 6 GB), after cleaning orphan processes. Silent otherwise. | `node --test hooks/memcheck-hook/memcheck-hook.test.mjs` |
| `watchdog-auto-start` | PostToolUse | `Agent\|Task` | Watches each background subagent's transcript; wakes the model only when it stalls (300 s without a write). | `node --test hooks/watchdog-auto-start/watchdog-auto-start.test.mjs` |
| `task-close-check` | Stop | none | Reports a `done` task row without its two audit reports, or no `mem_save` after the last `STATUS.md` edit. Silent when nothing is missing. | `node --test hooks/task-close-check/task-close-check.test.mjs` |

## Install
1. Copy `hooks/` and `tools/` to `~/.claude/kaizen/`, keeping the folder layout (the hooks import `../../tools`).
2. Merge the `hooks` block of `hooks/settings.snippet.json` into `~/.claude/settings.json`. In every command replace `<KAIZEN_HOME>` with the full path of `~/.claude/kaizen`.
3. Remove the two `gentle-ai review stop-hook` entries (the Stop one and the SessionStart one); `task-close-check` replaces them.
4. Restart the agent.

Each hook also has its own README. The helpers are described in `tools/memcheck/README.md` and `tools/watchdog/README.md`.
