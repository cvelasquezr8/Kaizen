# Kaizen hooks
Hooks for Claude Code, plain Node 20+ with no dependencies. They import the helper tools in `../tools`, so keep the `hooks/` and `tools/` folders side by side.

| Hook | Event | Matcher | What it does | How to test |
| --- | --- | --- | --- | --- |
| `memcheck-hook` | PreToolUse | `Agent\|Task\|Bash` | Denies a subagent launch or heavy Bash command (tests, builds) when free memory is below the need (default 6 GB); the deny reason lists orphan candidates (name, PID, MB) and the hook never kills. Silent otherwise. | `node --test hooks/memcheck-hook/memcheck-hook.test.mjs` |
| `watchdog-auto-start` | PostToolUse | `Agent\|Task` | Watches each background subagent's transcript; wakes the model only when it stalls (300 s without a write), when its transcript never appears, or when it finishes with a background command still pending. | `node --test hooks/watchdog-auto-start/watchdog-auto-start.test.mjs` |
| `task-close-check` | Stop | none | Reports a `done` task row without its two audit reports, or no `mem_save` after the last `STATUS.md` edit; it also records the missing `close` ledger row of a `done` row updated today in this session's items. Silent when nothing is missing. | `node --test hooks/task-close-check/task-close-check.test.mjs` |
| `judge-tripwire` | SubagentStop | none | After a non-auditor subagent finishes, checks its transcript, git diff and untracked files for judge-store traces and writes the run verdict `~/.kaizen/runs/<agent_id>.json` that `tools/judge score` requires. Advisory; never blocks. | `node --test tools/judge/tripwire.test.mjs hooks/judge-tripwire/judge-tripwire.test.mjs` |
| `item-context` | UserPromptSubmit | none | When the prompt names a work item (3-digit id or name), injects its latest handoff, status section and last log entries once per session. Items are the `NNN - Name` folders under `KAIZEN_ITEMS_ROOT`; silent when that variable is unset. Advisory; never blocks. | `node --test hooks/item-context/item-context.test.mjs` |
| `instructions-log` | InstructionsLoaded | none | Appends one JSONL record (time, session, file, memory type, load reason, parent) per loaded instruction file to `kaizen/logs/instructions.jsonl`, never the contents; the log is capped. The doctor check `instructions-core` reads it to prove the core block loaded. Advisory; never blocks. | `node --test hooks/instructions-log/instructions-log.test.mjs` |

The six hooks above are advisory: they fail open and say so in a `// class: advisory - <reason>` header line. The guards are different: `danger-guard`, `sensitive-path-guard` (it also holds the judge rules, which deny in every mode), `commit-guard`, `install-gate`, `codex-guard` and `publish-guard` (PreToolUse, each with its own README and `onFailure: "block"` in the snippet, so a crash blocks the call) run on the shared core in `lib/` and read `kaizen/guards.json` (every guard ships in `log` mode except `codex-guard`, whose one rule denies in every mode, and `publish-guard`, which ships in `enforce`: a push, a PR create and a PR merge need the owner's quoted words in the hatch; the judge rules have no mode). `node checks/check-hooks.mjs` lints both kinds, and the doctor prints `OK guard-<name>: <mode>` per guard, `OK guard-judge: enforce`, `OK hook-tripwire: advisory`, and `instructions-core` (the core block loaded in the latest session).

## Install
1. Copy `hooks/` and `tools/` to `~/.claude/kaizen/`, keeping the folder layout (the hooks import `../../tools`).
2. Merge the `hooks` block of `hooks/settings.snippet.json` into `~/.claude/settings.json`, and copy `hooks/guards.default.json` to `~/.claude/kaizen/guards.json` when that file does not exist. In every command replace `<KAIZEN_HOME>` with the full path of `~/.claude/kaizen`.
3. Remove the two `gentle-ai review stop-hook` entries (the Stop one and the SessionStart one); `task-close-check` replaces them.
4. Restart the agent.

## Known limits
The `watchdog-auto-start` hook watches a subagent transcript only while the subagent is running:
- A command that Claude Code moves to the background inside a subagent (after its timeout: 120 s by default for a command, about 180 s inside a subagent) is outside the watchdog's view while it runs. When the subagent finishes with such a command still without a completion notification, the watchdog exits 2 and lists it; a command that ends normally after the subagent finished is still not read.
- A subagent marked finished can write to its transcript again later; the watchdog has already exited by then and does not watch that later work.

Each hook also has its own README. The helpers are described in `tools/memcheck/README.md` and `tools/watchdog/README.md`.
