# run-validator
Runs the validator command of a task row, compares its output with the row's Expected literals, records the run and exits `0` (pass), `1` (fail) or `3` (could not run). It reads rows with the plan-lint parser and the board parser; it never edits a plan, a board or a Log. No dependencies; Node 20+; needs `bash` on PATH.

```
node tools/run-validator/run-validator.mjs <plan.md> [<row>...] [--cwd <dir>] [--timeout <s>] [--out <dir>]
node tools/run-validator/run-validator.mjs <item-dir> <task-id> [<row>...] [--cwd <dir>] [--timeout <s>] [--out <dir>]
```
- A folder as the first argument selects item mode. No row named: every row that is not dropped, in table order.
- `--cwd`: folder the command runs in. Default: the current folder.
- `--timeout`: whole seconds, 1 to 86400. Default 600. When it fires, the run is COULD NOT RUN (`timeout after <s> s`).
- `--out`: folder for the records. Default: `validator-runs/` next to the plan.

## Rows
- Row id: the first word of the Task cell that holds a letter or digit, so a marker in front of it is skipped. Matched exactly, case included. A named row that is missing, appears twice or differs from another only by case, or is dropped, is COULD NOT RUN (`no row <id>`, `row <id> is ambiguous`, `row <id> is dropped`). A plan with no task table is COULD NOT RUN (`no task table in <file>`).
- Item mode: the board is `<item-dir>/STATUS.md`. Its row for the task id is the one whose Task cell starts with that id (`no task row <id> in STATUS.md`, `task <id> is dropped`). The plan is the one `.md` file under the item (archived sessions, `audits`, `handoffs`, `.git` and `node_modules` skipped) whose name holds the task id, ignoring case and not next to a letter or digit, and that has a task table (`no plan for <id>`, `<n> plans for <id>: <paths>`).
- Command: the one backticked span in the Validator cell; text outside it is a note. None, or two or more, is COULD NOT RUN. A placeholder such as `<work commit>` is COULD NOT RUN (`placeholder <...> is not filled`); it starts with a letter and does not end with a space, so `sort <in >out` is a command.
- Expected: the Expected cell, or when it is blank (empty, `-`, `—`, `TBD`) the text after the first `Expected:` found outside backticks in another cell of the row (never the Validator cell), to the end of that cell. Its literals are every backticked span and every double-quoted string. None is COULD NOT RUN (`Expected has no literal to compare`).

## Verdict
The command runs as `bash -c`, stdin closed, stdout and stderr merged. A literal is found when it occurs in the output (CRLF read as LF) and, where it starts or ends with a letter, digit or `_`, the character next to it on that side is not one (`exit=1` does not match `exit=10`).
- PASS: exit 0 and every literal found.
- FAIL: an exit from 1 to 125, or exit 0 with a literal missing. A validator that must fail is written `! <command>`, or echoes its exit and expects that text.
- COULD NOT RUN: bash not found, spawn error, timeout, ended by a signal, exit 126 (not runnable), 127 (command not found) or above 127 (`exit <n> (a signal or a fatal error)`). On a timeout or a signal the record still lists which literals the output held.

## Exit codes
- `0`: every selected row passed.
- `1`: any row failed (wins over `3`).
- `3`: no failure, and a row or a lookup could not run. `3` is never done: treat it as not run.
- `2`: usage error (no argument, unknown option, option without value, bad `--timeout`, item folder without a task id). The message starts with `usage:`; nothing runs.

Stdout: one line per row, `<row>: PASS|FAIL|COULD NOT RUN (<reason>) -> <record>`, then `  missing: <literal>` per missing literal (`-> not written: <message>` replaces the record path when it could not be written); lookup errors as `run-validator: <message>`; last line `run-validator: PASS|FAIL|COULD NOT RUN`.

## Record
One file per row, `<out>/<plan name without .md>.<row>.txt`, overwritten on each run. Bytes of the row id outside `A-Za-z0-9._-` become `%XX` (`T/1` is `T%2F1`). Lines in order: `run-validator: <plan> <row>`, `time:`, `cwd:`, `head:` (git HEAD of the cwd, or `none`), `command:`, `expected:`, one `found:` or `missing:` per literal, `exit:`, `seconds:`, `verdict:`, `--- output`, then the full output. A row that exists but could not start (command, Expected or dropped errors) still gets a record without output. An unknown row gets none.
The record is written to `<record>.<pid>.tmp` and renamed over the record path, so a link already at that path is replaced, never written through. If the write fails, the row's FAIL stays FAIL, a PASS becomes COULD NOT RUN (`record not written: <message>`), a COULD NOT RUN keeps its reason plus `; record not written: <message>`, and later rows still run.

## Limits
- On timeout the tree is killed: `taskkill /T /F /PID <pid>` on Windows (called by its absolute path under `SystemRoot`; exit 0, 128 and 255 count as done; if it cannot start or exits otherwise, the reason ends with `(tree kill failed: <reason>)`; the shell is also killed directly in every case), `SIGKILL` to the process group on POSIX. Only descendants still linked to the shell are reached. A descendant whose parent already exited (Windows) or that left the process group (POSIX, `setsid`) survives; the test pins this.
- Expected qualifiers (`30 or more`) and negative wording (`no match lines`) are not compared; only literals are. The record lists what was compared.
- No retry: the runner runs each row once. Re-dispatching a worker is the caller's step.
- A validator command that writes files is outside the read-only rule; the tool itself writes only the records.
- The module exports `commandOf(cell)` (`{ command }` or `{ error }`), `literalsOf(text)`, `compare(output, exit, literals)` (`{ verdict, found, missing }`), `findPlans(dir, ids)` (a Map from each id to the plans of the item folder that item mode would take, found in one walk), `planOfItem(item, id, plansOf)` (the item mode lookup, `{ file }` or `{ message }`; `plansOf` hands it plans already found) and `main(argv)` (returns the exit code).
- The close hook (`hooks/task-close-check`) uses the lookup to name the command above for a task closed with no passing record; it reads the records of `validator-runs/` next to the plan, so records written elsewhere with `--out` are not seen.

Test: `node --test tools/run-validator/run-validator.test.mjs` (about 45 s; runs real bash commands in temp folders, kills only its own test processes).
