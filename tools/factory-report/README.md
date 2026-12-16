# factory-report: where the factory stands, with numbers only from data

Why: the owner asked for one view per item and for the whole factory: where we are, what was learned, what improved (before and after, in percent), what it cost and saved, what was built and used, deficiencies, errors and how they were fixed. Every number in the report is computed by this script. A person (or a model) may add words in a `## Reading` section, but no number of its own: `--verify` rejects it.

```bash
node tools/factory-report/factory-report.mjs --root <items-dir> --item <dir> [--item <dir> ...] [--as-of <iso>] [--split <iso>] [--out <file>] [--config <file>]
node tools/factory-report/factory-report.mjs --verify <file> --root <items-dir> [--config <file>]
```

Node 20+, no dependencies, Windows and macOS. Read-only, except `--out`.

## Options

| Option | Meaning |
| --- | --- |
| `--root <dir>` | Items root. Default: `KAIZEN_ITEMS_ROOT`. Item folders are resolved against it, and the session history of every item under it is read from here. |
| `--item <dir>` | An item folder, relative to the root (for example `items-resolved/100 - Alpha`) or absolute. Repeat it. The report lists items in this order. Two folders with the same name (for example one under the root and one under `items-resolved`) are refused: the folder name is the item identity. |
| `--as-of <iso>` | The moment the report describes. A date (`2026-12-16`, UTC midnight) or a date-time with `Z` or an offset. Default: now, and it is recorded in the report. A moment in the future is refused, because rows written later would change a rerun. |
| `--split <iso>` | Where `before` ends and `after` starts. Default: the as-of minus 7 days. Must be before the as-of. |
| `--out <file>` | Write the report to the file instead of printing it, and the inputs it was rendered from to `<file>.snapshot.json` (see Writing). |
| `--verify <file>` | Check a written report (see Verify). Takes only `--root` and `--config`. |
| `--config <file>` | The metrics config (score weights, auditor roles). Default: the one of `tools/metrics`. |

## The report

The generated part sits between `<!-- factory-report:generated:start -->` and `<!-- factory-report:generated:end -->`. Its first line records the `as-of`, the `split` and the items. Then one `## Factory` section (all items pooled) and one section per item, in `--item` order. Each has the same eight sub-headings:

| Sub-heading | What it shows |
| --- | --- |
| Where we are | Board states, done share, done rows with no validator command, closed tasks in the ledger. |
| Learned | `Lesson:` and `Lesson for <name>:` lines of TODO.md (the rule of the lessons check of the Kaizen repo; with no TODO.md the lessons and unrouted values are `unknown`; routed rows beyond the lessons print `unrouted 0 (routed rows exceed lessons by n)`), routes of LESSONS.md (kaizen, project, dropped, unrouted) and, per kaizen route, the `Probe result` and `Decision` lines of the lesson file. |
| Improved | Closed tasks and audited tasks (both counts; delta and % are `unknown` because the two windows differ in length), then confirmed findings per task, corrections per task and first-pass yield: before, after, delta and %. Confirmed and corrections are averaged over audited tasks only (closed tasks with at least one audit row); a side with none prints `unknown`. |
| Cost and savings | Cost, tokens and active time per task before and after, the saving, the unmeasured count; in the Factory section also one comparison row per item. |
| Built and used | Closed tasks per type, the tools and hooks built (with the commit hash found in the board row; each ends with `used: unknown (no usage record)`, because a board title proves nothing), ledger rows used and, in one aggregate line, the tools those rows prove were used. |
| Deficiencies and patterns | Compliance gaps grouped by check (a check with gaps on 2 or more tasks is `recurring`), escaped rows, malformed ledger lines. Memory is not checked. |
| Errors and fixes | EXCEPTIONS.md rows, confirmed and corrections totals and, per task with findings, how it was fixed: recheck row, board state, audit report files and their `CONFIRMED`, `RESOLVED` and `Fix:` lines (at most 5, text unchanged, lines with `UNRESOLVED` or `NOT CONFIRMED` skipped). A task's audit files are named `<task>-<kind>[-<n>].md` with kind codex, validator, recheck, findings, decision, packet or verifier; `P1-T7-validator.md` is never a file of `P1`. |
| Estimate vs actual | One row per closed task: estimate, actual, error %, confirmed, rounds, tokens, cost. The Factory section pools estimate and actual instead. |

## The as-of rule

Ledger counts use only rows whose time is up to the as-of, so a rerun with an older as-of gives the older numbers. A task counts as closed at the time of its first `close` row; before = closed before the split, after = closed from the split to the as-of. Backfilled closes are left out.

Tokens, cost and active time come from the session transcripts as they are now (the history reader has no time filter), and the board, compliance, EXCEPTIONS.md, the lessons and the audit files are read as they are now. None of them has a time, so they cannot be filtered by the as-of. The report says `read at run time` where that applies, and `--out` saves them (see Snapshot) so a later change in them does not break `--verify`.

## The unknown rule

A value the data cannot give prints `unknown`, never 0, NaN, Infinity or an empty cell. Examples: a side with no tasks; a zero before value (the % is unknown); an item with no ledger, no STATUS.md or no lessons files; a cost the price table cannot give.

A history row with 0 tokens is unmeasured (no agent was tagged to the task), so its tokens, cost and active time are unknown and it is left out of every average and saving. The cost section prints `unmeasured N of M closed tasks`. The saving is (before per task - after per task) x after tasks, for cost and for active time, and it is printed negative when the after side is worse.

The Factory section pools sums and counts of all items; it never averages the averages of items.

## Writing

`--out <file>` writes the report through a temp file and a rename, after copying an existing file to `<file>.prev`. A new report has no `.prev`. Everything after the end marker (a note, the `## Reading` section) is kept byte for byte, and so is any text before the start marker. A file with no end marker keeps only its `## Reading` section. If the backup, the temp write or the rename fails, the run exits 1 with `factory-report: write failed: <message>` and the existing report is left as it was.

Undo a rewrite: copy `<file>.prev` over `<file>`, and copy `<file>.snapshot.json.prev` over `<file>.snapshot.json` (when there is no `<file>.snapshot.json.prev`, delete `<file>.snapshot.json`). Undo a first creation: delete `<file>` and `<file>.snapshot.json`.

## Snapshot

`--out <file>` also writes `<file>.snapshot.json`: every input the generated block was rendered from. Per item: the ledger rows up to the as-of, the malformed line count, whether a ledger exists, the closed tasks with their history row, the board, the lessons, the exceptions, the compliance result (or its error) and, per task with findings, the audit file names and fix lines. Also the score config, the auditor roles, the as-of, the split and the items. The tool adds no folder path of its own: the item arguments are stored as given, and text copied from item files (for example a compliance error) is stored as is.

The block is always rendered from this saved copy (collect, JSON round trip, render), so the snapshot reproduces the block exactly. An existing snapshot is copied to `<file>.snapshot.json.prev`; when the old report has no snapshot, a stale `<file>.snapshot.json.prev` is removed. Both files are written through temp files; the snapshot is renamed first, then the report. If a write or a rename fails the run exits 1 with `factory-report: write failed: <message>`; when the report rename fails after the snapshot rename, the old snapshot is put back (or the new one removed on a first creation).

Regenerate a report: rerun the same `--out` command with the as-of, split and items recorded in the first line of its generated block.

## Verify

`--verify <file>` reads the as-of, split and items from the first line of the generated block, renders the block again and compares. When `<file>.snapshot.json` exists it renders from the snapshot; when it does not, it rebuilds from live data with the same as-of, split and items (a later change in the board, history and the other run-time inputs then makes it fail):

- the snapshot is not valid JSON, not readable or not a snapshot: `VERIFY FAIL bad snapshot: <message>`;
- the as-of, split or items of the snapshot differ from the first line of the block: `VERIFY FAIL snapshot does not match the report`;
- the generated block differs: `VERIFY FAIL generated block differs`;
- a number after the end marker (regex `\d+(?:[.,]\d+)*%?`) that is not exactly one of the numbers of the generated block (the as-of line left out; `202` is not found inside `2026`): `VERIFY FAIL number not from script: <number>`;
- otherwise `VERIFY OK <file> (snapshot)` or, with no snapshot file, `VERIFY OK <file> (live)`. A file with no Reading section verifies OK.

Verify proves a file, not that a reader opens the newest one: check the as-of in the header.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Report printed or written, or `VERIFY OK`. |
| `1` | `VERIFY FAIL`, a failed write, or an unexpected error. |
| `2` | Usage error: unknown option, missing `--root` or `--item`, bad ISO date, an as-of in the future, split not before the as-of, two items with the same folder name, an item folder that does not exist (the message only). The usage goes to stderr for every other case. |

## Tests

`node --test tools/factory-report/factory-report.test.mjs`. Fixtures live in scratch folders; history and compliance are injected, so no transcript is read and no process is spawned.
