# Task table
Read when: Templates for goal, brief, gaps, task table, audit
Created together with its audit table. Method: `method/planning.md`, Task table.

## Task table
| Task | State | Validator | Expected | Files | Detail | Updated |
| --- | --- | --- | --- | --- | --- | --- |
| T1 Export header | pending | `npm test -- export.spec` | `12 passed, 0 failed` | src/export.js | S1; worker sonnet/high; depends on none; risk normal; est 30 min; RED/GREEN pending | 2026-12-04 |

Rows are fixed: never renamed, translated or deleted. Only State, Validator, Detail and Updated change; Expected changes only with its Validator, reason logged. Detail: `S#; worker sonnet/high; depends on Tn; risk <flag>; est <n> min; commit or RED/GREEN evidence`. States: `done`, `in progress`, `pending`, `question`, `blocked`, `dropped`. A later row carries `new` in Detail; a side condition is a subtask (`T1a`) with its own validator. Files: the paths the task edits, separated by commas, or `none` (format: `tools/waves/README.md`). A `done` row without a validator is not done. A `done` row also needs the audit reports of its risk tier (`method/judges.md`): the validator alone at low, the validator and Codex at medium and high; no marker exempts the validator.
