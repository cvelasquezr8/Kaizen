# item-tasks

Shows how far the work item of the current chat is, from its `STATUS.md` task table. It reads files only: no model calls, no prompt changes, no tools, so it costs no tokens.

## What you see

- Desktop app: a small cell at the bottom right of the footer, next to the message box. Click it to open the pane.
- Other surfaces (terminal, VS Code, mobile): a row above the prompt with a `Table` button that opens the pane.
- The meter reads like `101 · 18/25 done · 72% ████████░░░ · 2 in progress · 1 question · 1 blocked`. Dropped tasks are left out of the total. With no item it reads `0/0`.
- The pane lists the table word for word, grouped by state (In progress, Question, Blocked, Pending, Other, Done, Dropped), and, when the item folder has an `AUDIT.md`, a second "Final review" section built the same way.

## What it reads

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
3. The last prompt you typed that names an item, by its number or its name. Prompts that come from tools, peers or notifications are ignored.

## Commands

- `/item-tasks` opens the pane.
- `/item-tasks NNN` pins item `NNN` for this chat.
- `/item-tasks clear` removes the pin.
- `/item-tasks root <path>` saves the items folder. `/item-tasks root` shows it. `/item-tasks root clear` drops the saved value.

## Items folder

The folder is the one saved by `/item-tasks root <path>`, else the `root` setting of the mod ("Items root", in the mod settings). With neither, the meter shows `0/0` and the pane explains how to set one.

The files are read again when a chat starts, when a turn ends, after any command and every 30 seconds. Nothing is written except the saved pin and root.

## Install

Copy this folder to `~/.claude/skills/item-tasks/` and open a new chat.
