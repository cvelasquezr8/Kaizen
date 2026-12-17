---
name: verification-before-completion
description: Use before claiming a task or change is done, fixed or passing, and before committing, opening a PR or moving to the next task
license: MIT
source: https://github.com/obra/superpowers
---

# Verification Before Completion

Run the check and read its output before saying the work is done, fixed or
passing. A claim without fresh evidence is a guess, and the owner pays for the
guess later. Method: `method/judges.md`; review follows the risk tier.

## The gate

Before any success claim:

1. Identify the command that proves the claim.
2. Run it in full, fresh, in this turn.
3. Read the whole output, the exit code, and the failure count.
4. Compare it to the expected result.
5. Claim the result with its evidence, or state the real status.

Words like "should", "probably" and "seems to" mean step 2 was skipped.

## What counts as proof

| Claim | Needs | Not enough |
|---|---|---|
| Tests pass | test command output, 0 failures | an earlier run, "should pass" |
| Linter clean | linter output, 0 errors | a partial check |
| Build works | build command, exit 0 | linter passing |
| Bug fixed | the original symptom now passes | code changed |
| Regression test works | RED seen, then GREEN: revert the fix, test must fail, restore, test passes | test passes once |
| Worker finished | the diff shows the change and a reported command re-run by you | the worker's own "success" |
| Requirements met | each `S#` checked against real output | tests passing |

## A task is done when

1. Its validator command ran and the output was compared to its `Expected:`
   line.
2. The auditors of the risk tier reported (`method/judges.md`): low, the
   independent validator (`validator`) alone; medium, the validator and Codex
   in read-only critical mode, or another model that did not write the code;
   high, both plus the three-lens panel.
3. The orchestrator decided on every serious finding after `finding-verifier`
   and logged why. A second correction runs only when the same finding still
   fails after the recheck; findings still open after that leave the task
   `partial` (`method/judges.md`, Corrections and recheck).
4. The evidence is in the task row and the document's `## Log`.

If an auditor is unavailable, the task is `pending validation`, not done. Say
so to the owner. If the verifier is unavailable or fails, serious findings stay
unverified and the task stays pending validation too.

## Reporting honestly

State failed, skipped and pending checks in the report, each with its exact
command and observed result. Name known environmental failures as evidence,
not as passes. Never write a pass that was not observed, and never turn a
partial result into "done".

## Check before

- any success, fixed or passing statement
- committing, pushing or opening a PR
- marking a task `done` or starting the next task
- handing a unit to a worker (state what you verified, not what you assume)

Rewording a claim does not escape the rule: paraphrases and implied success
need the same evidence.
