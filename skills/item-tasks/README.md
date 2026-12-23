# item-tasks

Shows how far the work item of the current chat is, from its `STATUS.md` task table. It reads files, the session's cost and cache figures, the output of shell calls and, on Windows, the machine's memory and CPU load; it makes no model calls, changes no prompt and registers no tools, so it costs no tokens.

## What you see

One row above the message box, centered, on every surface (it hides while a survey holds the band). It replaces the `ponytail` and prompt cache rows of the band; no other row is hidden, and this one comes first.

- The task meter: `101 · 18/25 done · 72% ████████░░░ · 2 in progress · 1 question · 1 blocked`. Dropped tasks are left out of the total. With no item or no items root it reads `0/0`. Then a `Table` button: on the desktop app it shows or hides the floating card; elsewhere it opens the pane.
- A warning, `· 28 rows outside the table` (`1 row outside the table` for one), in the meter and on the card. It means task rows of `STATUS.md` sit outside the first task table (above it, after a blank line inside it, or in a second task table), so they are not counted. Move them into the table. Tables that are not task tables are ignored.
- The session cost, `· $1.23`, left out when the engine has none.
- The machine's free and total physical memory and its CPU load, `· 18/32 GB RAM · CPU 12%`. Windows only; left out elsewhere or when the reading fails. The load is the average since the previous reading, so it is left out on the first one and when the previous one is more than 5 minutes old.
- The last test run, `· ✓ 53 tests` in green or `· ✗ 2 failed` in red. It is read from the output of the last `Bash` or `PowerShell` call whose command looks like a test run (it holds `test`, `spec`, `jest`, `vitest`, `pytest`, `mocha` or `playwright`) and that printed totals (`# pass 13`, `53 pass`, `13 passed`, `2 failed`, `5 passing`); runs by subagents count too. It is left out before the first run.
- The prompt cache countdown, `· 4:12` (or `1:02:05` over an hour) in green while the cache is warm; nothing when it is cold. It redraws once a second only while warm.
- The pane lists the table word for word, grouped by state (In progress, Question, Blocked, Pending, Other, Done, Dropped), and, when the item folder has an `AUDIT.md`, a second "Final review" section built the same way.
- The floating card (desktop app) sits over the chat, above the message box: the item, its meter, then tabs with their counts (All, In progress, Pending, Done, Dropped; Pending holds the question, blocked, pending and other tasks), a page of tasks with their state and note, and a footer `▲ ▼ 1–8 of 49`. It opens on All. Click a tab to filter and the footer arrows to page; after a click the arrow keys, PgUp/PgDn, Home/End and Left/Right/Tab (tabs) work too. The mouse wheel does not reach it. The final review totals follow when `AUDIT.md` exists. Press `Table` again to hide it; `/item-tasks` opens the full list in the pane.

## What it reads

On Windows one reading of the memory and the CPU load serves all chats: it is stored under `host` in the mod's store, every chat looks at it when it starts and every 10 seconds, and the chat that finds it 30 seconds old or missing runs one `powershell.exe` command to measure again. Elsewhere it runs no process.

An items folder holds one folder per item, named `NNN - Name`, each with a `STATUS.md` (and optionally an `AUDIT.md`). The first table whose header starts with `| Task | State |` is used. The state is the first word or words of the State cell, before any note in parentheses:

`done`, `pending`, `in progress`, `question`, `blocked`, `dropped`. Anything else counts as `other`.

```
| Task | State | Validator |
|---|---|---|
| Write the parser | done | tests pass |
| Add the pane | in progress (half way) | |
```

## Which item

The first of these that names an existing item folder:

1. The item you pinned in this chat with `/item-tasks NNN`.
2. The chat title, when it starts with `NNN - ` or `NNN `.
3. The last prompt you typed that names an item, by its number or its name. Prompts that come from tools, peers or notifications are ignored, and so is any harness block inside a prompt (`<system-reminder>`, `<task-notification>`, ...).

## Commands

- `/item-tasks` opens the pane.
- `/item-tasks NNN` pins item `NNN` for this chat.
- `/item-tasks clear` removes the pin.
- `/item-tasks root <path>` saves the items folder. `/item-tasks root` shows it. `/item-tasks root clear` drops the saved value.

## Items folder

The folder is the one saved by `/item-tasks root <path>`, else the `root` setting of the mod ("Items root", in the mod settings). With neither, the meter shows `0/0` and the pane explains how to set one.

The files are read again when a chat starts, when a turn ends, after any command and every 30 seconds. Nothing is written except the saved pin and root, on Windows the shared machine reading (`host`), and one heartbeat: when a chat starts the mod stores `heartbeat:<session>` with the start time in its own store (`~/.claude/plugins/store/`), as proof that this chat ran it, and deletes heartbeat keys older than 14 days. A store that fails is ignored.

## Install

Copy this folder to `~/.claude/skills/item-tasks/` and open a new chat.
