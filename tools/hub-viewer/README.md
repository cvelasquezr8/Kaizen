# hub-viewer
One read-only picture of an item: its task board, its audit board, the workers in CLI panes, the pane events and the machine. Node, no dependencies.

`snapshot.mjs` exports one function, `snapshot({ itemDir, hubDir, now, os, cpu, isAlive })`. It has no command line.

## What it reads
- `<itemDir>/STATUS.md`: the task table. Without the file it throws an error with code `NO_STATUS`, without a task table one with code `NO_TABLE`.
- `<itemDir>/AUDIT.md`: its first task table, when the file is there.
- `<itemDir>/hub/events.jsonl`: the pane events; it returns the last 50.
- `<itemDir>/audits/`: the file names of the worker reports, not their text.
- The pane records in `hubDir` (default `~/.claude/kaizen/hub`), and whether their processes still exist.
- The free and total memory of the machine. It does not measure the CPU load: the caller passes it as `cpu`.

## What it writes
Nothing. It takes no lock.

## Coming
Two commands, not here yet:
- `home.mjs`, the home items command.
- `accounts.mjs`, the accounts command.

Test: `node --test tools/hub-viewer/snapshot.test.mjs` (fixtures in temp folders).
