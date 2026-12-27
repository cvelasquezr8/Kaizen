---
name: table-tasks
description: Live status table of an item's tasks (done, in progress, pending, questions or blockers), kept in the item's STATUS.md. Use when a plan is created, at every task transition, and when the owner asks where an item stands.
argument-hint: "Item number or name (optional; defaults to the item in this conversation)"
---

The **status board** of an item is one file, `STATUS.md` in the item folder (the folder that holds the item's feature document, as the project decides). It is a view copied from the `## Tasks` table of the feature document, which is the source of truth: update the document first, then the board. It is born with the plan, changes at every task transition, and this skill renders it as a **live status**: the board corrected by what is true right now.

Method: `method/planning.md`, Task table; template: `templates/tasks.md`.

## Board format

```markdown
# Status - <item>
Updated: <YYYY-MM-DD HH:MM> (<what changed>)

| Task | State | Validator | Expected | Files | Detail | Updated |
|---|---|---|---|---|---|---|
| T1 short name | done | the validator command that ran | the `Expected:` line, written before the run | src/export.js | S1; worker; depends on none; risk normal; commit id | 2026-11-24 |
| T1a sub step | done | its own validator command | its Expected | src/export.js | S1; worker; depends on T1; risk normal; commit id | 2026-11-24 |
| T2 short name | in progress | the planned validator command | its Expected | src/footer.js | S2; worker; depends on T1; risk normal; what it waits on | 2026-11-24 |
| T3 short name | pending | the planned validator command | its Expected | src/totals.js | S3; worker; depends on T2; risk high: external service; blocker, or "next" | 2026-11-24 |
| T4 short name | question | the planned validator command | its Expected | none | S4; risk normal; the open question, numbered in the list below | 2026-11-24 |

## Questions and blockers
1. <question only the owner can answer, or blocker outside the team> (blocks T4)
   Example: <optional indented lines: a concrete example of the problem>
```

Validator: every task has one. A `done` row with an empty Validator means the task was never checked, so it is probably not complete; never close a task without filling it. Subtasks: a row is a subtask of another when its task id (first token of the Task cell) is the parent id plus lowercase letters or `-` and more (`T1a`, `T1-b` under `T1`; a digit does not count, `T12` is not under `T1`). When a condition that needs its own work appears inside a task, add it as a new subtask row (`new` in Detail) with its own validator; never fold it into the parent's Detail. Questions: name the blocked task ids as whole tokens (`blocks T4`); optional indented lines under a question (for example `Example:`) are shown with it.

States: `done` (outcome observed, validator filled, the verdicts of the auditors of its risk tier (`method/judges.md`) recorded), `in progress` (work or a correction batch or recheck running), `pending` (not started, or waiting on another task), `question` (waits on the owner), `blocked` (waits on someone outside, or on an auditor or an open finding), `dropped` (with the reason). `partial` and `pending validation` are results, not states: show them as `blocked` or `in progress` with the reason in Detail. One row per task of every feature document of the item; rows stay one-to-one with the source table; never group rows. The observed validator output goes in Detail or the feature document's Log, never in Expected. `new` in Detail marks a row added later.

## Steps

1. **Pick the item.** The argument when given, otherwise the item this conversation works on. If none can be named, ask which one and stop.
2. **Create the board when it is missing**: copy it from the item's feature documents (`## Tasks` rows and last `## Log` entries), then save it. Plans create it at their first write, together with the feature document. Every new task table also gets its audit table at the same time: the feature document's `## Final review` table and the item's `AUDIT.md` (the `table-audit` board), so a task table never exists without its audit table.
3. **Make it live**: compare every row with the newest evidence: the feature documents, the latest audit reports, and this conversation (workers and sessions running now, results that arrived since the last update). The observed result wins: rewrite the State, Validator, Detail and Updated cells of each stale row, add missing tasks as rows marked `new`, update the `Updated` line, and save the board.
4. **Rebuild the dashboard** only when the project has one, with the project's own command.
5. **Render** as four sections, each a compact table: Done, In progress, Pending, Questions and blockers (questions as a numbered list). Section headings follow the owner's language; every cell and question is copied verbatim from the saved board. Finish with one line naming the next step.

Done when every task of every feature document appears in exactly one row, every row matches the newest evidence, and the saved board equals what was shown, word for word.

## Same words every time

The board is the one place to answer "how are we doing" questions, so every session answers with the same words:

- Copy rows verbatim from `STATUS.md`. Never summarize, translate, reword or regroup them in the answer.
- A task name (the Task cell) is fixed once the row exists. Never rename or merge it; only State, Validator, Expected, Detail and Updated change; Expected changes only together with its Validator, with the reason logged.
- A new task enters as a new row marked `new` in Detail. It never replaces or rewrites an existing row; a task that stops making sense becomes `dropped` with the reason.
- One task table per board. A new row goes inside that table, after its last row, with no blank line inside the table; never above the title and never in a second table. The item-tasks band and the task-close-check hook read only that table and flag every task row outside it.

## Keeping it current

Whoever closes, starts, blocks, reopens or drops a task updates the feature document's task row first and the board row in the same turn. A question raised to the owner gets its row and list entry when it is asked; the owner's answer moves it on.
