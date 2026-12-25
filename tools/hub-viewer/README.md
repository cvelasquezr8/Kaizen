# hub-viewer
One read-only picture of an item: its task board, its audit board, the workers in CLI panes, the pane events and the machine. Node, no dependencies.

`snapshot.mjs` exports one function, `snapshot({ itemDir, hubDir, now, os, cpu, isAlive })`. It has no command line.
`home.mjs` lists the items worked on last: a command, and the function `home({ itemsRoot, limit, now, os, stat })`.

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

## Coming
One command, not here yet: `accounts.mjs`, the accounts command.

Tests: `node --test tools/hub-viewer/snapshot.test.mjs` and `node --test tools/hub-viewer/home.test.mjs` (fixtures in temp folders).
