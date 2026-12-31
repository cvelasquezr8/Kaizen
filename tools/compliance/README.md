# compliance: proof that every closed task meets Done means

Why: a close that only says `done` proves nothing. This tool reads the board of an item and checks, for each closed task, the artifacts the method asks for, then checks the item itself. It is read-only, except with `--sync-readme`.

```bash
node tools/compliance/compliance.mjs <item-dir> [--last N | --task <id> ...] [--memory-project <p> | --no-memory] [--kaizen-root <dir>] [--sync-readme]
```

Node 20+, no dependencies, Windows and macOS.

## What is checked

Closed tasks are the rows of the first table of `<item-dir>/STATUS.md` with Task, State and Updated columns whose State is exactly `done`. The task id is the first word of the Task cell that is letters then digits, with punctuation and emoji around it ignored (the rule of the `task-close-check` hook).

| Check | A gap when |
| --- | --- |
| `validator` | the Validator cell holds no backtick-quoted command |
| `tier` | `audits/<id>-tier.txt` claims `TIER low` and the claim is not proven (see Review tier); the detail names why |
| `reports` | `audits/<id>-validator.md` or, unless the review tier is a proven low, `audits/<id>-codex.md` is missing; a legacy root file `audits-<ids>-<kind>.md` counts when its dash-separated `<ids>` hold the id as whole parts (`T21-T17` counts for both; `T7b-1` and `T7b-a` do not count for `T7b`) |
| `gate` | an audit report found has no valid last `kaizen-gate` block, its gate is not `status: PASS` with `blocking: no`, its candidate does not match the row's `delivered:` token, or the validator and codex gates name different candidates |
| `ledger` | `metrics/ledger.jsonl` has no `task` row with a numeric `estimate.wallMs` (any row of the task; 0 counts), no `tdd` row, no `audit` row, no `codex` row (not needed at a proven low tier) or no `close` row for the task. The `codex` row is also not asked for when another model made the second audit: no `audit` row of the task names Codex, and an `auditor` holds the word `critic` or two `validator` rows are of the same round (a `panel` row is no second auditor) |
| `memory` | no memory whose title holds the id as a whole word (see below) |

Item checks are reported as task `item`:

| Check | A gap when |
| --- | --- |
| `board` | a done row whose Updated cell is not a `YYYY-MM-DD` date, often a cell shifted by an unescaped pipe (the detail gives the cell count when it differs from the header); such a row ranks oldest for `--last` |
| `ledger` | `metrics/ledger.jsonl` has malformed lines (the detail names the first) |
| `readme` | the README `Updated:` date is not the latest Updated date of the done rows |
| `audit-table` | `skills/table-audit/check-audit.mjs <item>` exits non-zero, or is not found |
| `lessons` | `checks/check-lessons.mjs <item>` exits non-zero, or is not found |

The check scripts are looked up under `--kaizen-root`, else `KAIZEN_ROOT`, else two folders above this tool.

## Review tier

A task is judged by the validator alone only when its tier file proves the low tier; otherwise the validator and codex reports and the `codex` ledger row are all required (the `ledger` check above says when the row is not). `audits/<id>-tier.txt` has line 1 = the `tools/risk-tier` output line (`TIER <low|medium|high> candidate <id>`) and line 2 = `repo <absolute path> base <40-hex sha>`. The effective tier is low only when all hold:

- line 1 says `TIER low` with a 40-hex candidate that matches the row's `delivered:` token and the validator gate candidate;
- the task's own `task` ledger row has `base` and `risk`, `risk` is `normal` and the board row holds no `risk high`;
- line 2's base equals the ledger `base`, and its repository exists;
- `computeTier({ repo, base, head: candidate })` returns low.

Otherwise the effective tier is the higher of medium, the recorded or board flag, line 1 and, when the computation ran, its result, and when line 1 said low a `tier` gap names why: `tier candidate <id> is not the delivered <token>`, `no recorded base for <task>`, `recorded risk high`, `tier base <sha> is not the recorded base <sha>`, `tier repo not found`, `recorded tier low, computed <tier>` or `tier file unreadable` (also the detail for a file that cannot be parsed, a low claim without a 40-hex candidate, or a repository that cannot compute the range). With no tier file the task is medium, or high when flagged, and no gap is added. The module exports `tierOf(dir, id, row, ledger)` for the close hook.

## Markers

Read from the Validator cell, case-insensitive, at the start of a word. There is one marker, and it exempts what has nothing to prove:

| Marker | Exempts |
| --- | --- |
| `tdd: n/a` | the `tdd` row |

A task whose `task` ledger row has type `doc/method` needs no `tdd` row either. No marker exempts an audit report, its gate, the `audit` or `codex` row, or the `task`, `close` and validator checks.

## Gate block

Every audit report ends with a `kaizen-gate` block, which the `gate` check reads (a missing report is only a `reports` gap):

```kaizen-gate
status: PASS
blocking: no
blockers: none
candidate: 3f9c2ab
suggested_next: close the task
```

Fields, one `name: value` line each, in any order: `status` (PASS or FAIL), `blocking` (yes or no), `blockers` (`none`, or the blocking finding ids, comma-separated; `none` exactly when `blocking: no`), `candidate` (the commit sha the auditor judged, or the sha256 of the diff it judged, `git diff <base> | sha256sum`: 7-64 lowercase hex), `suggested_next` (text). The last block of a report counts.

Binding: the task row names what the close delivers in exactly one `delivered: <sha or digest>` token (any cell); each report's last candidate must match it (one is a prefix of the other), and both reports of a task must name the same candidate.

The parser is `readBlock(text, name, fields)`, exported by this tool and also used by the close hook for the `kaizen-close` record (an optional fourth argument names fields that may be absent; the record's `tier` is one): a fence line is exactly three backticks (plus the name for the opener; trailing spaces and a CR are allowed), only the last opener counts, and an unclosed fence, a malformed line, an unknown, repeated or missing field and a value its rule rejects are errors.

A gap that quotes what an audit report says (a field name or value of its gate block, its blockers, a source or finding id of its findings block) writes it through the exported `reportValue(text)`, as a gap may be read as an instruction: a plain value (at most 65 characters, only letters, digits and `.` `_` `-` `:`, in a list joined by `,` or `;` with at most one space after) is printed as it is; anything else is quoted on one line, cut to 40 characters, with each character a shell reads written as its code. The `kaizen-close` record is the session's own text and keeps its values.

## Findings block

A verdicts file, `audits/<id>-verdicts-r<n>.md`, ends with the list of the round's merged findings, which the close gate turns into ledger rows:

```kaizen-findings
U1 CONFIRMED validator:F2,codex:F1
U2 REFUTED codex:F3
```

Each non-blank line is `U<n>`, a verdict (`CONFIRMED`, `REFUTED`, `UNPROVEN` or `UNVERIFIED`) and the raw findings it merges as `<auditor>:<id>`, comma-separated with no spaces; or the block is the single line `none`. `<auditor>` is a role of `auditor_roles` in `tools/metrics/config.json` (`validator`, `codex`, `verifier`, `recheck`: a recheck auditor is `recheck`, whatever agent ran it) or `critic`, `panel` or `panel-<lens>`, or `hub` or `orchestrator` for a finding the orchestrator raised itself (a source only: it gets no zero row and never counts as an auditor with a report). Fences work as in the gate block and only the last opener counts. Unlike a gate block, this one is the last thing in the file: any non-blank line after its closing fence rejects it (`bad kaizen-findings block: text after the block at line <n>`), which also refuses an example inside a longer fence. The block is taken whole or not at all: a line of another shape, an unknown auditor, a repeated id, a source listed twice, `none` beside other lines, an empty block or an unclosed fence rejects it, naming the line of the file (`bad kaizen-findings line <n>: <why>`). Reported = sources, unique = lines, confirmed = `CONFIRMED` lines.

Only `<id>-verdicts-r<n>.md`, with `n` from 1 and no leading zero, is a verdicts file. Any other name in `audits/` that starts `<id>-verdicts` is a gap. A bad-line or bad-block gap starts with the file, `audits/<file>: `.

`readFindings(text)` is the parser, `findingRounds(dir, id)` gives the rows the verdicts files of a task call for and `missingRows(rounds, id, ledger)` those the ledger lacks. Audit rows are the ones `metrics findings --record` derives, plus a zero row for a validator, codex or recheck report of the round with no line: the first reports and legacy root files are round 1, a report named `-r<n>` is round `n`, a bare recheck is round 2. Panel and critic reports get no row. A round differs, and gets nothing, when the ledger holds a finding the block does not give, or other sources, verdict or counts; `outcome`, `where` and the rows of other auditor names are free. A round with an audit row of any name is sealed: when it lacks a finding the block gives, it gets nothing either.

## Memory

With a memory project (`--memory-project`, else `KAIZEN_MEMORY_PROJECT`) the tool runs `engram search <id> --project <p> --limit 10` and looks for a result line `[n] #<num> (<type>) — <title>` whose title holds the id as a whole word (case-sensitive; inside a dash-joined list `T21-T17` each id matches, `A5b-5` is not `A5b`). `KAIZEN_ENGRAM_BIN` replaces the `engram` command (a path ending in `.mjs` or `.js` runs with Node). When Engram is not installed, the memory fallback under `<kaizen root>/tools/memory-fallback/` is searched instead. A call that takes longer than `KAIZEN_ENGRAM_TIMEOUT_MS` (default 10000) is a gap that says it timed out. With neither source, or without a project, the gap is `memory save not provable`. `--no-memory` skips the check (the close hook proves the save from the transcript).

## Output and exit codes

One line per task, `PASS <id>` or one `GAP <id> <check>: <detail>` per gap, then `GAP item <check>: <detail>` lines, then `COMPLIANCE OK <item>: <n> tasks` or `COMPLIANCE FAIL <item>: <n> tasks, <g> gaps`.

| Exit | Meaning |
| --- | --- |
| 0 | no gap |
| 1 | at least one gap |
| 2 | usage error: unknown option, no readable `STATUS.md` or task table, `--last` not a positive integer, unknown `--task` id, `--last` with `--task` |

`--last N` takes the N done rows with the latest Updated dates (board order breaks ties). `--task <id>` may repeat. By default every done row is checked.

## README status

`--sync-readme` first brings the item `00-README.md` to the board: `Updated:` becomes the latest Updated date of the done rows, and one line `Board: <d> done, <i> in progress, <p> pending, <o> other; last close <id> <date>` follows it; any `Board:` line of the header replaces the old ones. Only the header (before the first `## ` heading) is read and rewritten, and a State counts only when it is exactly `done`, `in progress` or `pending` (anything else is `other`). Every other byte stays, line endings and bytes that are not valid UTF-8 included, `Status:` is never touched, and nothing is written when nothing changes. The same step runs alone with `node tools/compliance/readme-status.mjs <item-dir>` and from the `task-close-check` hook. With no README, no `Updated:` line or no done row it writes nothing and says so.

## In the close hook

`hooks/task-close-check` runs these checks for each close it records, without the memory check. See its README for the log and enforce switch (`KAIZEN_COMPLIANCE`).

An item with `metrics/close-gate.json` also gets a close gate, which the hook runs before writing the close row through the exported `closeGate(dir, id, { row, detail, ledger })`. It returns the gaps as strings and throws, naming the report, when one cannot be read. It differs from the `gate` check above: every name of a report is read and links are not followed, a required report needs a well-formed block even after a recheck, a recheck report supersedes the first-round gates except a FAIL written after it, critic and panel reports are read too, `delivered:` is read from the Detail cell only, and ledger rows never count. `deliveredDiffer(details)` tells the hook whether the rows of a repeated id name different delivered work. For a task that would close, the hook also writes the rows of the findings blocks (see Findings block). The command line output is the same with or without the switch.

The metrics rule of the hook uses the exported `metricsGaps(dir, id, { ledger, tool, doneRows, reopened, boardIds })`: the metrics rows a done task lacks, each as `<what>: run <command>`, where `tool` is the absolute path of `metrics.mjs`, `doneRows` is how many done rows the board has for the id and `reopened`, for a task opened again, is the time after which its `audit`, `lesson` and `measure` rows must be written to count. With `reopened`, the texts `no audit row`, `no lesson row` and `no measure row` go on with ` since the task was reopened at <time>`. The audit command names the round after the highest `audit` round the ledger has for the id (rows from before a reopening included), 1 when it has none. Without `reopened` it ends with `backfilled=yes`: it is printed for a task already done, so the row is written after the work it tells of. With `reopened` it does not: the `close` row stays the first one, so the new row alone says when that delivery ended. In this order: `no estimate in minutes` (no `task` row of the id has a numeric `estimate.wallMs`; 0 counts), `no audit row (if nobody audited the task, have it audited now; never record an audit that was not made)`, `no codex row` (an `audit` row by `codex` and no `codex` row of the id, or, with `boardIds`, the ids the board has a row for, of a child id it owns: the exported `codexOwner(name, boardIds)` gives the owner of a report or row, the longest board id its name starts with, whole or then a dash, and the rest of the name), `no lesson row` (no `lesson` row of the id; with a signal its command does not offer `none`) or, in its place, `the lesson is none but the task has a signal (<list>)` (the latest `lesson` row of the id says `none` and the exported `signalsOf(ledger, id)` is not empty). `signalsOf` returns, in this order, `finding` (a `finding` row whose latest verdict is `CONFIRMED`, or an `audit` row with `confirmed` above 0), `correction` (a `correction` row) and `owner-correction` (an `owner-correction` row); the command of that gap offers only `kaizen:FILE, project:FILE or dropped:REASON`. Last, one gap about the latest `measure` row of the id, the first that holds of: `no measure row`; `the measure row is older than the last <kind> row` (the last `audit`, `correction` or `owner-correction` row, by time and, at equal times, by place in the ledger; a `close` row does not count); `the measure row was taken before the row was done` (its `doneRows` is under the board's); `the measure row has no reason for null <field>`. Its command is `measure '<dir>' --task '<id>'`. A missing `tdd` row is not one of them, and the command line does not run this function. An id the ledger refuses gets the single gap `no task id the ledger accepts: fix the id in its Task cell first`, with no command. The command of the estimate gap is the late task row of the ledger, `task task='<id>' 'type=<type>' backfilled=yes 'minutes=<minutes>'`: it is accepted with no task row and after one row without minutes. The note of the lesson command is printed as `'note=<none, kaizen:FILE, project:FILE or dropped:REASON>'`, so a reason typed inside the quotes, with a space, `#` or `;`, reaches the tool whole. The paths and the id of a command stand inside single quotes, which POSIX shells and PowerShell both read as plain text; a path that holds a quote (double and curly single quotes included), `$`, a backtick, `;`, `&`, `|`, `<`, `>`, a parenthesis, a brace, `%` or a control character gets no command, and the gap names the folder name to fix. The exported `shellWord(text)` gives a value printed outside a command: as it is, or, with one of those characters, as quoted data with each written as its code, a double quote excepted. The exported `errorText(error)` gives the text of a file error for a printed line: the path Node quotes at its end is written that way when it holds one of them.

`corrections.mjs` holds the rule of the hook for a correction of the owner (see the Owner corrections line of `hooks/task-close-check/README.md`). It reads no file. It exports `CORRECTION_WORD`, `stripLeadingBlocks(text)`, `isCorrection(text)`, `openCorrections(messages, results)` (the typed messages that are corrections and that no recorder line answers), `gapLine(correction, { tool, item })` and `GENERAL_LINE`. Test: `node --test tools/compliance/corrections.test.mjs`.

## Close steps

`close-steps.mjs` holds the rules of the steps the close hook names for a task the session closed and for a plan it recorded without an approval (see the Close steps section of `hooks/task-close-check/README.md` for what is named, when, and how to silence it). It reads no file: the hook gathers the data and prints. It exports `readsOnly(command)` and `closedByShell(commands, word)` (whether a shell command may have set the row of a task to done), `commandsOfItem(runs, item, items, names)` (the commands of `[{ command, cwd }]` that are of one item: by the item folders a command names, else by its working folder), `olderClose(ledger, id, start)`, `wroteDone({ id, word, turned, commands })` (an edit or a command set the row to done), `closedBySession({ id, word, ledger, start, turned, commands })` (the session closed the task: the rule of the close steps and of the `closer` mode of the metrics rule), `passed(records)` (the trace of a validator run), `docsDue(states, ledger, id)`, `hookLines(texts)` (its own lines inside hook texts, which are not repeated) and `closeLines({ tasks, tool, used, said })`, the lines to print. For the plan step it exports `unquotedPlans(runs)` (the plans a shell call recorded an estimate of without `--quote`), `approvedByShell(commands)`, `approvalCommand(tool, plan, wsl)` (the command that records an approval by hand, also printed by `metrics estimate` when it is refused) and `approvalLines({ plans, entries, tool, said })`.

Test: `node --test tools/compliance/compliance.test.mjs tools/compliance/readme-status.test.mjs tools/compliance/close-steps.test.mjs`.
