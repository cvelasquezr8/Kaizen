# item-tasks

Shows how far the work item of the current chat is, from its `STATUS.md` task table. It reads files, the session's cost and cache figures, the output of shell calls and, on Windows, the machine's memory and CPU load; it makes no model calls, changes no prompt and registers no tools, so it costs no tokens.

## What you see

One row above the message box, centered, on every surface (it hides while a survey holds the band). It replaces the `ponytail` and prompt cache rows of the band; no other row is hidden, and this one comes first.

- The terminal keeps a one-line text meter: `101 · 18/25 done · 72% ████████░░░ · 2 in progress · 1 question · 1 blocked`, then a `Table` button and the parts below. With no item or no items root it reads `0/0`.
- The desktop app, VS Code and mobile draw one row on the app's own background, split by thin dividers: the progress (the item id as plain text, `# 101`, then `18 / 25 Tasks · 72%`), the `Table` button, the figures, and the countdown. It shows no state pills: the counts by state are in the pane. A block with nothing to show is left out. With no item it reads `0 / 0 Tasks · 0%`. The percent is white under 50, yellow from 50 and green from 75, in the pane's table too. The free memory is red up to 6 GB, yellow up to 12 and green above. It stays one row: it shows the cost, the free memory and the last test run from 40 columns, and leaves them out under that.
- Dropped tasks are left out of the total. The `Table` button opens the pane: off the terminal as a table over the whole window, on the terminal as the grouped list.
- A warning, `28 rows outside the table` (`1 row outside the table` for one), in the terminal's meter and on the meter of the pane's table. It means task rows of `STATUS.md` sit outside the first task table (above it, after a blank line inside it, or in a second task table), so they are not counted. Move them into the table. Tables that are not task tables are ignored.
- The session cost, `$1.23`, left out when the engine has none.
- The machine's free and total physical memory and its CPU load: `18/32 GB RAM · CPU 12%` on the terminal, elsewhere the memory alone, `18 / 32 GB` beside a memory icon, without the CPU load. Windows only, and it needs `node` on the PATH; left out elsewhere or when the reading fails. The load is the average since the previous reading, so it is left out on the first one and when the previous one is more than 60 seconds old.
- The last test run: `✓ 53 tests` in green or `✗ 2 failed` in red on the terminal; elsewhere `53 tests` beside a check or `2 failed` beside a cross, after the memory. It is read from the output of the last `Bash` or `PowerShell` call whose command looks like a test run (it holds `test`, `spec`, `jest`, `vitest`, `pytest`, `mocha` or `playwright`) and that printed totals (`# pass 13`, `53 pass`, `13 passed`, `2 failed`, `5 passing`); runs by subagents count too. It is left out before the first run.
- The prompt cache countdown, `4:12` (or `1:02:05` over an hour) in green while the cache is warm; nothing when it is cold. It redraws once a second only while warm.
- On the terminal the pane lists the table word for word, grouped by state (In progress, Question, Blocked, Pending, Other, Done, Dropped), and, when the item folder has an `AUDIT.md`, a second "Final review" section built the same way.
- Off the terminal (desktop app, VS Code, mobile) the pane is a table on a dark card, centered and at most 120 columns wide. The `Table` button asks for the whole window; leave with `Close` at its top right or with Escape. `/item-tasks` opens the same table in the pane's usual place. An app without a full-window seat places the pane as usual. Both open it on All, at the first page, with no search, and it starts over the same way when the chat moves to another item. Under 64 columns, or in the small (`widget`) seat, the pane lists the groups as on the terminal instead, with names that wrap.
- From the top, the card holds the item's name and `Close`; the meter with its percent and the counts in color; tabs with their counts (All, In progress, Pending, Done, Dropped; Pending holds the question, blocked, pending and other tasks) with a `Search` field at their right; a column header; 12 tasks a page between hairlines, each with a state badge, a `NEW` badge for a task that starts with `🆕`, the task's short code (`A1`, `XY3-Z`: two to eight characters, a capital first, capitals, digits and hyphens with at least one digit, one optional lowercase letter at the end, and more text after it) in its own column, and its name with the note; the final review line, when `AUDIT.md` holds a task table with rows; and a pager with page numbers, `‹ 1 2 … 37 ›`, the current one filled. A column no task uses is left out.
- Click a tab to filter and a page number or an arrow to page; a tab and a new search go back to the first page. The search filters the tab by code and name, note included, whatever the case; it ignores blanks at the ends and holds up to 200 characters. The tab counts stay those of all the tasks. With no item, no items root or no `STATUS.md` the card says so under its header.

## What it reads

On Windows each chat reads the memory and the CPU load when it starts and every 10 seconds, with one short `node` process (so `node` must be on the PATH). Elsewhere it runs no process.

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
2. The chat title, when it starts with `NNN - ` or `NNN `, with an optional `🧠 ` or `🤖 ` marker in front.
3. The last prompt you typed that names an item, by its number or its name. Prompts that come from tools, peers or notifications are ignored, and so is any harness block inside a prompt (`<system-reminder>`, `<task-notification>`, ...).

## Commands

- `/item-tasks` opens the pane.
- `/item-tasks NNN` pins item `NNN` for this chat.
- `/item-tasks clear` removes the pin.
- `/item-tasks root <path>` saves the items folder. `/item-tasks root` shows it. `/item-tasks root clear` drops the saved value.

## Items folder

The folder is the one saved by `/item-tasks root <path>`, else the `root` setting of the mod ("Items root", in the mod settings). With neither, the meter shows `0/0` and the pane explains how to set one.

The files are read again when a chat starts, when a turn ends, after any command and every 30 seconds. Nothing is written except the saved pin and root, and one heartbeat: when a chat starts the mod stores `heartbeat:<session>` with the start time in its own store (`~/.claude/plugins/store/`), as proof that this chat ran it, and deletes heartbeat keys older than 14 days. A store that fails is ignored.

## Install

Copy this folder to `~/.claude/skills/item-tasks/` and open a new chat.
