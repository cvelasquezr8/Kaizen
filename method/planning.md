# Planning
Read when: Writing a task table, validators, the plan judge rubric, receiving owner evidence, closing an item, notes-repo hygiene
Core rule: CORE.md, Planning gate and Done means. Plan only after `method/discovery.md` exits (not yet practiced). Templates: `templates/tasks.md`, `templates/audit.md`. Skill: `writing-plans`.

## Feature document
One file per Item, in the item folder the project chooses. It holds task ids: never commit it to the company repo. Mirror it in memory under `odd/<feature>/tasks`, refreshed at every task transition and session close. (not yet practiced)
Source of truth: its `## Tasks` and `## Final review` tables. STATUS.md and AUDIT.md (skills `table-tasks`, `table-audit`) are their views. Update the document first.
Everything about the item (changes, decisions, plans, tasks, tests, third-party requests and replies, support scripts) goes in the item folder and memory; nothing stays only in chat. At every task close update the task row, the Log and the resume note, commit the item folder locally when versioned, save memory.
The notes repo holding the item folders keeps only item information: never dependency folders, clones or worktrees of project repos.
Evidence: every document, capture, email or file the owner gives goes to the item's evidence folder and into an evidence table (file, what it is, date, task) the same turn. Files already in the item keep their path.
Order, stable parts first:
1. Header, 3 lines plus `Estimate:` (from `metrics estimate --header`): goal; base branch of each repo (and item README); delivery strategy and test runner. Delivery default: one squash commit per repo on a separate delivery branch plus a history bundle of the work commits; chained PRs only when the owner picks them.
2. `## Specs`: S1..Sn. Quote the owner's strings, errors, commands and examples verbatim in the owner's language; never summarize, add nothing unasked.
3. `## Risks`: risks, pre-mortem answers (assume the plan failed; why?), rollback per high task.
4. `## Tasks`: the task table.
5. `## Final review`: the audit table.
6. `## Log`: last; how to write it: `skills/writing-plans`.
Workers read down to `## Log` and report which S# they covered. Auditors read the brief (`method/judges.md`).

## Task table
- Rows are fixed: never renamed, translated or deleted. Only State, Validator, Detail and Updated change. Expected changes only with its Validator, reason logged.
- States: `done`, `in progress`, `pending`, `question`, `blocked`, `dropped`. `question` waits on the owner; other tasks go on.
- `partial` and `pending validation` are results, not states: show `blocked` or `in progress`, reason in Detail (`method/judges.md`).
- Detail: `S#; worker; depends on Tn; risk <flag>; commit or RED/GREEN evidence`.
- A task that no longer applies becomes `dropped`, reason in Detail. A side condition becomes a subtask row (`T3a`) with its own validator.
- A `done` row without a validator is not done. Show the table to the owner at every transition.

## Validators
- Every task and subtask has one runnable command and one `Expected:` line, written before work starts.
- The command can fail. No `echo ok`, no check of its own output only.
- Done = `node tools/run-validator/run-validator.mjs <plan> <row>` exits 0: output matched `Expected:`, logged (3 = not run). Risk tier audits: CORE.md.
- Hidden judge tests: `method/judges.md`. In a task table their validator is `node tools/judge/judge.mjs test <item> <task>`, never a store path.

## Plan judge rubric
The plan judge is a blind model at high effort (Opus today) that did not write the plan and only refutes it (`templates/plan-judge.md`); Codex via `codex-audit` only when it answers at once, never awaited. Only CONFIRMED findings fail a gate or cut a row: each finding with `cuts:` goes to the finding verifier (`method/judges.md`) and the total is `plan-lint --score <report> --verdicts <file>`. Proof is sized to the deliverable: a docs, catalog or config change is proven by the checks that read it, not a new probe, experiment or checker (lesson probes per `method/improve-loop.md` stay). A plan is judged only when the work it depends on is on origin main (header `Depends on:`, `plan-lint --gate` each round). Plan tier: high when any task's risk flag is high; low when every task's declared edit surface is docs or config by the `tools/risk-tier` extension rule (package.json, lock files, tsconfig*.json and other extensions are not low) and no flag is high; medium otherwise. Low: one judge round; below 90 the owner decides. Medium and high: approve at 90/100 or more. At most 2 rescore rounds for either, after fixes; then the owner decides. Every medium or high plan gets the judge. (not yet practiced).
Optional pre-check, report, score: `skills/writing-plans`; template: `templates/plan.md`.
Hard gates, checked before scoring; any failure blocks approval:
- (a) Every task has one runnable validator command and an `Expected:` line.
- (b) Every spec Sn is covered by a task whose validator asserts the spec's rule, and every task links a spec.
- (c) No claim about existing behavior on the critical path is still OWNER-SAID or ASSUMED.
- (d) No open blocking gap.
- (e) The paired audit table exists, with validators.
- (f) Every task has a risk flag; one with a trigger or signal (`method/discovery.md`, Risk flag) is high and has its `## Risks` entry.
- (g) Each confirmed risk of a high task has an executable validator, or, if not reproducible, a residual-risk entry with evidence.
- (h) Every task and review row has `est <n> min`.

Score each row full, half or zero (INVEST, Definition of Ready, pre-mortem).

| Criterion | Points | Full / half / zero |
| --- | --- | --- |
| Goal clarity | 10 | goal, done means, out of scope, owner words all present / one missing / more |
| One outcome per task | 10 | every row one outcome and an S# / 1-2 rows fail / more |
| Validator quality | 15 | each can fail, Expected is exact / 1-2 weak / more |
| Evidence for claims | 10 | every claim tagged, VERIFIED ones cite evidence, environment and date / 1-3 lack it / more |
| Spec depth | 10 | each spec's examples, boundaries, errors appear in a validator / some happy path only / validators only run the code |
| Dependencies and order | 10 | every Detail has `depends on`, no cycle / 1-2 missing / more |
| Risks and pre-mortem | 15 | `## Risks` answers every cause / listed, no answers / absent |
| Size | 10 | each task about 400 changed lines or less, resumable from the document / 1-2 over / more |
| Rollback | 10 | each high task has an undo / some / none |
| Total | 100 | |

The orchestrator logs the result. A plan score is not the hidden task score (`method/judges.md`).

## Audit table
Created with every new task table, in the same change (`templates/audit.md`). Rows are the last checks before delivery, each with a runnable validator and `Expected:`, per the header's delivery strategy (order, default rows, pointer row: the template). Publish only on the owner's order; with chained PRs one row per slice replaces the squash row.

## Changing a plan
- Append the change to the Log verbatim, with its date.
- Rewrite only the affected S#, and reopen only its linked task. Valid completed work stays done.
- New work is a new row (`new` in Detail) with its validator.
- A finding or verifier result alone never adds scope; the owner decides business scope.
- Rerun the plan judge when rows are added or reopened.

## Closing an item
Only on the owner's order (CORE.md, Never). Write a final report in the item folder that lets another agent understand the whole item alone: goal; what was done and how it works; changes (repos, branches, commits, pull requests, files); decisions and why; tests and evidence; problems and fixes; pending work; how to resume.
Plain report: next to it, `PLAIN-REPORT.md` from `templates/plain-report.md` (skill `docs`) in the owner's language.
Metrics: next to the final report, run `node tools/metrics/metrics.mjs report <item-dir> --close`; it writes `METRICS-REPORT.md` there and reads the hidden score. (not yet practiced)
