# Plan parts
Read when: Templates for goal, brief, gaps, task table, audit
Optional pre-check before the judge: `node tools/plan-lint/plan-lint.mjs --gate <plan> --repo <repo>` (rules: `tools/plan-lint/README.md`). Worked example, to copy and adapt:

Shell: Git Bash

## Evidence
- E1 VERIFIED (Windows, 2026-12-15): a validator is one runnable command plus an `Expected:` line (`method/planning.md:29`).
- E2 OWNER-SAID: the export must keep its header row.

## Specs
- S1 The export keeps its header row. Validator: T1. Boundary: an empty export still has the header. Negative: a file without the header fails the test.

## Tasks
| Task | State | Validator | Expected | Detail | Updated |
| --- | --- | --- | --- | --- | --- |
| T1 Export header | pending | `npm test -- export.spec` | `12 passed, 0 failed` | S1; worker; depends on none; risk high: public file format; est 30 min; Fail proof: proofs/T1.txt | 2026-12-15 |

## Final review
| Task | State | Validator | Expected | Detail | Updated |
| --- | --- | --- | --- | --- | --- |
| A1 Final tests | pending | `npm test` | `0 failed` | est 15 min; Fail proof: proofs/final-tests.txt | 2026-12-15 |

Every live task and final review row carries `est <n> min` (planned wall minutes); `node tools/metrics/metrics.mjs estimate <plan> --record <item-dir> --task <id> --type <type>` stores their sum at approval.
Optional fail proof per row: `node tools/plan-lint/plan-lint.mjs --prove proofs/T1.txt --mutant "<what is broken>" -- <validator>`; `--gate --proofs` checks it.

## Risks
- R1 Misclassification: the check flags a good export. Answer: T1 has one passing and one failing case.
- R2 Incomplete enforcement: a caller skips the check. Answer: the build runs it. Residual: none known.
- R3 T1 breaks existing exports. Answer: the old exports stay under test. Rollback: `git revert <commit>`. Installed state: none; nothing is installed.

## Log
- L1 2026-12-15 Owner request, verbatim.
