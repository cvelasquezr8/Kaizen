# Plan judge
Read when: The plan judge: rubric, scoring, approval bar, when it is skipped
Core rule: CORE.md, Planning gate. The plan it judges: `method/planning.md`.

## Plan judge rubric
The plan judge is a blind model at high effort (Opus today) that did not write the plan and only refutes it (`templates/plan-judge.md`); Codex via `codex-audit` only when it answers at once, never awaited. Only CONFIRMED findings fail a gate or cut a row: each finding with `cuts:` goes to the finding verifier (`method/judges.md`) and the total is `plan-lint --score <report> --verdicts <file>`. Proof is sized to the deliverable: a docs, catalog or config change is proven by the checks that read it, not a new probe, experiment or checker (lesson probes per `method/improve-loop.md` stay). A plan is judged only when the work it depends on is on origin main (header `Depends on:`, `plan-lint --gate` each round). Plan tier: high when any task's risk flag is high; low when every task's declared edit surface is docs or config by the `tools/risk-tier` extension rule (package.json, lock files, tsconfig*.json and other extensions are not low) and no flag is high; medium otherwise. Medium and high: approve when every hard gate of the plan lint passes, every cutting finding the finding verifier CONFIRMED is fixed and one recheck by a blind model that did not write the plan finds those fixes in place. The score is advice, recorded each round: 90/100 is what a plan is expected to reach, never the gate. A new finding in that recheck goes to the verifier like any other and does not start another full round by itself. At most 2 rescore rounds for either, after fixes; then the owner decides. Every medium or high plan gets the judge, except for the reasons in the last section.. (in part)
The candidate is the digest of the plan (`node tools/plan-lint/plan-lint.mjs --digest <plan>`). The judge report and the recheck each end with a `kaizen-gate` block that names it; the judge's says PASS when no finding cuts. When the verifier confirms none of its cuts, the one recheck runs with an empty list of findings and its block says PASS. An edit of the plan after the recheck needs a recheck limited to that edit, which names the new digest. The report is saved in `audits/` of the item, named after the plan. (not yet practiced)
Optional pre-check, report, score: `skills/writing-plans`; template: `templates/plan.md`. `plan-lint --score` prints the score as advice and ends with `hard gates PASS`, `FAIL` or `NOT CHECKED`; with `--verdicts` it names the confirmed findings to fix before the recheck.
Hard gates, checked before scoring; any failure blocks approval:
- (a) Every task has one runnable validator command and an `Expected:` line.
- (b) Every spec Sn is covered by a task whose validator asserts the spec's rule, and every task links a spec. (in part)
- (c) No claim about existing behavior on the critical path is still OWNER-SAID or ASSUMED. (guidance)
- (d) No open blocking gap.
- (e) The paired audit table exists, with validators.
- (f) Every task has a risk flag; one with a trigger or signal (`method/risk.md`, Risk flag) is high and has its `## Risks` entry. (guidance)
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

The orchestrator logs the result. A plan score is not the hidden task score (`method/hidden-judge.md`).

## When the plan judge is skipped
No plan judge when every task of the plan corrects a finding that a finding verifier already CONFIRMED, or when the plan's risk tier is low. `plan-lint --gate` stays mandatory for every plan. A skipped judge is written in the plan's Log as "plan judge skipped: <which of the two reasons>". Nothing else skips it. (not yet practiced)
