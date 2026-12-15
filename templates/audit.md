# Final review
Read when: Templates for goal, brief, gaps, task table, audit
Born with its task table. Rows follow the delivery strategy in the feature-document header (default shown). Method: `method/planning.md`, Audit table.

## Final review
| Task | State | Validator | Expected | Updated |
| --- | --- | --- | --- | --- |
| Final tests | pending | `npm test` | all suites pass, 0 failed | 2026-12-04 |
| Squash to delivery branch | pending | `git rev-list --count <base>..<delivery branch>` | 1 | 2026-12-04 |
| History bundle | pending | `git bundle verify history/<repo>.bundle` | prints "is okay" | 2026-12-04 |
| Live checks on delivery branch | pending | `npm run smoke` | exit 0 | 2026-12-04 |
| Final audit | pending | `ls audits/<task>-validator.md audits/<task>-codex.md && grep -c "CONFIRMED open: 0" audits/<task>-decision.md` | both files listed, then 1 | 2026-12-04 |
| Publish (only on the owner's order) | pending | `git ls-remote --heads origin <delivery branch>` | one line naming the branch | 2026-12-04 |

Order rows so a branch exists before the checks that run on it. The task table keeps one row that points here.
Same row rules as the task table: fixed rows, a runnable validator on every row. With chained PRs, one row per slice replaces the squash row.
