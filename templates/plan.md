# Plan parts
Read when: Templates for goal, brief, gaps, task table, audit
Pre-check before every judge round and, for every plan, judged or not, before it goes to the owner for approval: `node tools/plan-lint/plan-lint.mjs --gate <plan> --repo <repo>` (rules: `tools/plan-lint/README.md`); after each round, once the finding verifier has ruled, the total is `plan-lint --score <report> --verdicts <file>`. Worked example, to copy and adapt:

Shell: Git Bash
Production code: yes
Depends on: none
Worker setting: declared

## Evidence
- E1 VERIFIED (Windows, 2026-12-15): a validator is one runnable command plus an `Expected:` line (`method/planning.md:29`).
- E2 OWNER-SAID: the export must keep its header row.

## Specs
- S1 The export keeps its header row. Validator: T1. Boundary: an empty export still has the header. Negative: a file without the header fails the test.

## Failure and logs
Only when Production code is yes: one row per failure point. Ids and Event name fields, never values; no secrets or personal data. Runtime ids (account, producer, request, correlation) are data to log, not the internal ids the core bans.
| Failure point | Event | Level | Ids | Cause | Decision | Upstream status |
| --- | --- | --- | --- | --- | --- | --- |
| Storage call times out | export_failed | error | account_id, request_id, payload_hash | storage timeout | retry twice, then return the error | HTTP 503 from storage |

## Tasks
| Task | State | Validator | Expected | Files | Detail | Updated |
| --- | --- | --- | --- | --- | --- | --- |
| T1 Export header | pending | `npm test -- export.spec` | `12 passed, 0 failed` | src/export.js | S1; worker sonnet/high; depends on none; risk high: public file format; est 30 min; Fail proof: proofs/T1.txt | 2026-12-15 |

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
