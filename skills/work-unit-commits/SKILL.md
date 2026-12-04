---
name: work-unit-commits
description: "Plan commits as reviewable work units. Trigger: commit splitting, chained PRs, or keeping tests and docs with code."
license: Apache-2.0
source: https://github.com/Gentleman-Programming/gentle-ai
---

## When to Use

Load this skill when deciding what belongs in each commit or PR.

Use it for:

- Splitting a feature into reviewable work.
- Preparing commits before opening a PR.
- Turning a large change into chained or stacked PRs, when the owner picked them.
- Keeping reviewer cognitive load healthy.
- Committing work units in reviewable slices.

## Critical Rules

| Rule | Requirement |
|------|-------------|
| Commit by work unit | A commit represents a deliverable behavior, fix, migration, or docs unit. |
| Do not commit by file type | Avoid `models`, then `services`, then `tests` if none works alone. |
| Keep tests with code | Tests belong in the same commit as the behavior they verify. |
| Keep docs with the user-visible change | Docs belong with the feature or workflow they explain. |
| Tell a story | A reviewer should understand why each commit exists from its diff and message. |
| Future PR-ready | Each commit stands alone, so it can become a chained PR slice if the owner picks chained PRs. |
| Who commits | The orchestrator, locally on the feature branch, after both auditors pass. Workers never stage or commit. Push only on the owner's order (`method/safety.md`). |
| Budget is not code-golf | Never shrink a diff by deleting comments, blank lines, docs, or tests, or by compressing code, to fit the review budget (about 400 authored changed lines). Slice by work unit or report the overage. |

## Work Unit Checklist

Before committing, confirm:

- [ ] The commit has one clear purpose.
- [ ] The repo still makes sense after applying only this commit.
- [ ] Tests or docs for this unit are included when relevant.
- [ ] Rollback is reasonable without reverting unrelated work.
- [ ] Focused test command and exact result are recorded.
- [ ] Runtime harness command/scenario and exact result are recorded, or explicit `N/A` explains why no runtime boundary exists.
- [ ] Rollback boundary names the exact files/behavior removable without unrelated work.
- [ ] The commit message explains the outcome, not the file list.

## Split Examples

| Weak split | Better work-unit split |
|------------|------------------------|
| `add models` | `feat(auth): add token validation domain model and tests` |
| `add services` | `feat(auth): wire token validation into login flow` |
| `add tests` | Tests included with each behavior commit |
| `update docs` | Docs included with the user-facing change they explain |

## PR Relationship

Work-unit commits are the foundation of any PR slicing:

1. Build the smallest independent work unit.
2. Include verification for that unit.
3. Commit it with a Conventional Commit message.
4. If the change approaches 400 changed lines, say so; chained PRs only when the owner picks them (see Delivery).

## Delivery (Kaizen)

Method: `method/safety.md`, Branches and commits.

- Work units are about 400 changed lines (additions plus deletions, generated files excluded) with their tests and docs, committed locally on the feature branch (branch first when on the default branch) with a Conventional Commit message. A unit that touches data, security, a public contract, concurrency or delivery gets its own commit.
- Default delivery: one squash commit per repo on a separate delivery branch, plus a history bundle of the work commits.
- Chained PRs only when the owner picks them in the feature-document header; then use `chained-pr`.
- Push, PR creation and merge only on the owner's explicit order.
- Record the commit that holds each task in the task row's Detail cell of the feature document.

## Commands

```bash
# Review the story before committing
git diff --stat
git diff --cached --stat

# Check recent commit style
git log --oneline -5
```
