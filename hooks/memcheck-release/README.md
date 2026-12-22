# memcheck-release
PostToolUse and PostToolUseFailure hook. When a tool call that the `memcheck-hook` admitted ends, it releases that call's lease in the machine-wide RAM queue shared by every profile (`tools/memcheck/ramqueue.mjs`), so the next waiter can be admitted. It runs after a success and after a failure, so a failed test run frees its lease too.

- Matcher `Agent|Task|Bash|PowerShell`. Input used: `tool_use_id` and `tool_input.run_in_background`; the ticket of that tool call is removed.
- A foreground lease also keeps its own session from starting a second suite. When this hook never fires for it (a call rejected after it was admitted), it stops doing that 15 min after admission; a background lease does so for 5 min.
- A subagent launch holds no lease (the `memcheck-hook` released it at admission), so there is nothing to release for it.
- A background call keeps its lease: the hook skips a call with `run_in_background: true` and never removes a ticket marked background. That lease ends when its Claude process exits or after 30 min.
- Silent: no output on any path, exit 0 always. Bad input or a queue error (the lock could not be taken, the folder cannot be read) is one stderr line and nothing is released; the expiry rules (owner gone, ttl) still free the lease later.
- Run line: every call appends `{ time, session, component: "memcheck-release", toolUseId, ms, released }` to `<guard home>/logs/runs.jsonl` through `logRun`, with the number of tickets it released.

Register it with `hooks/settings.snippet.json` (PostToolUse and PostToolUseFailure, timeout 10). Test: `node --test hooks/memcheck-release/memcheck-release.test.mjs`.
