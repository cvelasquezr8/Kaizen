# surprise-audit: a random auditor from outside the factory

Why: rules that rely on a model remembering get skipped, and the close checks only see what each close chose to show. This tool checks afterwards, at a time and on tasks nobody chose, and it is no part of a task close: it adds no step and no time to any task.

It has two parts:
- The spot check (`sample`): a seeded sample of closed tasks, each checked against the promises of a finished task from the item's records. No model is called.
- The deeper look (`run`): a surprise auditor from another vendor (Codex) takes one process of the method and one closed task, reads the written rule, looks for the evidence where the rule says it must be, and leaves a dated pass/fail report.

```bash
node tools/surprise-audit/surprise-audit.mjs run --items-root <items-root> < /dev/null
```

Node 20+, no dependencies, Windows and macOS. Codex runs through `tools/codex-audit` (read-only sandbox, second account and fallback as that README says).

## Commands

| Command | What it does |
| --- | --- |
| `node surprise-audit.mjs pick [--seed N] [--items-root DIR] [--item DIR] [--task ID] [--json]` | Prints the pick only: seed, process, item, task. Writes nothing. |
| `node surprise-audit.mjs run [--seed N] [--items-root DIR] [--item DIR] [--task ID] [--sample P] [--date YYYY-MM-DD] [--timeout-min M]` | Picks, writes the brief, copies the evidence to a scratch folder, runs Codex in that copy, writes the report (below). |
| `node surprise-audit.mjs report --brief FILE --verdict FILE --vendor validator` | Finishes a run whose Codex call fell back: the validator agent's answer becomes the report. Refuses (exit 2, nothing changed) when that brief already has its report, or when the brief's header does not match its own file name and `audits/surprise` folder. |
| `node surprise-audit.mjs sample [--seed N] [--items-root DIR] [--item DIR] [--date YYYY-MM-DD] [--since YYYY-MM-DD|auto] [--repo DIR]... [--method-item NAME] [--no-history] [--history-file FILE] [--dry-run] [--json]` | The spot check (below): draws the sample, writes the report and the index rows, prints the ready board rows. |
| `node surprise-audit.mjs sample --item DIR --replay REPORT` | Draws again the sample of an earlier spot check from the seed and the population its index line stored; prints it and whether it is the same as that run's (exit `0` same, `1` different). Writes nothing. |
| `node surprise-audit.mjs next-time [--seed N] [--now ISO]` | Prints a random time inside the office window, Monday to Friday from 08:00 up to 17:00 local, at least one hour from now, ISO with the local offset (the seed goes to stderr). The draw covers the window seconds of the next 24 hours; when there are none (a Friday afternoon, a weekend) it covers the first later window. |
| `node surprise-audit.mjs window [--now ISO]` | Says whether now is inside the office window: exit `0` inside, `5` outside. |
| `node surprise-audit.mjs check <item>/audits/surprise` | Checks every report in the folder; prints `SURPRISE REPORTS OK <n>` or one line per problem (below). |

Exit codes: `0` PASS (or a sample miss, a skipped spot check, a spot check with every promise at 90 percent or more, or a command that succeeded), `4` FAIL report written (spot check: a promise under 90 percent), `3` Codex unavailable (fallback), `5` outside the office window (`window` only), `1` error (Codex failure, timeout, an auditor answer with no verdict or with evidence it could not open, evidence that cannot be copied; spot check: a file it needs is there and cannot be read), `2` usage (bad option, unknown task, no closed task, a rule heading not found).

## The spot check

```bash
node tools/surprise-audit/surprise-audit.mjs sample --items-root <items-root>
```

- Item: with `--items-root`, one item drawn among the `NNN - Name` folders that have at least 10 closed tasks to draw from; `--item DIR` pins it.
- Population: the `done` rows of the board that no earlier spot check had in its population, plus the tasks that come back (below). A task id written on two done rows is one task, read from its last row; the report counts the other rows. `--since <date>` keeps only the new closes whose Updated cell holds that date or a later one; `--since auto` takes the date of the item's last real run in the index. A skip never moves that start, so closes that arrive a few at a time add up until a run can sample them; before any real run the start is 14 days before the first skip line, or before today when the item has no index line yet. A task that comes back keeps its old date and is not filtered. Limit: a done row whose first cell has no task id with a digit (a name such as `WC` or `GRD-PUSH`) is given no id by the board reader, so it is never sampled; the report counts those rows. Limit: with `--since`, a new done row whose last cell holds no date (an empty cell, or text after the date cell of a row with no closing pipe) is never a new close; the report counts those rows under "What this check cannot see", and a skip line says how many, summed over every item read.
- Sample: blocks of ten in board order, three from each block (a short last block gives its rounded share), drawn by one seeded generator. `--seed`, else a random seed. The sample depends on the seed and the population alone, not on how the item was chosen. The report records the seed and the index line stores the population, so `sample --item <item> --replay <report>` gives that run's sample again after the files have moved on.
- Fewer than 10 tasks to draw from: nothing is audited, the command prints `sample skipped` and appends one `skip` line to the index, so a sampler that never runs can be told from one that had nothing to do. Limit: with `--items-root` the skip line goes only to the item with the most tasks to draw from; another item gets no line, so until its first run or skip its `--since auto` start is 14 days before the day of each run.
- Not drawn twice: a task that was in a population is never fresh again, drawn or not. A task comes back only when its last verdict on some promise was not VERIFIED and the evidence for that promise has changed since (its fingerprint differs), which is what a fix does. A fingerprint holds only what the verdict rests on (the note of a lesson, the tiers and what is lacking, the value or the reason of a measure), never a line number or a file list: a new file named after the task, or a ledger line that moved, is no change.

Promises (the `PROMISES` table in `sample.mjs`; the ledger row kinds are named once in `KINDS`):

| Promise | VERIFIED when |
| --- | --- |
| `commit` | a hash in the board row is a commit of a repository read (`--repo`, default the Kaizen clone); a hash that is no commit there is UNKNOWN. A word of 7 to 40 hex characters made only of digits or only of letters is tried too and counts only when git knows it, so a date stays MISSING |
| `estimate` | a `task` ledger row, not backfilled, with an estimate (0 minutes counts) |
| `real-time` | the latest `measure` row has `wallMs`, else the item's `METRICS-REPORT.md` or `metrics history` gives a wall time |
| `tokens` | the latest `measure` row has `tokens` above 0, else the metrics report or `metrics history` gives tokens |
| `validator-cost` | the latest `measure` row has `validatorTokens` or `validatorCostUsd`, else a `launch` row with the validator role |
| `findings` | an `audit` or `finding` row, a `measure` row with `reported`, or a Log line that names the task and says `N reported` |
| `lesson` | the latest `lesson` row; `none` is refused when the task has a signal (a confirmed finding, a `correction` row or an `owner-correction` row); a row with an empty note is no lesson; without the row, a Log line that names the task and holds `Lesson:` itself, where `Lesson: none` follows the same signal rule: a value that opens with the word `none` is a none, a line with no word after `Lesson:` is no lesson, and a refused none is lifted only by a line with another value (`Lesson for <another task>:` and a quoted `lessons:` subject do not count; limit: a `Lesson:` line that names several tasks counts for each of them) |
| `validator-output` | a validator report file `audits/<task>-...validator...` (a file of a longer task id of the same board, such as `R26b-2-validator.md` for `R26b`, belongs to that id only: a parent row inherits nothing from the rows under it; the same holds for the next two promises), else a Validator cell on the board that shows a result: `pass`, `PASS` or `OK` as a whole word, `exit 0`, or an arrow `->`, case-sensitive (a lowercase `ok`, `bypass`, `TOKEN` or `passing` is not a result) |
| `tier-audits` | tier from `audits/<task>-tier.txt` or `<task>-tier-r<n>.txt`, the highest round that holds a `TIER` line, else the close row, else medium; low needs the validator, medium adds a second auditor, high adds the panel, each read from `audits/` file names or `audit` rows; a tier file and a close row that disagree are UNKNOWN |
| `auditors` | an `audit` row or an auditor report file names who audited |

- Verdicts: VERIFIED with where the record is; MISSING when there is no record; UNKNOWN when a record exists but its value cannot be derived (a null `measure` field with its reason, an `n/a` in the report, tokens that `metrics history` cannot find). UNKNOWN is never shown as zero and counts against the promise like MISSING.
- Tokens and time: a value in `METRICS-REPORT.md` is used whatever the age of the report; a task it gives no value for is read from `node tools/metrics/metrics.mjs history --json`, which the command runs on the items root on every run, once and before the draw (about half a minute; `--history-file FILE` reads a saved output instead, `--no-history` skips it). Both sources are read whether the report is fresh or stale, and a value that is still missing has the same fingerprint whichever source said so, so a report that ages brings no task back. With `--no-history` and a report older than the last `close` row, a task no source names is UNKNOWN instead of MISSING.
- The `lesson`, `measure` and `owner-correction` row kinds are newer than most closed tasks: a task without them is judged on the older records.
- Report: `<item>/audits/surprise/SPOT-<date>.md` (a second one that day gets `-2`; none is replaced): seed, the table of one row per task and one column per promise, the percent per promise (rounded down, so 26 of 29 is 89), one question per promise under 90 percent with its tasks, the repeated work, the board rows, and what the check cannot see.
- Repeated work: the phrases of `REPEAT_PHRASES` found on three or more Log lines (`TODO.md` lines that start with `- <date>`) dated since the previous spot check (the last 14 days on the first run), with their line numbers. They are leads, not conclusions: the reader decides whether a skill, script or hook is missing. Where one is, the report and the row say where it goes: for a project item, a project hook, script or skill, local to this installation of Kaizen and never published; for the method's own item (a folder name that holds `Kaizen`, or the one named with `--method-item`), in Kaizen. The tool names the destination and builds nothing.
- Board rows: for each promise under 90 percent in the run the command prints one ready row, `| 🆕 SPOT-<date>-<n> Spot check: <promise> at <p>% (<k> of <n> sampled tasks) | pending | | new; audits/surprise/<report>; <question> | <date> |`, and exits `4`. When the run has at least one repeated-work lead it also prints one row for them all, `| 🆕 SPOT-<date>-R Spot check: <k> repeated-work leads in the Log (<top three phrases>) | pending | | new; audits/surprise/<report>; <where the answer goes> | <date> |`; that row alone does not change the exit code. The tool never edits `STATUS.md`: the hub adds the rows it accepts.
- Log line: after a report is written the command prints one ready line for the item's `TODO.md` Log, `- <date> Spot check (surprise-audit sample): seed <n>, item <item>, sample <k> of <population>, under 90%: <promise p%, ...|none>; report audits/surprise/<report>; exit <code>.` The tool writes no Log: the session that ran it appends the line unchanged.
- Index: `<item>/audits/surprise/sample-index.jsonl`, append only, one JSON object per line: `{kind: "run", date, seed, report, population, sample}`, `{kind: "verdict", date, report, task, promise, verdict, where, fingerprint}` and `{kind: "skip", date, seed, drawable}`.
- What it cannot read is an error, never an empty answer. A skip (exit `0`, one index line) is only a readable board with fewer than 10 tasks to draw from. The run stops with exit `1`, one stderr line that names the file, and nothing written into the item (no report, no index line) when: `STATUS.md` cannot be read, has no table whose header starts with `Task | State`, or has a table row outside any table (a blank line in the middle of the board cuts the rows under it off; the line number is given; a later table of its own is read past: it needs a header and a delimiter row with the same number of cells and its outer pipes on every row, and a header whose second cell is a board state is taken as a cut board row); the Log `TODO.md`, the ledger or `METRICS-REPORT.md` is there and cannot be read (a file that does not exist reads as absent); the index cannot be read or holds a line that is not JSON (file and line number; remove the torn line by hand). With `--items-root`, a folder with no `STATUS.md` is not an item and is passed over, and one item with a broken board stops the whole run, named.
- `--dry-run` prints the sample, the percents and the rows and writes nothing; `--json` prints one JSON object with the verdicts.
- Cost: no model call. Local file reads, one `git cat-file` per hash named in a sampled row, and the history command when the report is stale.

## The pick

- Seed: `--seed`, else a random one. One seeded generator draws, in order: the sample (only with `--sample`), the process, the item, the task. The same seed on the same boards gives the same audit, so any run can be replayed.
- Process: one of ten entries in `CATALOG` (in the script), each naming the method file and heading that hold its rule: plan gate, task close (Done means), audits and finding verifier, ledger rows, memory save, hooks firing, tool liveness, lesson routing, board verbatim rules, time estimate. The rule text is read from that heading at run time; a renamed heading stops the run (exit 2) and fails the test that resolves every heading.
- Item: a `NNN - Name` folder under `--items-root` (else `KAIZEN_ITEMS_ROOT`), never `items-resolved`, with at least one `done` row in the first table of its `STATUS.md` whose columns start with Task and State.
- Task: one of the 10 newest `done` rows by the Updated column (later rows win ties). `--item DIR` pins the item; `--task ID` (with `--item`) pins a done row.

## The run

1. Writes `<item>/audits/surprise/<date>-<process>.brief.md`: the quoted rule, the board row, where the evidence should be (board and its history, item log, task folder, plan and report files, audit reports, metrics ledger, `engram search`, hook logs, archived sessions), what was left out of the copy, the checks, and the answer format: one `CHECK n: PASS|FAIL - <evidence>` line per check and a last `VERDICT: PASS|FAIL`. Missing evidence is FAIL. A check whose evidence could not be opened is `CHECK n: UNREADABLE - <what and why>`. The item's evidence is named by the paths of the copy (below).
2. Copies the evidence, then runs `node tools/codex-audit/codex-audit.mjs -s read-only -C <copy> --skip-git-repo-check -o <tmp> -` with the brief on stdin, and kills the whole process tree after `--timeout-min` (default 30).
3. Writes `<item>/audits/surprise/<date>-<process>.md` (a second report of the same process that day gets `-2`, `-3`): Date, Seed, Process, Rule, Item, Folder (the real item folder), Task, Vendor, Invocation, Brief, Duration, Verdict, the parsed checks and the full auditor output. Appends a row to `audits/surprise/INDEX.md`.
4. Verdict: the answer must hold `CHECK 1` to `CHECK n` (n = the brief's checks), each once and each with evidence, and a `VERDICT` line; otherwise the verdict is ERROR (exit 1, no ledger row). One UNREADABLE check makes it ERROR too, whatever the other checks say: the reason is printed, and no `escaped` row and no board row follow. Otherwise FAIL when any check fails, whatever the last line says. The report's CHECK lines are written in one normal form (`CHECK n: PASS - <evidence>`).
5. FAIL: appends an `escaped` row to `<item>/metrics/ledger.jsonl` (`method/execution.md`, Metrics rows: a defect found after its task was closed), and prints one ready board row, `| 🆕 SA-<report name> Surprise audit failed: <process> on <task> | pending | | new; <report>; check n failed | <date> |` (the report name, like `2026-01-02-ledger-2`, keeps two failures of one day apart). The tool never edits `STATUS.md`: the session that ran it adds the row.

The brief is created with an exclusive flag, so two runs on one day never share a name, and a report is never overwritten. The scratch folder, with the copy and the raw answer, is removed when the run ends, also after a failure or a time-out.

### The copy of the evidence

The auditor's read-only sandbox may not be able to open the item (a WSL share is one case), and evidence it cannot open would read as missing. So `run` gives it a copy in its scratch folder and starts it there, taken when the run starts.

- Held, at the item's own relative paths, when present: `STATUS.md`, `TODO.md`, `AUDIT.md`, `LESSONS.md`, `FOLLOWUPS.md`, `METRICS-REPORT.md`, `metrics/ledger.jsonl`, `archived-sessions/INDEX.md`, `handoffs/*.md`, the text files `audits/<task>-*`, the task folder (the task id in lower case), every text file outside `audits/` whose name holds `PLAN` or `REPORT` (any case) and whose text holds the task id as a whole word, and every item-relative path the board row writes.
- Never held: `node_modules`, a `.git` folder, and `archived-sessions/` but for its index.
- Left out and listed in the brief: a path `hooks/lib/path-policy.mjs` calls sensitive (by its own name or by the one a link leads to), a link that leaves the item, a file over 5 MB, and an audit file that is no text. A check that needs one of them is answered UNREADABLE.
- `STATUS-history.txt`: the commits that changed `STATUS.md` in lines naming the task (hash, date, subject and those added and removed lines), from `git log -p -U0` on that one file, within 60 seconds. For a `\\wsl.localhost\<distro>\...` or `\\wsl$\<distro>\...` item it is the git of the distro (`wsl -d <distro> --exec git`), else the local git. With no git, no repository, a failure, a time-out or no such commit there is no file, and the brief says that a check that needs the history is answered UNREADABLE. No other history of the repository is in the copy.
- Evidence that is in the item and cannot be copied stops the run before the auditor starts: exit `1`, the file named, nothing written into the item but the brief.
- Listing the evidence of an item with thousands of files on a WSL share takes about 40 seconds, before the auditor starts.

`check` fails a report when: Seed, Process, Rule, Task or the Brief file is missing; the brief's header disagrees with Seed, Process or Task; a codex report has no Duration in seconds or its Invocation is not the codex-audit command on that brief; a validator report has no answer path; the Verdict or the CHECK lines differ from what the saved auditor output gives; the verdict is ERROR; there is not exactly one INDEX row with the same date, seed, process, task, vendor and verdict; a FAIL has no `escaped` ledger row naming the report. An empty folder also fails, so a dormant auditor shows.

Codex fallback (wrapper exit 3): the tool rewrites the brief of that run with the paths of the item itself (the stand-in auditor runs in the session, which can open it, and the copy is removed), prints `surprise-audit: FALLBACK validator <brief>` and the `report` command to run, exits 3, and writes no report. The session gives the brief to the `validator` agent, saves its answer to a file, and runs `node surprise-audit.mjs report --brief <brief> --verdict <answer> --vendor validator`. The fallback stays the `validator` agent, not the `critic` agent: the surprise brief is a checklist of close artifacts, not a diff packet, so the blind `critic` (briefed with a packet path, repo, baseline and candidate) does not fit it. With `KAIZEN_SECOND_AUDITOR=critic` the wrapper exits 3 with `owner-choice`, so the surprise audit falls back to the validator too.

## When it runs

Random in time, inside office hours: a one-time desktop scheduled task that re-arms itself at a random time of the office window (Monday to Friday, 08:00 to 17:00 local; `next-time`). Never a cloud routine (it cannot read the local items) and never an in-conversation timer (it dies with the session). The task runs while the desktop app is open; a run missed while the machine or the app was off fires at the next start: inside the window it runs, outside it only re-arms (`window`).

Create it once with `create_scheduled_task` (`taskId` `kaizen-surprise-audit`, `fireAt` from `next-time`) and this prompt, with `<kaizen>` and `<items-root>` replaced by real paths:

```text
Kaizen surprise audit. Self-contained: do every step, ask nothing. Never edit a STATUS.md, never commit, never push.
1. Re-arm first: run `node <kaizen>/tools/surprise-audit/surprise-audit.mjs next-time` and call update_scheduled_task with taskId "kaizen-surprise-audit" and fireAt set to the printed time.
2. Run `node <kaizen>/tools/surprise-audit/surprise-audit.mjs window`. Exit 5 (outside Monday to Friday 08:00 to 17:00): stop here and reply "surprise audit: outside the office window, re-armed".
3. Run `node <kaizen>/tools/memcheck/memcheck.mjs --need 2`. Exit 2 (LOW): stop here and reply "surprise audit skipped: low memory".
4. Spot check: run `node <kaizen>/tools/surprise-audit/surprise-audit.mjs sample --items-root "<items-root>" --since auto` and keep its output. It calls no model. A `sample skipped` line: reply with that line and stop. Exit 1 or 2: reply with the error lines and stop.
5. Exit 0 or 4: the output ends with `Log line for <path of TODO.md>:` and one line that starts with `- `. Append that line, unchanged, as the last line of that TODO.md. Write nothing else in the item. Exit 0: reply in one line: the item, the report path, "every promise at 90 percent or more", and after it every board row the command printed, unchanged (a repeated-work row can be printed with exit 0). Stop.
6. Exit 4 (a promise under 90 percent), deeper look on one task: open the report named on the `report` line, take the first task named in question 1 of its `Questions for the hub`, and run `node <kaizen>/tools/surprise-audit/surprise-audit.mjs run --item "<the item folder of the report>" --task <that task> < /dev/null`. Exit 3: read the brief file named on the FALLBACK line, start the validator agent with that brief as its whole prompt (read-only), save its answer to a file in your scratch folder, then run the `report` command the output printed, with --verdict set to that file, once; never run report again for the same brief.
7. Reply: the item, the spot report path, each `promise` line under 90 percent, every board row the two commands printed (unchanged, for the hub to add), and the verdict and report path of the deeper look. Exit 1 there: add its error lines.
```

The session that runs it writes one thing: the printed Log line, appended to the item's `TODO.md`. Everything else comes from the tool: the reports, the index and, on a FAIL of the deeper look, the `escaped` ledger row. No board is edited by the tool or by the session: the board rows of the spot check and the row of a failed `run` are only printed, and the hub of the item adds the ones it accepts. No message is sent to another session; the Log line is how the next hub learns of the run.

Close-time sample of the deeper look (optional, for a close step; unrelated to the `sample` command): `node surprise-audit.mjs run --item <item> --task <closed id> --sample 0.2` audits the task just closed about one time in five; a miss prints `surprise-audit: skipped (sample 0.2, draw <x>)`, writes nothing and exits 0.

## Test

`node --test tools/surprise-audit/surprise-audit.test.mjs` (a fake Codex behind the real `codex-audit` wrapper; item boards and git repositories in the temp folder, a fake runner for the WSL call; the catalog test reads the live method headings).
