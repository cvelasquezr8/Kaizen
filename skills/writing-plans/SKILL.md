---
name: writing-plans
description: Use when a spec or requirements exist for multi-step work, before touching code. The plan is the ODD feature document (header, Specs, Tasks with validators, Log), executed through executing-plans.
license: MIT
source: https://github.com/obra/superpowers
---

# Writing plans

The plan is the feature document: one file per item, kept in the project's item folder and never committed to the company repo (`method/planning.md`), not a separate plan file. Workers read it by reference, so write what a worker who has not seen this codebase or conversation cannot know: which files, names and signatures, which exact values, which test proves each task. Settle every choice in the plan; a worker that hits an open choice stops and asks the orchestrator, who answers it.

Announce: "Using writing-plans to write the plan."

Method: `method/planning.md`; templates: `templates/tasks.md`, `templates/audit.md`.

## Document layout

Fixed order, stable content first, growing log last. The header also holds `Shell:`, `Depends on:` and `Estimate:`, and `## Evidence` stands before Specs (`templates/plan.md`):

1. Header, five lines: goal; branch; delivery strategy and test runner; the line `Worker setting: declared`, written exactly so; then one line `Production code: yes` or `Production code: no`. Yes means code that runs for the project's users or services; tests, docs, config and Kaizen's own method, hooks and tools are no. A plan made from someone else's ticket adds the header line `Story: story.md` (`method/discovery.md`, User story).
2. `## Specs`: numbered `S1`..`Sn`. Quote the user's exact strings, error messages and examples verbatim, never summarized. Add no requirement the user did not ask for; mark assumptions as assumptions. With a story, put each criterion line under its spec, same id and wording as the story, plus `Validator: T<n>`.
3. `## Risks`: risks, pre-mortem answers (assume the plan failed; why?), rollback per high task.
4. `## Tasks`: the task table (`templates/tasks.md`): columns Task, State, Validator, Expected, Files, Detail, Updated. Detail is `S#; worker sonnet/high (or inline); depends on Tn; risk <flag>; est <n> min`, then the commit or RED/GREEN evidence: the estimate closes the planned part, so what comes after it does not change the plan.
5. `## Final review`: the audit table (`templates/audit.md`), created in the same change as the task table.
6. `## Log`: `L1` is the user's original request, verbatim. Later user corrections go in verbatim with the date. Append decisions with the why, evidence and the next step as work moves.

A production plan fills `## Failure and logs` after Specs: one row per failure point with the columns of `templates/plan.md`. Ids and Event name fields, never values, and never secrets or personal data. Runtime ids (account, producer, request, correlation) are data to log, not the internal ids the core bans. A plan with `Production code: no` needs no section.

The document is the source of truth; `STATUS.md` and `AUDIT.md` (`table-tasks`, `table-audit`) are views copied from its tables. Update the document first.

A requirement change appends its verbatim Log entry, rewrites only the affected `S#`, and reopens only the linked task. A changed ticket goes back to `method/discovery.md`, User story, first: the changed criteria lose `Confirmed:` in the story and in the plan, and no spec or task is rewritten before the owner answers.

When a memory tool exists, mirror the document under topic `odd/<feature-name>/tasks` at each task transition.

## Tasks

A task is the smallest unit that carries its own test cycle and is worth a separate review. Fold setup, configuration and docs into the task whose deliverable needs them. Split only where a reviewer could reject one task and approve its neighbor. Plan around 400 authored changed lines per task as a heuristic, not a cap.

Route: a worker writes any code, tests or fixes (Sonnet at high effort today); the orchestrator never does. Mark Detail `inline` only for work with no code (plans, docs, config text, git state).

Each task states:

- Files to create or modify, and the tests that cover them.
- Interfaces: what it consumes from earlier tasks and what later tasks rely on, with exact names, parameters and return types. A worker sees only its own task, so this is how it learns the neighbors' names.
- The test, as a test name and its assertions with the spec's exact values. Tests assert every observable effect (output, exit code, persisted data) through the public interface.
- The code step, as the signature and file, plus the spec values it must honor. Include a body only for an algorithm the signature and tests do not determine, or for exact copy the spec fixes.
- One runnable validator command and an `Expected:` line with the output that means pass (the table's Validator and Expected cells). The command can fail; no `echo ok`. Example: Validator `npm test -- user.spec.ts`, Expected `5 passed, 0 failed`.
- The existing helpers it must reuse for shared state, and the invariants they keep (ordering, uniqueness, validation).

Test-first: the worker writes the failing test, runs it to see the failure, implements the minimum, runs it to see it pass. When no runnable test applies, the task says why and names a structural check instead.

Workers never commit. The orchestrator owns git and records the commit id as task evidence.

Every task closes with the review of its risk tier (`method/judges.md`): low the validator alone, medium the validator and Codex, high adds the risk panel; then merge duplicate findings and send serious ones to the finding verifier; only confirmed findings reopen a task. A final whole-feature audit before merge is extra, never a replacement.

## Self-review

Check the finished plan against the specs. This is a checklist you run, not a subagent.

1. Spec coverage: every `S#` maps to a task. Add a task for any gap. Every criterion names a live task (`plan-lint --gate` checks it).
2. Step scan: each task lets the worker write exactly one reasonable thing. A line that decides nothing ("TBD", "handle edge cases", "write tests for the above") is a gap. A body the signature and tests already determine is a transcript. Fix both.
3. Type consistency: names and signatures in later tasks match earlier ones.
4. Uncovered inputs: list the few inputs or failure modes the specs imply but no task tests, most likely to bite first, and add a test for each to the task that owns the code.
5. Proportion: a plan several times longer than its specs is a transcript of the program. Replace bodies with signatures, test names and assertions.
6. Risk flags: every task has one; any trigger or uncertainty signal (`method/risk.md`, Risk flag) makes it high, and each high task has its `## Risks` entry. Each confirmed risk of a high task has an executable validator, or, if not reproducible, a residual-risk entry with evidence; an unanswered environment question is a blocking gap.

Fix what you find inline and move on.

## Handoff

Before the plan judge (a hint taken later changes the plan's digest), when `KAIZEN_BRAIN` is set and the item folder has `impact.json`, run `node "$KAIZEN_ROOT/tools/brain-impact/brain-impact.mjs" check <plan> --impact <item folder>/impact.json --repo [<project>=]<folder>` once, show its `brain:` line with the task table, and take each hint or say why not. It never blocks.

Run `plan-lint --gate` before every judge round and, for every plan, judged or not, before it goes to the owner for approval: `node "$KAIZEN_ROOT/tools/plan-lint/plan-lint.mjs" --gate <plan> --repo <repo>`, and fix every finding (rules that only suit production plans apply only with `Production code: yes`). For a production plan the orchestrator puts the logs question in the plan judge brief: "From these logs alone, could an engineer who was not here explain this failure?"

Optional before the judge (probe: no score gain): run each validator once against its mutant with `--prove`, cite the file as `Fail proof:` in its row, and run `node "$KAIZEN_ROOT/tools/plan-lint/plan-lint.mjs" --gate --proofs <plan> --repo <repo>`. Save the judge report (codex-audit `-o`). After each judge round, once the finding verifier has ruled on every finding with `cuts:`, take the total from `node "$KAIZEN_ROOT/tools/plan-lint/plan-lint.mjs" --score <report> --verdicts <verifier report>`, never from the report.

In the Item lane, a model that did not write the plan scores it first (`method/plan-judge.md`, Plan judge rubric); the rounds follow the plan tier (`method/plan-judge.md`, Plan judge rubric). Plan tier: high when any task's risk flag is high; low when every task's declared edit surface is docs or config by the `tools/risk-tier` extension rule (package.json, lock files, tsconfig*.json and other extensions are not low) and no flag is high; medium otherwise. Medium and high: approve when every hard gate of the plan lint passes, every cutting finding the finding verifier CONFIRMED is fixed and one recheck by a blind model that did not write the plan finds those fixes in place. The score is advice, recorded each round: 90/100 is what a plan is expected to reach, never the gate. A new finding in that recheck goes to the verifier like any other and does not start another full round by itself. At most 2 rescore rounds for either, after fixes; then the owner decides. Every medium or high plan gets the judge, except for the reasons in the last section. No plan judge when every task of the plan corrects a finding that a finding verifier already CONFIRMED, or when the plan's risk tier is low (`method/plan-judge.md`, When the plan judge is skipped). Then show the owner the plan and ask whether it captures what they want. Wait for their review. Execution then goes through `executing-plans`: the orchestrator hands each task to a worker by reference (`Spec: <feature document>, T2, S3-S4`), checks the result against its validator, and checks the task off only after observing the outcome.

The approval runs `approve-work add` (`metrics estimate --record ... --quote`), which looks for the proof of each step and today only records what is missing (`method/planning.md`, Before approval). Have the parts of the plan in place before the judge reads it, since a later edit changes its digest:

- the `Estimate:` line in the header (`metrics estimate <plan> --header --type <type>` prints it) and `est <n> min` in every live row;
- an order `tools/waves` can work out, when three or more tasks are open;
- in the plan itself, before `## Log`: an `## Evidence` item that cites a file of the item, and the gap register table or `Gap register: none`;
- also before `## Log`: the owner's answers, dated and quoted (a line that starts with `Owner`, or an `OWNER-SAID` item);
- the newest report of the judge or its recheck in `audits/` of the item, named after the plan, which says PASS for the digest of the plan as it is now, or `plan judge skipped: <reason>` in the Log;
- for each high task with a command, its hidden test (key `Export-T1` for T1 of `Export-PLAN.md`), or `hidden test: planned` or `no hidden test: <reason>` in its Detail;
- `--mode`, when tasks can run together.

A plan with no item folder is asked for the gate and the mode only.

Optional before approval, when the feature has UI and the desktop `design` plugin is installed: run `design:design-system`, then `design:design-handoff`; skip silently otherwise. If they change scope, update the affected Specs and tasks and rerun the plan judge; after approval, also reopen the affected tasks (`method/planning.md`, Changing a plan).
