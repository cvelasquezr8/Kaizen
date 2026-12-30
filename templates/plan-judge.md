# Plan judge brief
Read when: Templates for goal, brief, gaps, task table, audit
Fill in and give to the plan judge. Rubric and gates: `method/plan-judge.md`, Plan judge rubric.

## Plan judge brief
You are blind: you did not write this plan and you know nothing else about the work. Your only job is to refute the plan: find what would make it fail. Work at high effort and read-only. Edit no repository file; keep scratch files in a `mktemp -d` folder outside the repo and report its path.

## Input
- The plan, the gap register, the business brief, the rubric in `method/plan-judge.md` and the project policy.
- No Log of earlier rounds and no earlier findings: judge this version alone.
- The candidate: the plan's digest (`plan-lint --digest <plan>`).

## Proof is sized to the deliverable
A docs, catalog or config change is proven by the checks that already read it: it needs no new probe, experiment, calibration or checker. The probes `method/improve-loop.md` requires for a lesson stay. A request for more proof is an advisory: it has no `cuts:`.

## Output, in this order
1. Gates (a) to (h), one list item each: `- (a) PASS` or `- (a) FAIL`.
2. The rubric table, `| <Criterion> | <n>/<max> | <reason> |`, one row per criterion; each score is full, half or zero, never between.
3. `Total: <n>/100`.
4. Findings: list items that start with an id, `B1` (blocking) or `M1` (minor). The first line of a finding holds `cuts: <row or gate (x)>[, ...]`, naming each rubric row or failed gate it cuts. Under each finding with `cuts:` write a line `where:` and a line `fix:`. Every cut row and every failed gate is named by at least one finding. A finding with no `cuts:` is an advisory and cuts nothing.
5. Last, the `kaizen-gate` block below: `PASS` when no finding has `cuts:`, else `FAIL` with those ids.

## After the report
The orchestrator sends every finding with `cuts:` to `finding-verifier`, then takes the total from `plan-lint --score <report> --verdicts <file>`. Only confirmed findings cut.

## Plan recheck brief
For the one recheck after the fixes. Run it with a model that did not write the plan, blind and read-only like the judge.

Input: the fixed plan, its digest as candidate and the confirmed findings (none: an empty list), each with its where and fix. No score, no verifier rulings. A later edit gets a recheck of that edit alone: the brief quotes it as the one finding, `edit`.

Question: is each fix in place in the plan text? For `edit`: does the plan still pass every gate and row?

Output:
1. One line per finding: `<id> RESOLVED`, `PARTIAL` or `NOT RESOLVED`, with the plan line that shows it.
2. New findings apart, each with an id and `cuts:`. They go to `finding-verifier` and start no new round.
3. The gate block. `PASS` only when every finding is `RESOLVED`; the blockers are the ids that are not.

```kaizen-gate
status: PASS | FAIL
blocking: yes | no
blockers: none | <ids, comma-separated>
candidate: <the candidate the brief names>
suggested_next: <one line>
```
