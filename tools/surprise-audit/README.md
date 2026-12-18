# surprise-audit: a random auditor from outside the factory

Why: rules that rely on a model remembering get skipped, and the close checks only see what each close chose to show. A surprise auditor from another vendor (Codex) picks, at random, one process of the method and one recently closed task, reads the written rule, looks for the evidence where the rule says it must be, and leaves a dated pass/fail report. Nobody chooses what gets audited or when.

```bash
node tools/surprise-audit/surprise-audit.mjs run --items-root <items-root> < /dev/null
```

Node 20+, no dependencies, Windows and macOS. Codex runs through `tools/codex-audit` (read-only sandbox, second account and fallback as that README says).

## Commands

| Command | What it does |
| --- | --- |
| `node surprise-audit.mjs pick [--seed N] [--items-root DIR] [--item DIR] [--task ID] [--json]` | Prints the pick only: seed, process, item, task. Writes nothing. |
| `node surprise-audit.mjs run [--seed N] [--items-root DIR] [--item DIR] [--task ID] [--sample P] [--date YYYY-MM-DD] [--timeout-min M]` | Picks, writes the brief, runs Codex, writes the report (below). |
| `node surprise-audit.mjs report --brief FILE --verdict FILE --vendor validator` | Finishes a run whose Codex call fell back: the validator agent's answer becomes the report. Refuses (exit 2, nothing changed) when that brief already has its report, or when the brief's header does not match its own file name and `audits/surprise` folder. |
| `node surprise-audit.mjs next-time [--seed N] [--now ISO]` | Prints a random time between 1 and 24 hours from now, ISO with the local offset (the seed goes to stderr). |
| `node surprise-audit.mjs check <item>/audits/surprise` | Checks every report in the folder; prints `SURPRISE REPORTS OK <n>` or one line per problem (below). |

Exit codes: `0` PASS (or a sample miss, or a command that succeeded), `4` FAIL report written, `3` Codex unavailable (fallback), `1` error (Codex failure, timeout, an auditor answer with no verdict), `2` usage (bad option, unknown task, no closed task, a rule heading not found).

## The pick

- Seed: `--seed`, else a random one. One seeded generator draws, in order: the sample (only with `--sample`), the process, the item, the task. The same seed on the same boards gives the same audit, so any run can be replayed.
- Process: one of ten entries in `CATALOG` (in the script), each naming the method file and heading that hold its rule: plan gate, task close (Done means), audits and finding verifier, ledger rows, memory save, hooks firing, tool liveness, lesson routing, board verbatim rules, time estimate. The rule text is read from that heading at run time; a renamed heading stops the run (exit 2) and fails the test that resolves every heading.
- Item: a `NNN - Name` folder under `--items-root` (else `KAIZEN_ITEMS_ROOT`), never `items-resolved`, with at least one `done` row in the first table of its `STATUS.md` whose columns start with Task and State.
- Task: one of the 10 newest `done` rows by the Updated column (later rows win ties). `--item DIR` pins the item; `--task ID` (with `--item`) pins a done row.

## The run

1. Writes `<item>/audits/surprise/<date>-<process>.brief.md`: the quoted rule, the board row, where the evidence should be (board and its history, item log, task folder, audit reports, metrics ledger, `engram search`, hook logs, archived sessions), the checks, and the answer format: one `CHECK n: PASS|FAIL - <evidence>` line per check and a last `VERDICT: PASS|FAIL`. Missing evidence is FAIL.
2. Runs `node tools/codex-audit/codex-audit.mjs -s read-only -C <item> --skip-git-repo-check -o <tmp> -` with the brief on stdin, and kills the whole process tree after `--timeout-min` (default 30).
3. Writes `<item>/audits/surprise/<date>-<process>.md` (a second report of the same process that day gets `-2`, `-3`): Date, Seed, Process, Rule, Item, Task, Vendor, Invocation, Brief, Duration, Verdict, the parsed checks and the full auditor output. Appends a row to `audits/surprise/INDEX.md`.
4. Verdict: the answer must hold `CHECK 1` to `CHECK n` (n = the brief's checks), each once and each with evidence, and a `VERDICT` line; otherwise the verdict is ERROR (exit 1, no ledger row). FAIL when any check fails, whatever the last line says. The report's CHECK lines are written in one normal form (`CHECK n: PASS - <evidence>`).
5. FAIL: appends an `escaped` row to `<item>/metrics/ledger.jsonl` (`method/execution.md`, Metrics rows: a defect found after its task was closed), and prints one ready board row, `| 🆕 SA-<report name> Surprise audit failed: <process> on <task> | pending | | new; <report>; check n failed | <date> |` (the report name, like `2026-01-02-ledger-2`, keeps two failures of one day apart). The tool never edits `STATUS.md`: the session that ran it adds the row.

The brief is created with an exclusive flag, so two runs on one day never share a name, and a report is never overwritten. The raw answer's temp folder is removed after the run.

`check` fails a report when: Seed, Process, Rule, Task or the Brief file is missing; the brief's header disagrees with Seed, Process or Task; a codex report has no Duration in seconds or its Invocation is not the codex-audit command on that brief; a validator report has no answer path; the Verdict or the CHECK lines differ from what the saved auditor output gives; the verdict is ERROR; there is not exactly one INDEX row with the same date, seed, process, task, vendor and verdict; a FAIL has no `escaped` ledger row naming the report. An empty folder also fails, so a dormant auditor shows.

Codex fallback (wrapper exit 3): the tool prints `surprise-audit: FALLBACK validator <brief>` and the `report` command to run, exits 3, and writes no report. The session gives the brief to the `validator` agent, saves its answer to a file, and runs `node surprise-audit.mjs report --brief <brief> --verdict <answer> --vendor validator`. The fallback stays the `validator` agent, not the `critic` agent: the surprise brief is a checklist of close artifacts, not a diff packet, so the blind `critic` (briefed with a packet path, repo, baseline and candidate) does not fit it. With `KAIZEN_SECOND_AUDITOR=critic` the wrapper exits 3 with `owner-choice`, so the surprise audit falls back to the validator too.

## When it runs

Random in time: a one-time desktop scheduled task that re-arms itself at a random time within the next 24 hours. Never a cloud routine (it cannot read the local items) and never an in-conversation timer (it dies with the session). The task runs while the desktop app is open; a run missed while the app was closed fires at the next launch.

Create it once with `create_scheduled_task` (`taskId` `kaizen-surprise-audit`, `fireAt` from `next-time`) and this prompt, with `<kaizen>` and `<items-root>` replaced by real paths:

```text
Kaizen surprise audit. Self-contained: do every step, ask nothing.
1. Re-arm first: run `node <kaizen>/tools/surprise-audit/surprise-audit.mjs next-time` and call update_scheduled_task with taskId "kaizen-surprise-audit" and fireAt set to the printed time.
2. Run `node <kaizen>/tools/memcheck/memcheck.mjs --need 2`. Exit 2 (LOW): stop here and reply "surprise audit skipped: low memory".
3. Run `node <kaizen>/tools/surprise-audit/surprise-audit.mjs run --items-root "<items-root>" < /dev/null` and keep its output.
4. Exit 3: read the brief file named on the FALLBACK line, start the validator agent with that brief as its whole prompt (read-only), save its answer to a file in your scratch folder, then run the `report` command the output printed, with --verdict set to that file, once. Its exit 0, 4 and 1 mean the same as for run (exit 4: go to step 5); never run report again for the same brief.
5. Exit 4 (FAIL): append the printed board row, unchanged, as the last row of the board table in the audited item's STATUS.md.
6. If the item folder is in a git repo, commit locally only the new files under audits/surprise, metrics/ledger.jsonl and STATUS.md of that item, message "docs(audit): surprise audit <process> <verdict>". Never push.
7. Reply in one line: verdict, process, item, task, report path. Exit 1: reply with the error lines.
```

Close-time sample (optional, for the close step): `node surprise-audit.mjs run --item <item> --task <closed id> --sample 0.2` audits the task just closed about one time in five; a miss prints `surprise-audit: skipped (sample 0.2, draw <x>)`, writes nothing and exits 0.

## Test

`node --test tools/surprise-audit/surprise-audit.test.mjs` (a fake Codex behind the real `codex-audit` wrapper; item boards in the temp folder; the catalog test reads the live method headings).
