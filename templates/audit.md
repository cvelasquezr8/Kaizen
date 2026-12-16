# Final review
Read when: Templates for goal, brief, gaps, task table, audit
Born with its task table. Rows follow the delivery strategy in the feature-document header (default shown). Method: `method/planning.md`, Audit table.

## Final review
| Task | State | Validator | Expected | Updated |
| --- | --- | --- | --- | --- |
| A1 Final suite on the final HEAD (Done means) | pending | `npm test` | `0 failed` in every suite | 2026-12-15 |
| A2 Squash to delivery branch (delivery strategy) | pending | `git rev-list --count <base>..<delivery branch>` | `1` | 2026-12-15 |
| A3 History bundle (delivery strategy) | pending | `git bundle verify history/<repo>.bundle` | prints `is okay` | 2026-12-15 |
| A4 Live run on real data, every difference classified (S2) | pending | `node e2e/check.js --all` | `171/171 rows, 0 unclassified` | 2026-12-15 |
| A5 Rollback drill on a throw-away branch (R1) | pending | `git switch -c rollback-drill <delivery branch> && git revert --no-edit <work commit> && npm test` | `0 failed`, and the reverted behavior is back | 2026-12-15 |
| A6 Final audit (Done means) | pending | `ls audits/<task>-validator.md audits/<task>-codex.md && grep -c "CONFIRMED open: 0" audits/<task>-decision.md` | both files listed, then `1` | 2026-12-15 |
| A7 Publish, only on the owner's order (owner rule) | pending | `git ls-remote --heads origin <delivery branch>` | one line naming the branch | 2026-12-15 |

How to pick the rows: each row is a real auditable case. It runs on the delivered state (final HEAD, delivery branch, installed copy, live system), it can fail, and its Task cell ends with the spec, Done-means rule, risk or owner rule it proves, in parentheses.
Derive rows from the specs whose outcome only shows on the final state (live runs, reconciliations, rollback drills), then the Done-means rows, then the delivery rows of the header's strategy. Numbers in Expected come from the spec, never invented.
A case with no runnable check yet stays `pending` and its check becomes a task.
Check the table: `node <KAIZEN_ROOT>/skills/table-audit/check-audit.mjs <item-dir>` (board) or `--plan <feature document>`.

Order rows so a branch exists before the checks that run on it. The task table keeps one row that points here.
Same row rules as the task table: fixed rows, a runnable validator on every row. With chained PRs, one row per slice replaces the squash row.
