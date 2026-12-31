# Planning
Read when: Writing a task table, validators, receiving owner evidence, closing an item, notes-repo hygiene
Core rule: CORE.md, Planning gate and Done means. Plan only after `method/discovery.md` exits (not yet practiced). Templates: `templates/tasks.md`, `templates/audit.md`. Skill: `writing-plans`.

## Feature document
One file per Item, in the item folder the project chooses. It holds task ids: never commit it to the company repo. Mirror it in memory under `odd/<feature>/tasks`, refreshed at every task transition and session close. (not yet practiced)
Source of truth: its `## Tasks` and `## Final review` tables. STATUS.md and AUDIT.md (skills `table-tasks`, `table-audit`) are their views. Update the document first.
Everything about the item (changes, decisions, plans, tasks, tests, third-party requests and replies, support scripts) goes in the item folder and memory; nothing stays only in chat. At every task close update the task row, the Log and the resume note, commit the item folder locally when versioned, save memory.
The notes repo holding the item folders keeps only item information: never dependency folders, clones or worktrees of project repos.
Evidence: every document, capture, email or file the owner gives goes to the item's evidence folder and into an evidence table (file, what it is, date, task) the same turn. Files already in the item keep their path.
Order, stable parts first:
1. Header, 3 lines plus `Estimate:` (from `metrics estimate --header`): goal; base branch of each repo (and item README); delivery strategy and test runner. Delivery default: one squash commit per repo on a separate delivery branch plus a history bundle of the work commits; chained PRs only when the owner picks them.
2. `## Specs`: S1..Sn. Quote the owner's strings, errors, commands and examples verbatim in the owner's language; never summarize, add nothing unasked. With a story, the header has `Story: story.md`, the spec quotes the ticket and the owner's answers, and each criterion stands under it with the id it has in the story, `- AC1 [ticket] <text>. Confirmed: <who> <YYYY-MM-DD>. Validator: T1`; `plan-lint --gate` checks the link.
3. `## Risks`: risks, pre-mortem answers (assume the plan failed; why?), rollback per high task.
4. `## Tasks`: the task table.
5. `## Final review`: the audit table.
6. `## Log`: last; how to write it: `skills/writing-plans`.
Workers read down to `## Log` and report which S# they covered. Auditors read the brief (`method/judges.md`).

## Task table
- Rows are fixed: never renamed, translated or deleted. Only State, Validator, Detail and Updated change. Expected changes only with its Validator, reason logged.
- States: `done`, `in progress`, `pending`, `question`, `blocked`, `dropped`. `question` waits on the owner; other tasks go on.
- `partial` and `pending validation` are results, not states: show `blocked` or `in progress`, reason in Detail (`method/judges.md`).
- Detail: `S#; worker; depends on Tn; risk <flag>; est <n> min; commit or RED/GREEN evidence`.
- A task that no longer applies becomes `dropped`, reason in Detail. A side condition becomes a subtask row (`T3a`) with its own validator.
- A `done` row without a validator is not done. Show the table to the owner at every transition.
- `est <n> min` closes the planned part of a Detail: the commit and the result go after it, and do not change the plan (`plan-lint --digest`).

## Validators
- Every task and subtask has one runnable command and one `Expected:` line, written before work starts.
- The command can fail. No `echo ok`, no check of its own output only.
- Done = `node tools/run-validator/run-validator.mjs <plan> <row>` exits 0: output matched `Expected:`, logged (3 = not run). Risk tier audits: CORE.md.
- After a task closes, the Stop hook names the `close steps` that left no trace (`hooks/task-close-check/README.md`).
- Hidden judge tests: `method/hidden-judge.md`. In a task table their validator is `node tools/judge/judge.mjs test <item> <task>`, never a store path.
- Plan judge (rubric, scoring, approval bar, when it is skipped): `method/plan-judge.md`.

## Audit table
Created with every new task table, in the same change (`templates/audit.md`). Rows are the last checks before delivery, each with a runnable validator and `Expected:`, per the header's delivery strategy (order, default rows, pointer row: the template). Publish only on the owner's order; with chained PRs one row per slice replaces the squash row.

## Before approval
Before the plan judge, with `KAIZEN_BRAIN` set and `impact.json` in the item folder, run `node tools/brain-impact/brain-impact.mjs check <plan> --impact <file> --repo [<project>=]<folder>` once, show its `brain:` line with the task table, and take each hint or say why not (a taken hint changes its digest). It never blocks.

`approve-work add` (`metrics estimate --record ... --quote` runs it) looks for these, and today only records what is missing (`tools/approve-work/README.md`):
- Every plan: it passes `plan-lint --gate`; `--mode` says how tasks that can run together are split.
- A plan of an item, also: the `Estimate:` line, `est <n> min` in every live row, and with three or more open tasks an order `tools/waves` can work out; in the plan before `## Log`, Evidence that cites a file of the item, the gap register, and the owner's answers, dated and quoted.
- Of these, medium or high: the judge report, or its written skip (`method/plan-judge.md`).
- Of these, each high task with a command: a hidden test in the judge store (key `Export-T1` for T1 of `Export-PLAN.md`), or `hidden test: planned` or `no hidden test: <reason>` in its Detail.

## Changing a plan
- Append the change to the Log verbatim, with its date.
- A changed ticket goes back to `method/discovery.md`, User story, first: the changed criteria lose `Confirmed:` in the story and in the plan, and no spec or task is rewritten before the owner answers; a task linked to them waits as `question`.
- Rewrite only the affected S#, and reopen only its linked task. Valid completed work stays done.
- New work is a new row (`new` in Detail) with its validator.
- A finding or verifier result alone never adds scope; the owner decides business scope.
- Rerun the plan judge when rows are added or reopened.

## Closing an item
Only on the owner's order (CORE.md, Never). Write a final report in the item folder that lets another agent understand the whole item alone: goal; what was done and how it works; changes (repos, branches, commits, pull requests, files); decisions and why; tests and evidence; problems and fixes; pending work; how to resume.
Plain report: next to it, `PLAIN-REPORT.md` from `templates/plain-report.md` (skill `docs`) in the owner's language.
Metrics: next to the final report, run `node tools/metrics/metrics.mjs report <item-dir> --close`; it writes `METRICS-REPORT.md` there and reads the hidden score. (not yet practiced)
