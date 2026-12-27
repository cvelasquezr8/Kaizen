---
name: executing-plans
description: Use when executing an approved feature document task by task, whether the tasks run one at a time or in parallel. The orchestrator briefs a worker per task and commits it; risk tier auditors and a finding verifier close it.
license: MIT
source: https://github.com/obra/superpowers
---

# Executing Plans

Method: `method/execution.md` (roles, tdd), `method/worker-brief.md`, `method/judges.md` (closing a task), `method/safety.md` (git), `method/planning.md` (document and delivery).
Execute the feature document one task at a time. The orchestrator plans, briefs, checks and commits. A worker writes all code and tests. Risk tier auditors close every task.

The document is the plan and the ledger. Its `## Specs` are the authority, `## Tasks` is the progress record, `## Final review` holds the last checks, `## Log` holds decisions and evidence. There is no separate plan file.

## Roles

| Role | Who | Does | Never |
|---|---|---|---|
| Orchestrator | the planning model (latest Opus) | plans each task with validators, briefs workers, answers their questions, checks diffs, commits work units, decides on findings | writes code or tests, even small fixes |
| Worker | `worker` (Sonnet, high effort) | one bounded task: code, tests, focused checks; returns observed evidence | commit, stage, push, delegate, decide scope |
| Auditors | `validator`, plus Codex read-only (or another model that did not write the work) | read the audit packet, report findings | edit anything |
| Skeptic | `finding-verifier` | tries to prove each serious finding false | edit anything |

Workers never decide. A question, a spec conflict or a plan defect goes back to the orchestrator, who answers it or, for a real product choice, asks the owner one question and waits.

## Setup

1. Read the whole document, `## Log` included. A task without a validator command and an `Expected:` line gets one before dispatch.
2. Work on a feature branch, never on the default branch (`method/safety.md`, Branches and commits). Delivery follows the strategy in the document header; default is one squash commit per repo on a delivery branch plus a history bundle.
3. Resume from the document: `done` rows stay done. After compaction trust the table and `git log` over memory; never redo committed work.
4. Order tasks that consume what another produces (interface, helper, shared state); log the ruling when a spec and a task disagree. Only tasks with disjoint edit surfaces and no shared interface run in parallel; tasks that need the same file run one after the other or in isolated worktrees. Worktree rule: `method/safety.md`, Worktrees.
5. At plan approval, before any task, record one `task` row per task (recorded rows stay on resume): `metrics estimate <plan> --record <item> --task <id> --type <type> --row <Tn> --base <baseline sha> --risk <flag>`. Parallel tasks on one branch judge the whole range from their own recorded baseline; that can only raise their tier.

## The task loop

1. **Plan.** Set the row to `in progress`. Fix the allowed edit surfaces, the existing helpers to reuse for shared state (with their invariants: ordering, uniqueness, validation, normalization), and the validator with its `Expected:` line. Run the memory check and the quota check first (`method/runtime.md`).
   **Baseline.** Before the worker starts, run the task's verification commands that already exist on its starting commit (HEAD before the worker starts), with the same text as their `## Verification` lines, from the root of a clean copy of that commit when the checkout holds other uncommitted work; a command that reaches the live checkout by an absolute path is logged as not clean and never listed. Append one `## Log` line: the commit, each command, pass or fail per test (`baseline: none` when no such command exists yet). Each command that fails there goes under the brief's `## Known environmental failures` with its failing tests; the worker may mark only those `KNOWN_FAIL` (`agents/worker.md`).
2. **Brief by reference**, never paraphrased:

   ```
   Spec: <feature document>, T<N>, S<a>-S<b>
   Read the document until `## Log` before any edit. Report which S# you covered.

   ## Skills to load before work
   - <absolute path of tdd/SKILL.md>

   ## Allowed edit surfaces
   Surface root: <absolute repo root>
   Surface: <repo-relative file, or folder ending in />
   Surface: <absolute scratch folder of this worker>/

   ## Verification
   - <command>   Expected: <line>

   ## Known environmental failures
   - `<command, same text as in Verification>`: <its failing tests in the baseline>; or none

   Reuse: <helper and its invariants>
   One test suite at a time, never in the background or in parallel.
   Do not commit, stage, push or delegate. Questions go back to me.
   ```

   In the brief, each `Surface root:` and `Surface:` line starts its line (an optional `- ` or `* ` bullet, never inside a fence), one path per line: spaces need no quotes, a note may follow only a backticked path. The surface-guard hook reads them (`hooks/surface-guard/README.md`). More surface for a running worker needs a new brief.

   Test-first is `tdd`: RED observed, then GREEN, then one test per touched existing behavior. Never name a hidden judge path in the brief.
   Every agent description starts with `[Tn/rk]`, `Tn` the board row id. Launch independent units together in one turn. Give each background worker a watchdog; never poll (`method/watchdog.md`).
3. **Hidden judge**, only if the plan names one (`method/hidden-judge.md`): brief the test-writer from the specs before the worker starts; store the tests with `judge.mjs put`, run them with `node tools/judge/judge.mjs test <item> <task>` (add `--into <temp copy of the result>` when they import files next to them), and log the score with `judge.mjs score`.
4. **Handle the report** with the table below. Read the diff, check it against the allowed surfaces and `git diff --stat` (revert formatting noise), re-run one reported command. Check each `KNOWN_FAIL` line against the baseline list (`parseReport(text, { knownFailures })` in `checks/worker-report.test.mjs`, with `knownFailures` = the listed commands); one not in the list, or a listed one whose failing tests differ from the baseline's, counts as a failing check. A trigger or signal in the diff raises the task to `risk high: <signal>`, with a Log line and its `## Risks` entry (`method/risk.md`, Risk flag).
5. **Commit** the task: a local work-unit commit on the feature branch (`method/safety.md`, Branches and commits); Conventional Commit, no AI attribution, no internal ids. Never push; push and PR only on the owner's order.
6. **Audit** the commit (see "Closing a task"); fixes are new commits.
7. **Record.** Update the task row (state, validator result, commit in Detail) and add a `## Log` entry with the evidence. Update the document first, then the views (`table-tasks`), refresh the memory mirror, and show the table to the owner.

## Worker statuses

Worker statuses map as in `agents/worker.md` (Orchestrator mapping).

| Worker status | Task row | Orchestrator action |
|---|---|---|
| `completed` | `in progress` (Detail: awaiting audit) | check diff and one command, run the auditors |
| `partial` | `in progress` | read the failing command and output; one correction brief, or split the task. A failing check is never waved through |
| `blocked` | `blocked` | technical blocker: fix or reroute; continue independent tasks |
| `interaction_required` | `question` | answer from the specs if they decide it; otherwise ask the owner one question and continue independent tasks |
| any, with a failing check not listed as a known environmental failure | `in progress` | not complete, whatever the status says |

`partial` and `pending validation` are results, not states. Show them as `blocked` or `in progress` with the reason in Detail (`method/planning.md`).

**Turn-capped worker (relay).** A worker run that hits `maxTurns` returns marked partial: send that same agent one message: no more work, return only the report with its handoff block. Route that block, or the block of any `PARTIAL` report: nothing pending and every check in the block passes -> handle it as `completed`; nothing pending but a check fails -> the `partial` row above; one step pending -> resume that agent with that step; more -> start a fresh worker with the original brief, the same `[Tn/rk]` tag and the block. If that message fails or returns no handoff block, the fresh worker gets the brief, `git status --short` and `git diff --stat` of the allowed surfaces instead. Never finish the work on the main thread.

## Closing a task

Done means (CORE.md): the validator ran and its output matched `Expected:` (see `verification-before-completion`), and the risk tier auditors reported (`method/judges.md`).

1. Write the tier file (`method/judges.md`). Run `validator` (independent, never the author) and, at medium and high, Codex through the `codex-audit` tool, read-only, with the audit packet (`tools/audit-packet`, kept outside the worktree: quoted specs, project policy (`--policy <file>`, default `.kaizen/overrides.md`), validator output, changed files and diff, new files included, no secrets). Name in each brief: the owner's request, the packet path, the baseline commit. Add the risk panel when it applies (`requesting-code-review`, step 2). Without Codex quota, another model that did not write the work. If an auditor is unavailable the task stays `pending validation`: row `blocked`, owner told.
2. Merge duplicate findings. Send every serious one (it would reopen or block the task) in one batch to `finding-verifier`, with their `where` snippets and the packet path, never the feature document.
3. Only CONFIRMED reopens the task. REFUTED goes in the Log with its reason. UNPROVEN does not block and goes to the Log as a follow-up. A REFUTED or UNPROVEN finding that stopped a staged audit still sends that audit to its skipped quality lenses (step 4).
4. One correction batch by the worker fixes every CONFIRMED finding (one brief, same surfaces, nothing else). One recheck limited to those findings (`review-validator` fits); an audit that stopped at a failed spec or policy rule also runs its skipped quality lenses there, or on the same packet when its stopping finding is REFUTED or UNPROVEN. Those lenses run over the whole diff. A second correction runs only when the same finding still fails; a new finding never earns one. Still open after that: the task stays `partial` with the finding named; ask the owner only for a real decision.
5. Log `N reported, M unique, K confirmed`, decisions and why. Mark the row `done` (order: `method/execution.md`).
   The task-close-check hook records the `close` row; record it by hand only for a task closed on an earlier day, and run `metrics measure` last.

Every task gets its own tier audits. A whole-feature audit is extra, never a replacement.

## Finish

When every task is `done`, run the full suite once and record it. Work the `## Final review` rows in order (`table-audit`), following the delivery strategy. Default: final tests, squash to the delivery branch, history bundle verified before any branch is deleted, live checks on that branch, final audit, publish only on the owner's order.
Report: verified outcome, every failed, skipped or pending check, next step. Never merge into a shared branch or close the item without the owner's explicit order in chat, and never offer either.

## Stop and ask

Stop, ask the owner one question and wait for: a destructive or irreversible action, a security-sensitive action, a push or publish, and a real product decision the specs do not settle. Independent tasks keep running meanwhile.

A requirement change from the owner is appended verbatim to `## Log`, rewrites only the affected `S#`, and reopens only its task.
