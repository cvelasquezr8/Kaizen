---
name: table-audit
description: "Live table of an item's final review only (the last checks before delivery: final test runs, squash, history bundle, live checks, final audit, publish), kept in the item's AUDIT.md. Use when a final-review plan is created, at every final-review task transition, and when the owner asks how the final review stands. The item's general tasks stay in STATUS.md (table-tasks)."
argument-hint: "Item number or name (optional; defaults to the item in this conversation)"
---

The **final-review board** of an item is one file, `AUDIT.md` in the item folder (the folder that holds the item's feature document, as the project decides). It is a view copied from the `## Final review` table of the feature document, which is the source of truth: update the document first, then the board. It holds only the final review: the last tasks that prove everything works and deliver it (final test runs, squash, history bundle, live checks, final audit, publish). The item's general tasks stay in `STATUS.md` and are shown by `table-tasks`; `STATUS.md` keeps one row for the whole final review that points to `AUDIT.md`.

Method: `method/planning.md`, Audit table; template: `templates/audit.md`.

## Board format

```markdown
# Final review - <item>
Updated: <YYYY-MM-DD HH:MM> (<what changed>)
Plan: <the feature document that holds the Final review table>

| Task | State | Validator | Expected | Updated |
|---|---|---|---|---|
| Final tests (Done means) | done | `the validator command that ran` | the `Expected:` line, written before the run | 2026-11-26 |
| Squash to delivery branch (delivery strategy) | in progress | `the planned validator command` | its Expected | 2026-11-26 |

## Blockers and owner decisions
1. <decision only the owner can make, or blocker outside the team> (blocks the Publish row)
```

- **Validator** and **Expected**: every row has one runnable command and its `Expected:` line, written before the check runs. The observed output goes in the feature document's Log, never in Expected. A `done` row with an empty Validator was never checked.
- **Real cases**: every row is a case that runs on the delivered state and can fail, and its Task cell ends with `(<source>)`: the spec, Done-means rule, risk or owner rule it proves. How to derive rows: `templates/audit.md`.
- **Auditors**: the final audit row is `done` only when both auditor reports exist and the orchestrator logged the decision, including finding-verifier counts when findings were raised ("3 reported, 2 unique, 1 confirmed"). The reports and the decision live in the feature document's Log and the audit reports, not in the board.
- **States**: `done`, `in progress`, `pending`, `question`, `blocked`, `dropped` (with the reason), same meaning as in `table-tasks`. `partial` and `pending validation` are results, not states: show them as `blocked` or `in progress` with the reason in the Log.
- Rows are fixed: never renamed, translated or deleted. Only State, Validator, Expected and Updated change; Expected changes only together with its Validator, with the reason logged. A row added later is marked `new` in its Task cell, for the audit table only, because `templates/audit.md` has no Detail column (the task table marks it in Detail).

## Steps

1. **Pick the item.** The argument when given, otherwise the item this conversation works on. If none can be named, ask which one and stop.
2. **Create the board when it is missing**: one row per task of the final-review plan (the feature document named on the `Plan:` line), plus the `STATUS.md` row that points to it. A final-review plan creates the board at its first write. Run `node "$KAIZEN_ROOT/skills/table-audit/check-audit.mjs" <item-dir>`; the step is done only on `AUDIT OK` (for a plan's Final review alone: `--plan <feature document>`).
3. **Make it live**: compare every row with the newest evidence: the document's `## Final review` and last `## Log` entries, the latest audit reports, and this conversation (workers, sessions and background runs active now, results that arrived since the last update). The observed result wins: rewrite the State, Validator, Expected and Updated cells of each stale row, add missing tasks as rows marked `new`, update the `Updated` line, and save. Update the pointer row in `STATUS.md` with the board's overall state. Run `node "$KAIZEN_ROOT/skills/table-audit/check-audit.mjs" <item-dir>`; the step is done only on `AUDIT OK`.
4. **Render** as four compact tables: Done, In progress, Pending, Blockers and owner decisions (numbered list). Section headings follow the owner's language; every cell is copied verbatim from the saved board. Finish with one line naming the next step.

Done when every task of the final-review plan appears in exactly one row, every row matches the newest evidence, and the saved board equals what was shown, word for word.

## Same words every time

- Copy rows verbatim from `AUDIT.md`; never summarize, translate, reword or regroup them in the answer.
- A task name (the Task cell) is fixed once the row exists; only State, Validator, Expected and Updated change.
- A new task enters as a new row marked `new`; a task that stops making sense becomes `dropped` with the reason.

## Keeping it current

Whoever closes, starts, blocks, reopens or drops a final-review task updates the feature document's row first and the board row in the same turn, and shows the whole board to the owner after every transition.
