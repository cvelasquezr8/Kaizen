# daily-start
SessionStart hook. It names the scheduled functions that are late, failed or found something, says when the installed copy is behind, and starts the daily runner (`tools/daily`) in the background when a job is due. `start-proof.mjs` proves that a real start of a session said so.

Why: a function nobody runs, or one that fails quietly, goes unnoticed. The first place somebody looks is the start of the next session.

- Event: `SessionStart`, no matcher, timeout 10, no `onFailure`. Plain text on stdout, exit 0 (one exception below).
- Input fields used: `session_id` and `source`. Nothing else is read.
- At its start it removes every variable of git from its environment (`GIT_...`, any case) but the settings (`GIT_CONFIG...`). A session started from a git hook carries the ones of that repository, and the git of the comparison and of the runner would work there.
- It runs from the installed copy, but the table, the due rule and the runner are the ones of the Kaizen checkout that `KAIZEN_ROOT` names (`checks/schedule.mjs`, `tools/daily/daily.mjs`). The results are those of the user home, one set for every profile.

## Lines
Nothing when all is well. Else, in this order. The first two are at most 300 characters each; the line about the installed copy is never cut, since a command that is cut is of no use.
- `Kaizen, late or failed: <id> <name> (<why>), ...`: `why` is `never ran`, `<n> days old` or why it failed. Said at every start. Every late or failed function is named: when the line is too long, the reasons share what the names leave, each cut with `...`, and when not even the names fit, the line ends with `and <n> more`. A first function that does not fit alone shares the line between its name and its reason, both cut as needed. `), ` inside a reason, an id or a name is printed as `); `, so that nothing in an item looks like the next function.
- `Kaizen, found: <id> <name>: <names>, ...`: at most 5 names per function, then `and <n> more`. The same function with the same names is said once a day on the machine: an empty file `found-<day>-<id>-<hash>.mark` in the state folder, made with an exclusive create, so of two sessions at once one says it. Marks of earlier days are removed. A mark that cannot be made shows the line. A function that does not fit in the line gets no mark, so a later session shows it. The first one of the line is the exception: one that does not fit alone is cut and counts as shown, else it would come back at every start.
- `Kaizen, installed copy is <n> commits behind main; with main checked out: node "<checkout>/tools/install/install.mjs" --yes`: what the installer ships (`CORE.md`, `skills/`, `agents/`, `hooks/`, `tools/`) differs between the commit in `manifest.json` of the running copy (its `kaizen/` folder, or `KAIZEN_GUARD_HOME`; never the one of another profile) and the local `main` of the checkout. `<n>` counts the commits of `main` that the copy lacks and that touch those paths. The installer copies the files of the checkout as they are, hence `main` checked out. `--target "<profile>"` follows when the profile is not `.claude` of the user home. Said at every start. Nothing is said with no manifest there (the hook runs from a clone, or the copy was made by hand, with no installer), for a change of other files, for commits that cancel out, or for a copy ahead of or beside `main` that lacks no such commit.
- `Kaizen, could not compare the installed copy with <checkout>: <why>`, in place of the line above: `its manifest cannot be read`, `its manifest has no commit id`, `the checkout is missing`, `the checkout has no main branch`, `git cannot read the checkout`, `git cannot compare the commit of its manifest with main`, `git cannot count the commits`, `git is not found`, `git did not run` or `unexpected error`. A git that is too slow is not one of them: it is said only in the run line.

The comparison (`behind.mjs`) makes at most two git calls, each with no shell, `core.fsmonitor=false`. Only a commit id of the manifest reaches git, written `v-0-g<id>` so that no tag or branch of that name is taken for it. The limit of a call is 1,000 ms, or what is left of the budget of the hook when that is less; with under 50 ms left the call is not started. A git that passed its limit, or was not started for lack of time, gives no line about the copy, also when a first call had already found something: a slow machine is no news, and the run line keeps `git took too long`. Git starts in the checkout: Windows looks for a program in the current folder of the child first, and a `git.exe` in the folder of the session must not run.

Control and format characters, line and paragraph separators and the other characters that show nothing (`Default_Ignorable_Code_Point`, so the selector after an emoji too) of the texts read from files are printed as `?`.

With `KAIZEN_ROOT` not set, not a full path (on Windows with a drive, or a share with its name after the two slashes, at its start) or without `checks/schedule.mjs`, the one line says so, and the copy is not compared. Any other failure of the hook (a table or a state folder that cannot be read, input that is not JSON) prints nothing and leaves only the run line. With a state folder that cannot be listed no runner starts either, also after a compaction and past the budget.

The hook ends with 0 also in a copy with a file missing: without `behind.mjs` the other lines are said, and without the library in `lib/` no run line is written either. The exception: a `checks/schedule.mjs` of the checkout that never ends loading ends the hook with an error of node and no run line. That is a broken checkout; a time limit on the load could stop a slow healthy one.

A `source` of `compact` gets no text. Every other one, an unknown one too, gets the lines.

## Runner
When a built job of the table is due, also after a compaction (an entry the check of the table calls bad is never asked for its due time), the hook starts `node <checkout>/tools/daily/daily.mjs run` detached, with no stdio and a hidden window, and ends without waiting. Two sessions may both start one: the lock of the runner keeps one.

Its own budget is 1,500 ms from the start of the process: past it no more text is worked out, and the runner still starts. A late line whose data was read is said even when the read ended past the budget. The budget stops further work, not a read under way: a read of the disk that does not answer (a dead drive or share) is not bounded by it, and the host ends the hook after the 10 s of its timeout.

## Run line
`logs/runs.jsonl` of the guard home, component `daily-start`: `session`, `ms`, `source`, `lines` (printed), `started` (a runner) and `verdict`: `ok`, `no-root`, `over-budget`, `runner-not-started` or `error`.
- `why`, on an `error`: the step (`input`, `module`, `table`, `state` or `output`) and the error code when there is one, never a message. On `runner-not-started`: `no script` or the code.
- `compare`, when the installed copy could not be compared: the reason of that line, `git took too long` (which has no line) or `behind.mjs cannot be loaded`. The verdict stays.

## Proof of a real start
```
node hooks/daily-start/start-proof.mjs --expect-late <id> [--home <dir>]
```
It takes the newest `daily-start` run line of `.claude` and `.claude-worker` whose source is not `compact`, then the transcript of that session (`<profile>/projects/*/<session>.jsonl`). `START LINE OK <id>` and exit 0 only when the output of this hook recorded at that start (the `hook_success` attachment) has the late line with that function. Only the newest entry of the hook counts, and none older than the run of the hook (5 s of slack) or than the run line before it in the session, nor more than 60 s later than the run line. The command of the entry has to run `.../hooks/daily-start/daily-start.mjs`, of whatever folder, as the first argument of node: the text did reach the model. A prompt, a text of the model, a tool result or another hook never counts. Otherwise `START LINE NOT PROVEN <id>: <why>` and exit 1; a usage error exits 2.

Run it right after the start it should prove: a later start takes its place.

The shape of the transcript entry was measured on one headless session of Claude Code 2.1.358 on Windows. A later version may change it: the script then says not proven.

Test: `node --test hooks/daily-start/daily-start.test.mjs hooks/daily-start/start-proof.test.mjs hooks/daily-start/behind.test.mjs` (scratch homes and checkouts with a fake runner; `behind.test.mjs` makes a git repository of its own).
