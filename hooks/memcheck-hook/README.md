# memcheck-hook
PreToolUse hook. Before a subagent launch (`Agent`, `Task`) or heavy Bash work, it measures free memory with `tools/memcheck`. Anything else exits 0 at once with no measurement and no output.

- Heavy Bash: `jest`, `vitest`, `tsc`, `playwright`, `npm|pnpm|yarn [run] test|build`, `node --test`.
- Memory OK: exit 0, no output.
- LOW: denies the call. The reason gives the free GB, the needed GB, the heaviest processes and, when there are any, the orphan candidates (name, PID, MB), and tells the agent not to start and to tell the owner. The hook never kills anything: it saves the orphan list (see `tools/memcheck`) and the reason names the command that kills chosen PIDs after revalidation: `node tools/memcheck/memcheck.mjs --kill <pid>,<pid>`.
- The needed memory defaults to 6 GB; change it with `--need <GB>` in the hook command.
- The hook never blocks on its own failure. Bad input (including `null` or a JSON value that is not an object), a measurement error (a command that timed out after 10 s, or an implausible reading) and running out of time all exit 0 with a message on stderr. The whole run is one 25 s budget: every command gets the smaller of 10 s and the time left, and a step that would start with no time left fails open instead of denying.
- `KAIZEN_MEMCHECK_DEADLINE_MS` replaces the 25 s budget; for tests only.

Register it with `hooks/settings.snippet.json`. Test: `node --test hooks/memcheck-hook/memcheck-hook.test.mjs`.
