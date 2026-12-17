# Safety
Read when: Git, branches, commits, merge rules, secrets, destructive actions
Core rule: see CORE.md, Never and Safety. This file adds only what CORE.md does not say.

## Git and accounts
- Per-folder identity: set it with `includeIf` in the global git config. Never change the global user, never remove other credentials.
- The orchestrator owns git. Workers never stage, commit or push.

## Branches and commits
- Work on a feature branch; on the default branch, branch first. Never commit on the default branch.
- Once the owner approves a Change or Item plan, the orchestrator makes local work-unit commits on the feature branch after both auditors pass. Push only on the owner's order. Without an approved plan, commit only when the owner asks.
- Work unit: about 400 changed lines (additions plus deletions, generated files excluded), with its tests and docs. A unit that touches data, security, a public contract, concurrency or delivery gets its own commit.
- Check `git diff --stat` before each commit; revert formatting noise.
- Stage only the paths you changed; never `git add -A` blindly.
- Delivery follows the strategy in the feature-document header. Default: one squash commit per repo on a separate delivery branch, plus a history bundle of the work commits, verified before any branch is deleted. Chained PRs only when the owner picks them.
- History before deleting work branches or worktrees: the item folder gets `history/` with one `git bundle` per repo holding only the item's commits (`git bundle create history/<repo>.bundle <branches> ^<merge-base>`), a readable `HISTORY.md` (each commit with hash, date, author, full message and files, oldest first), a `README.md` with the restore command (`git fetch <bundle> 'refs/heads/*:refs/heads/*'`) and, when needed, uncommitted changes as a `.patch`. Test it first (`git bundle verify`, then fetch into temporary refs and compare each branch hash), commit it, and only then delete branches and worktrees, with the owner's OK.
- Tests after delivery run on the target branch, not on the feature branches.
- Push and pull request creation are the owner's order, never a default step.
- Before an install or a push that follows a batch of parallel units, run the whole test suite once on a clean worktree of the candidate commit, repo root pinned to that worktree and git fsmonitor off (Kaizen: `node --test $(git ls-files '*.test.mjs')` with `KAIZEN_ROOT` set to the worktree); each unit's focused tests miss what the units break together. (not yet practiced)

## Worktrees
- Work in another repository goes in a fresh worktree based on that repository's main, never in a checkout someone else may be using.
- Parallel units in the same repository share the tree only with declared disjoint edit surfaces. The orchestrator owns git; workers run no repository-wide formatters, generators or installs; a shared file has one owner, or the orchestrator edits it at the end.
- Units that need the same file use isolated worktrees.
- Remove a worktree only after its work is committed and verified, and only with the owner's OK.

## Merge and close
- Merge into a shared branch and closing an item need the owner's explicit order in chat (CORE.md, Never). Never offer either.
- Everything else in the normal flow continues without asking.

## Secrets
- If a project versions its env files, that is its own practice. Do not read or print their values; add new keys only when the task needs them.
- Redact secrets from transcripts and exports before they enter any repo.
- If you see a secret by accident, do not repeat it. Tell the owner where it is.

## Destructive actions
- Least destructive option: move to a backup folder instead of deleting. Make the backup first and verify it before removing the original.
- Never bypass a safety check (no `--no-verify`, no disabling a hook or permission rule).
- If a hook or rule blocks you, report the exact message to the owner. Do not turn it off yourself.

## Internal ids
- Ids and private paths live in the feature document and the owner's notes, which stay outside the company repo's commits.
- Project code, comments, tests, fixtures, logs and commits get the problem, the solution and the why in plain English.
- Add an id only when the owner asks for it explicitly.
