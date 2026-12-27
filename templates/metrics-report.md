# Metrics report: <item folder name>
Read when: Closing an item, reading the numbers to decide what to keep or drop
Written by `node tools/metrics/metrics.mjs report <item-dir> --close` to `<item-dir>/METRICS-REPORT.md`; never typed by hand. After the title: generated time, prices source and date from `tools/metrics/config.json`, sessions count.

## Totals
Responses and the five token fields (input, output, cache read, cache write 5m, cache write 1h), then one line: `Total cost: $X.XX (Claude Code reported $Y.YY, unattributed $Z.ZZ)`, optionally followed by ` after its last snapshot: $A.AA` and ` no cost-state: <n> session(s), $C.CC`. When a model has no price, a line `Unpriced models (cost n/a): <models>` follows.

## Per session
Tokens, cost and the cost Claude Code reported, one row per session listed in the ledger.

## Per role
Agents, tokens, cost and share of total cost per agent role.

## Per task and round
Same columns per task and review round. Tasks come from the `[<task>/r<n>]` tag in the agent description or from a ledger `tag` row; the rest is `untagged`. When subagent runs are untagged, the section ends with `<N> subagent runs untagged:` and one `- <description>` line per run. The last column, `Setting`, lists the distinct `<family>/<effort>` the `worker` agents of that task and round ran with, sorted and comma-joined (`sonnet/low`; `sonnet/-` when the transcript records no effort; `-` without worker agents).

With `--plan <plan.md>` a `Worker setting` section follows, also printed by the command: one line per problem of a live row of the plan's `## Tasks` table, `inline` rows with no setting left out (`setting undeclared <task>: no worker setting` or `unreadable worker setting`, `setting unobserved <task>: no worker agent`, `setting mismatch <task> r<round>: declared <list>, observed <setting>`), then `setting OK <n> tasks` or `setting FAIL <m> problems`. When ledger sessions were not found, `setting not seen: <n> sessions of the ledger were not found` comes before that last line and changes neither it nor the exit code; so does `setting not known: <n> agents have no role, tag or model`.

## Estimate vs actual
One row per task row in the ledger: type, estimated active time, actual active time (whole minutes) and error % = (actual - estimate) / estimate. `no estimate` when the task row has none; `n/a` for an estimate of 0 or an actual that is not known. Three more columns, `Estimate wall`, `Actual wall` and `Wall error`, read the ledger only: actual wall = close time minus the task's earliest other non-backfilled ledger row (`n/a` for a backfilled close or no such row). Then per type the median absolute error over tasks whose task and close rows are not backfilled (`No calibration data.` when there are none). `No task rows.` when the ledger has no task row.

## Codex
Tokens, model and account per task and round from the ledger. Cost is `n/a` (OpenAI account).

## Quality per task
Confirmed findings, rounds, escaped defects, the 0-100 score, RED, GREEN, tests added and the hidden judge result (`hidden until close` unless generated with `--close`).

## First-pass yield
Tasks with 0 confirmed findings in round 1 / tasks audited in round 1.

## Metrics coverage
`Lesson coverage of signals: <n>/<m> (<p>%), dropped <d> (<q>%)`, or `n/a` when no task had a signal (a confirmed finding, a correction or an owner correction): `<m>` tasks had one, `<n>` of them have a `kaizen` or `project` lesson and `<d>` a `dropped` one (`<p>` and `<q>` are their shares of `<m>`). Then `First-pass yield: <p>%`, `Tasks measured: <n>` and one line per measured field with nulls: `<field>: <n> null (<reason> x<k>, ...)`. The latest lesson and measure row of a task counts.

## Where tokens went
Top 5 roles and top 5 tasks by cost share.

## Which steps paid off
Per auditor: audit rows, confirmed findings found, Claude cost of its agents, cost per confirmed finding. Then per review round: agents, cost, confirmed.

## Score formula
The weights read from `config.json`.

## Missing sessions
Only when a ledger session cannot be found.

## Ledger problems
Only when a ledger line is bad: its line number and the reason.
