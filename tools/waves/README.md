# waves

Says which tasks of a plan can run at the same time, from its task table. Read only. Node 20+, no dependencies.

```bash
node tools/waves/waves.mjs <plan.md> [--json]
```

It reads the one Markdown table (outside code fences) with the columns `Task` and `Files`, and uses `State`, `Detail` and `Depends` when present.

A file it could read only by guessing is refused, with the line:

- two or more tables with `Task` and `Files` columns, also one in an HTML comment or an indented block;
- a table line that belongs to no table: rows cut off from their header, or a delimiter row with fewer than three dashes;
- a column of the task table outside this list: `Task`, `State`, `Validator`, `Expected`, `Files`, `Detail`, `Updated`, `Risk`, `Depends`, `Depends on`, `Dependencies` (bold, code ticks and letter case are ignored).

| Read from | Meaning |
| --- | --- |
| `Task` | the id is the first word of the cell, without marks or one trailing colon, dot or comma |
| `State` | `done`, `dropped`, `in progress`, `pending`, `question` or `blocked`; `pending` when there is no column |
| `Depends` | a list of ids. A column named `Depends on` or `Dependencies` is read the same way |
| `Detail` | the list of ids after `after` or `depends on`, up to the next full stop, semicolon or end of the cell; `est N min` is the estimate (rule below), 60 when absent |
| `Files` | paths, in the strict format below |

## Strict format

Free text cannot be read completely, so the tool accepts one format and refuses the rest. It exits 1 with one line that names the task, the text and what it could not read.

A `Files` cell is a list of entries separated by commas or semicolons. Each entry is one plain relative path, in code ticks or not, with an optional `:12` or `:12-20` and an optional note in parentheses. A path uses letters, digits, `.`, `_`, `-` and `/`, does not leave the repository, and holds a `/` or ends in a file extension. No part ends in a dot and only the last part looks like a file name (`a.md/b.md` is refused), and `n/a` and a path wrapped in `_` are refused. The only other entries are `none` and `item folder only`.

| Accepted | Refused |
| --- | --- |
| `src/app/, README.md (one line)` | `one row in README.md` |
| `` `tools/a.mjs:10-20` `` | `a.js and b.js` |
| `./Makefile, item folder only` | `Makefile, src/*.js` |

Lists of ids (`Depends`, and after `after` or `depends on` in `Detail`) are joined by commas, spaces, `/`, `+`, `and` or `&`. Parentheses and emphasis marks around an id are ignored, and so are emphasis marks around `after` and `depends on`. `-`, `none` and an empty `Depends` cell mean no dependency. Any other word is refused, so write `after T1, T2; then the review`, not `after T1 lands`.

A `State` may carry emphasis marks and one note in parentheses. Every row has as many cells as the header and a `Task` cell; the table ends at a blank line or a heading, and no row may follow it; `Task`, `State`, `Detail` and `Files` appear once. A pipe inside a code span is written `\|`.

Also refused, with exit 1:

- an id in more than one row of the task table, done and dropped rows included; the line names the id and both line numbers;
- in a `Detail` list after `after` or `depends on`, a `(` that is never closed (`after (T1; T2)`) or a joiner with no id after it (`after T1,`, `after T1 and`); `Build it (after T1)` is read;
- in a `Detail` list, ids of the table alone behind the `;` that ends it, up to the next full stop, semicolon or closing parenthesis (`after T1; T2`); `S4 (after T1; est 30 min)` is read;
- two ids glued by a dot (`T1.T2`, also with code ticks or emphasis marks around each); an id of the table that holds a dot (`T1.2`) is read;
- more than one estimate in the `Detail` cell of a task that is not `done` or `dropped`, or one that cannot be read (rule below);
- in a file where no task table is seen, a delimiter row that belongs to no table, such as `|--|--|`; the line names it. A valid table of one column and its rows are not such rows.

The estimate:

- read: `est N min`, `est N minutes` or `est N h` (hours), with or without a colon after `est`;
- refused: with a second duration behind it, joined by spaces, `and`, `to`, `or`, `plus` or punctuation other than `;` and `.` (`est 1 h, 30 min`), or a bare number that ends the clause (`est 1 h 30`);
- refused: any other number right behind `est` unless it starts a date, and a duration behind other punctuation (`est. 30 min`, `est ~30 min`);
- anything else is no estimate, so 60 (`no est. 2 auditors`, `EST 2026-12-28`, `src/est/2.js`).

Two tasks conflict when they name the same path, or one path is a folder that holds the other. `./` is the whole repository and conflicts with every path.

Output:

```
Running now: T4 (20 min)
Wave 1: T1 (45 min), T2 (90 min)
Wave 2: T3 (30 min)
Waiting for running tasks: T3 waits for T4
Not startable: T5 (blocked), T6 (pending, waits for T5)
Critical path: T2 -> T3 (120 min)
Total: 305 min
```

- Tasks in progress are listed under `Running now`. When two of them share a file, `Running tasks that share a file:` follows.
- Tasks in `question` or `blocked`, and pending tasks that wait for one, are not placed in waves: `Not startable:` lists them. They count in the total and are left out of the critical path.
- A line with nothing to say is left out.
- Wave 1 can start now: a task that conflicts with a running one, or depends on it, goes to the earliest later wave where it also has no conflict. `Waiting for running tasks:` under the waves names each such task and what it waits for. When every task left waits, the first line is `Wave 1: none`.
- Each task goes to the earliest wave where all its dependencies are in earlier waves and it conflicts with no task already there. Table order breaks ties.
- The critical path is the chain with the largest sum of estimates (when the sums tie at 0, the longest chain). A link is a dependency, or a conflict with a task of an earlier wave or a running one.
- `--json` prints `{running: [{id, minutes}], sharing: [[id, id]], waves: [[{id, minutes}]], waiting: [{id, for: [id]}], notStartable: [{id, state, for: [id]}], criticalPath: {tasks, minutes}, totalMinutes}`.

Limits:

- A dependency written without `after` or `depends on` in `Detail` (`needs T1`) is not read.
- A note in parentheses is not read: a path or an id written only there is not seen.
- A duration written without the word `est` (`30 min`) is not read.
- Behind the `;` of a list, text that holds any other word is not read, ids included (`after T1; T2 as well`).
- Letter case counts when paths are compared.
- Rows glued with no blank line under another table are rows of that table, and are not seen.
- An example table with `Task` and `Files` in an HTML comment is planned when it is the only one, also if the real table has no `Files` column.
- A cut-off row with no leading pipe under a piped table is not seen.
- A table headed `_Task_` or `_Files_` is not a candidate.

Exit codes: 0 printed; 1 a table or cell it cannot read, an unknown dependency id or a cycle (the task or ids are named); 2 usage, unreadable file, no such table (the header line of a table with a `Task` column and no `Files` column is named), or a cell longer than 10,000 characters.

Test: `node --test --test-reporter=tap tools/waves/waves.test.mjs`
