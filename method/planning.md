# Planning
Read when: Writing a task table, validators, the plan judge rubric, receiving owner evidence, closing an item, notes-repo hygiene
Core rule: see CORE.md, Planning gate and Done means. Plan only after `method/discovery.md` exits (not yet practiced). Templates: `templates/tasks.md`, `templates/audit.md`. Skill: `writing-plans`.

## Feature document
One file per Item, in the item folder the project chooses. It stays outside the company repo's commits because it holds task ids. Mirror it in memory under `odd/<feature>/tasks`, refreshed at every task transition and at session close. (not yet practiced)
Source of truth: its `## Tasks` table and its `## Final review` table. STATUS.md and AUDIT.md (skills `table-tasks`, `table-audit`) are views copied from them into the item folder. Update the document first, then the views.
Everything about the item is written down in the item folder and in memory: changes, decisions, plans, tasks, tests, requests (messages to third parties and replies), support scripts. Nothing stays only in chat. At every task close, update the task row, the Log and the item's resume note, commit the item folder locally when it is versioned, and save memory.
The notes repo that holds the item folders keeps only item information: never dependency folders, clones or worktrees of project repos, anywhere in it. Project code lives in its own repo.
Evidence: every document, capture, email or file the owner gives for an item is saved in the item's evidence folder and registered in the same turn in an evidence table (file, what it is, date, task). Files already in the item keep their path (other notes cite them).
Order, stable parts first:
1. Header, 3 lines plus the `Estimate:` line: goal; the base branch of each repo (also in the item README); delivery strategy and test runner. Delivery default: one squash commit per repo on a separate delivery branch plus a history bundle of the work commits. Chained PRs only when the owner picks them. The `Estimate:` line comes from `metrics estimate --header`.
2. `## Specs`: S1..Sn. Quote the owner's strings, errors, commands and examples verbatim, in the owner's language. Never summarize. Add nothing the owner did not ask for.
3. `## Risks`: risks, pre-mortem answers (assume the plan failed; why?), rollback per high task.
4. `## Tasks`: the task table.
5. `## Final review`: the audit table.
6. `## Log`: last. L1 is the owner's request verbatim. Corrections are appended verbatim with their date, then decisions with the why, evidence and the next step. Append as things happen.
Workers read down to `## Log` and report which S# they covered. Auditors read the brief (`method/judges.md`).

## Task table
- Rows are fixed: never renamed, translated or deleted. Only State, Validator, Detail and Updated change. Expected changes only together with its Validator, with the reason logged.
- States: `done`, `in progress`, `pending`, `question`, `blocked`, `dropped`. `question` waits on the owner; other tasks go on.
- `partial` and `pending validation` are results, not states. Show them as `blocked` or `in progress` with the reason in Detail (`method/judges.md`).
- Detail: `S#; worker; depends on Tn; risk <flag>; commit or RED/GREEN evidence`. The marker `new` goes in Detail of a row added later.
- A task that no longer applies becomes `dropped`, reason in Detail. A side condition becomes a subtask row (`T3a`) with its own validator.
- A `done` row without a validator is not done. Show the table to the owner at every transition, same words every time.

## Validators
- Every task and subtask has one runnable command and one `Expected:` line, written before work starts.
- The command can fail. No `echo ok`, no check of its own output only.
- Done = `node tools/run-validator/run-validator.mjs <plan> <row>` exits 0: output matched `Expected:`, run recorded (3 = not run). Two auditors follow (CORE.md).
- Hidden judge tests (`method/judges.md`): their task-table validator is `node tools/judge/judge.mjs test <item> <task>`, never a store path.

## Plan judge rubric
The plan judge is Codex through the `codex-audit` tool, read-only (invocation in `method/judges.md`); on quota it falls back to the second account, otherwise another model that did not write the plan. Input: the feature document, the gap register, the business brief. Output: the hard-gate results, then a score per row with one line of reason. Approve at 90/100 or more (not yet practiced). At most 2 rescore rounds after fixes; then the owner decides.
Optional pre-check (its probe showed no score gain): `node tools/plan-lint/plan-lint.mjs --gate --proofs <plan>` (`templates/plan.md`). Save the judge report (codex-audit `-o`); its total is `node tools/plan-lint/plan-lint.mjs --score <report>`.
Hard gates, checked before scoring. Any failure means not approved, whatever the score:
- (a) Every task has one runnable validator command and an `Expected:` line.
- (b) Every spec Sn is covered by a task whose validator asserts the spec's rule, and every task links a spec.
- (c) No claim about existing behavior on the critical path is still OWNER-SAID or ASSUMED.
- (d) No open blocking gap.
- (e) The paired audit table exists, with validators.
- (f) Every task has a risk flag; one with a trigger or signal (`method/discovery.md`, Risk flag) is high and has its `## Risks` entry.
- (g) Each confirmed risk of a high task has an executable validator, or, if not reproducible, a residual-risk entry with evidence.
Score each row full, half or zero. Based on INVEST, Definition of Ready and a pre-mortem.

| Criterion | Points | Full / half / zero |
| --- | --- | --- |
| Goal clarity | 10 | goal, done means, out of scope, owner words all present / one missing / more missing |
| One outcome per task | 10 | every row one outcome and an S# / 1-2 rows fail / more fail |
| Validator quality | 15 | each can fail, Expected is exact / 1-2 weak / more weak |
| Evidence for claims | 10 | every claim tagged, VERIFIED ones cite evidence, environment and date / 1-3 lack it / more lack it |
| Spec depth | 10 | each spec's examples, boundaries, errors appear in a validator / some happy path only / validators only run the code |
| Dependencies and order | 10 | every Detail has `depends on`, no cycle / 1-2 missing / more missing |
| Risks and pre-mortem | 15 | `## Risks` answers every cause / listed, no answers / absent |
| Size | 10 | each task about 400 changed lines or less, resumable from the document / 1-2 over / more over |
| Rollback | 10 | each high task has an undo / some / none |
| Total | 100 | |

The orchestrator logs the result. A plan score is not the hidden task score (`method/judges.md`).

## Audit table
Created with every new task table (`templates/audit.md`), in the same change. Rows are the last checks before delivery, each with a runnable validator and `Expected:`, following the header's delivery strategy; order, default rows and the pointer row: the template. Publish only on the owner's order. With chained PRs, one row per slice replaces the squash row.

## Changing a plan
- Append the change to the Log verbatim, with its date.
- Rewrite only the affected S#, and reopen only its linked task. Valid completed work stays done.
- New work is a new row (`new` in Detail) with its validator. An obsolete task is `dropped`.
- A finding or verifier result alone never adds scope; the owner decides business scope.
- Rerun the plan judge when rows are added or reopened.

## Closing an item
Only on the owner's order (CORE.md, Never). Write a final report in the item folder, detailed enough that another agent understands the whole item without opening anything else: goal; what was done and how it works; changes (repos, branches, commits, pull requests, files); decisions and why; tests and evidence; problems and how they were fixed; pending work; how to resume.
Metrics: at item close, next to the final report, run `node tools/metrics/metrics.mjs report <item-dir> --close`; it writes `METRICS-REPORT.md` in the item folder and reads the hidden score (`method/judges.md`, Hidden score). (not yet practiced)
