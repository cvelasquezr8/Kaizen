# hub-viewer
One read-only picture of an item: its task board, its audit board, the workers in CLI panes, the pane events and the machine. Node, no dependencies.

`snapshot.mjs` exports one function, `snapshot({ itemDir, hubDir, now, os, cpu, isAlive })`. It has no command line.
`home.mjs` lists the items worked on last: a command, and the function `home({ itemsRoot, limit, now, os, stat })`.
`accounts.mjs` prints the usage windows, the plan and the free reset credits of each account: a command, and the function `accounts({ accounts, now, env, limits, readers, notes })`.

## What `snapshot` reads
- `<itemDir>/STATUS.md`: the task table. Without the file it throws an error with code `NO_STATUS`, without a task table one with code `NO_TABLE`.
- `<itemDir>/AUDIT.md`: its first task table, when the file is there.
- `<itemDir>/hub/events.jsonl`: the pane events; it returns the last 50.
- `<itemDir>/audits/`: the file names of the worker reports, not their text.
- The pane records in `hubDir` (default `~/.claude/kaizen/hub`), and whether their processes still exist.
- The free and total memory of the machine. It does not measure the CPU load: the caller passes it as `cpu`.

## What it writes
Nothing. It takes no lock.

## Home items command
```
node tools/hub-viewer/home.mjs --root <items root> [--limit <n>]
```
`--limit` is a whole number from 1 to 50, 3 by default. It prints one JSON object and exits 0:
- `schema` (1) and `readAt`.
- `items`: `folder`, `number`, `name`, `resolved`, `lastWorked`, `counts` (`done`, `inProgress`, `question`, `blocked`, `pending`, `dropped`, `total`, which leaves out dropped rows) and `state` (`complete` when at least one row is counted and every counted row is done, dropped rows not being counted; else `in_progress`). `lastWorked` is null when no change time can be read.
- `totals`, over every item outside `items-resolved`: `activeItems`, `tasksOpen`, `tasksTotal` and `blocked` (`folder` and `count` of the item with the most blocked rows, or null).
- `machine`: `freeGb` and `totalGb`.
- `warnings`: `folder`, `reason` and sometimes `count`, in the order of the items.

Listing: an item folder is a child `NNN - Name` of the root or of its `items-resolved` folder. It was last worked on at the newer change time of its `STATUS.md` and `TODO.md`; with neither file it is not listed. Newest first, equal times by folder name, highest first; an item with no readable time comes after all the others.

Warning reasons: `no_status` (no `STATUS.md`), `no_table` (no task table) and `unreadable`, each with all counts at 0; `unknown_state` (`count` rows in a state that is not known: they are in `total` and in no other count).
After a board is read, these leave `state` as it is: `skipped_rows` (`count` rows outside the task table, in no count) and `board_warnings` (`count` warnings of `snapshot` about the board, the audit board or the pane events; their text is not printed). `no_time`: a board file is there and no change time can be read.

It writes nothing. On a failure it prints `home: ` and one of `no root given`, `bad limit`, `root not found` or `root not readable` on stderr, and exits 1.

## Accounts command
```
node tools/hub-viewer/accounts.mjs --account <product>=<label>=<home> [--account ...]
```
Give `--account` once per account: `<product>` is `claude` or `codex`, `<label>` is `Personal` or `Trabajo`, and `<home>` is the config folder of the account (it may hold `=`). It prints one JSON object and exits 0:
- `schema` (1) and `readAt`.
- `accounts`, in the order of the command line: `product`, `label`, `plan`, `readAt` (that of its newest window, or null), `windows`, `resetCredits` (for a Codex account the count of free resets, a whole number of 0 or more; else null) and `error` (null or `timeout`).
- `windows`: always `five_hour`, then `seven_day`, each with `kind`, `usedPercent`, `resetsAt`, `readAt` and `state`.

The three states:
- `read`: a figure whose reset is still ahead, or that names no reset.
- `reset`: the reset time has come. `usedPercent` is null; `resetsAt` and `readAt` stay.
- `none`: the source holds no figure for the window, or a value that is not of its form. All three values are null.

Where the figures come from:
- `claude`: the windows from `<home>/kaizen/state/usage-claude.json` (written by `tools/usage`); the plan from `claude auth status`, run with `CLAUDE_CONFIG_DIR` set to the home. `claude` is looked up on `PATH` as `codex-audit` looks up `codex`. A home that is no folder gets no call.
- `codex`: the windows of 300 and 10080 minutes from the local records of the home (`readUsage` of `tools/codex-audit`). `plan` is null. The count of reset credits from the read of `tools/codex-account` (`codex app-server`, started with `CODEX_HOME` set to the home; `KAIZEN_CODEX_BIN` picks the binary), in the same process. A home that is no folder gets no call, and a Claude account is never asked.

The plan call prints the mail address of the account. The command keeps `subscriptionType` only (1 to 32 letters, digits, hyphens or underscores, else null), throws the standard error of the program away and repeats no text of it. It opens no file of a login, writes nothing into a home and starts no model turn. It does start the local Codex server once per Codex home, and what that server writes into its own home is not in the hands of this command.

Time limits: the accounts are read side by side. Each has 6 seconds; what has not come by then stays empty and `error` is `timeout`. The plan call has 4 of them, after which the program is killed with what it started (on Windows see the limits below) and `plan` is null. A program that is not there, that fails or that prints something else also gives a null `plan`. In these cases `error` stays null. The read of the reset credits has 3 seconds from the moment it starts, or what the account has left when that is less; one that fails or does not come in its time gives a null `resetCredits` and never sets `error`. The Codex records are read in one synchronous step, which the 6 seconds cannot cut short.

Known limits:
- Finding the `claude` or `codex` program checks the folders of `PATH` one after another, with no way to cut a check short: a `PATH` folder on a share that does not answer can hold the whole command past its limits. The limit of the caller is what ends it then.
- A usage file on a path that hangs: the account is answered at its limit with `error: timeout`, but the command may not end by itself afterwards. The limit of the caller ends it.
- On Windows the plan call and what it started are ended only while the started program itself still runs: a worker left by a launcher that has already ended is not found.
- A count of reset credits that came in time is lost when something else still holds the pipes of the Codex server until the limit: the read ends only with its server, so the account has a null `resetCredits` and the line below says `timeout`. `codex-account.mjs read` prints the count in that case.

For each Codex account whose count of reset credits could not be read, the command writes one line on stderr: `accounts: credits not read label=<label> cause=<word>`, followed by ` exit_code=<n>|signal` or ` rpc_code=<n>` when the failure has them. The words are `timeout` (also a count that missed its limit here), `exit`, `error-answer`, `bad-output`, `not_found`, `bad_shim`, `spawn_failed` (with ` code=<system error code>` when there is one), `bad_home`, and `failed` for a failure with no such word. They are explained in the README of `tools/codex-account`. No line is written for an answer that names no count, for a Claude account or for a Codex home that is no folder. stdout and the exit code are the same with or without the line, so a caller that reads only stdout is not affected.

On a bad command line it prints `accounts: ` and one of `bad product <value>`, `bad label <value>`, `bad account`, `no account given` or `unknown option` on stderr, nothing on stdout, and exits 1. The value is the one typed, without control characters and cut to 40 characters; one that holds an `@` is not repeated.

Tests: `node --test tools/hub-viewer/snapshot.test.mjs`, `node --test tools/hub-viewer/home.test.mjs` and `node --test tools/hub-viewer/accounts.test.mjs` (fixtures in temp folders, and a stand-in `claude`; the Codex server is the stand-in of `tools/codex-account`).
