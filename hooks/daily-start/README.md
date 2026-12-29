# daily-start
SessionStart hook. It names the scheduled functions that are late, failed or found something, and starts the daily runner (`tools/daily`) in the background when a job is due. `start-proof.mjs` proves that a real start of a session said so.

Why: a function nobody runs, or one that fails quietly, goes unnoticed. The first place somebody looks is the start of the next session.

- Event: `SessionStart`, no matcher, timeout 10, no `onFailure`. Plain text on stdout, exit 0 always.
- Input fields used: `session_id` and `source`. Nothing else is read.
- It runs from the installed copy, but the table, the due rule and the runner are the ones of the Kaizen checkout that `KAIZEN_ROOT` names (`checks/schedule.mjs`, `tools/daily/daily.mjs`). The results are those of the user home, one set for every profile.

## Lines
Nothing when all is well. Else, in this order, each at most 300 characters:
- `Kaizen, late or failed: <id> <name> (<why>), ...`: `why` is `never ran`, `<n> days old` or why it failed. Said at every start.
- `Kaizen, found: <id> <name>: <names>, ...`: at most 5 names per function, then `and <n> more`. The same function with the same names is said once a day on the machine: an empty file `found-<day>-<id>-<hash>.mark` in the state folder, made with an exclusive create, so of two sessions at once one says it. Marks of other days are removed. A mark that cannot be made shows the line. A function that does not fit in the line gets no mark, so a later session shows it.

Control characters of names read from files are printed as `?`.

With `KAIZEN_ROOT` not set, not a full path or without `checks/schedule.mjs`, the one line says so. Any other failure of the hook (a table or a state folder that cannot be read, input that is not JSON) prints nothing and leaves only the run line.

A `source` of `compact` gets no text. Every other one, an unknown one too, gets the lines.

## Runner
When a built job of the table is due, also after a compaction, the hook starts `node <checkout>/tools/daily/daily.mjs run` detached, with no stdio and a hidden window, and ends without waiting. Two sessions may both start one: the lock of the runner keeps one.

Its own budget is 1,500 ms from the start of the process: past it no more text is worked out, and the runner still starts.

## Run line
`logs/runs.jsonl` of the guard home, component `daily-start`: `session`, `ms`, `source`, `lines` (printed), `started` (a runner) and `verdict`: `ok`, `no-root`, `over-budget`, `runner-not-started` or `error`.

## Proof of a real start
```
node hooks/daily-start/start-proof.mjs --expect-late <id> [--home <dir>]
```
It takes the newest `daily-start` run line of `.claude` and `.claude-worker` whose source is not `compact`, then the transcript of that session (`<profile>/projects/*/<session>.jsonl`). `START LINE OK <id>` and exit 0 only when the output of this hook recorded at that start (the `hook_success` attachment) has the late line with that function. A prompt, a text of the model, a tool result or another hook never counts. Otherwise `START LINE NOT PROVEN <id>: <why>` and exit 1; a usage error exits 2.

Run it right after the start it should prove: a later start takes its place.

The shape of the transcript entry was measured on one headless session of Claude Code 2.1.358 on Windows. A later version may change it: the script then says not proven.

Test: `node --test hooks/daily-start/daily-start.test.mjs hooks/daily-start/start-proof.test.mjs` (scratch homes and checkouts with a fake runner).
