# Safety
Read when: Git, branches, commits, merge rules, secrets, destructive actions
Core rule: see CORE.md, Never and Safety. This file adds only what CORE.md does not say.

## Git and accounts
- Per-folder identity: set it with `includeIf` in the global git config. Never change the global user, never remove other credentials.
- The orchestrator owns git. Workers never stage, commit or push.

## Branches and commits
- Work on a feature branch; on the default branch, branch first. Never commit on the default branch. (in part)
- Once the owner approves a Change or Item plan, the orchestrator makes local work-unit commits on the feature branch, then the auditors of the risk tier judge each commit (`method/judges.md`); corrections are new commits. Push only on the owner's order. Without an approved plan, commit only when the owner asks. (in part)
- Right after that approval the orchestrator runs `approve-work add` (with the installed copy, `kaizen/tools/approve-work/approve-work.mjs` of the profile folder, not the one of a checkout or a branch) once per repository or worktree that will take the plan's commits (again for a worktree or branch made later for a task), with the owner's approving words as the quote; the tool never approves a protected branch, so a commit on one is still reported. When the branch lands, or the last task on it closes, the orchestrator runs `approve-work remove` (`tools/approve-work/README.md`). (not yet practiced)
- Work unit: about 400 changed lines (additions plus deletions, generated files excluded), with its tests and docs. A unit that touches data, security, a public contract, concurrency or delivery gets its own commit. (in part)
- Commit by work unit, not by file type (not models, then services, then tests, unless each works alone). Each commit stands alone, so it can become a chained PR slice, and its diff and message say why it exists. (guidance)
- Never shrink a diff by deleting comments, blank lines, docs or tests, or by compressing code, to fit the budget: slice by work unit or report the overage. When a change approaches 400 lines, say so. (in part)
- Check `git diff --stat` before each commit; revert formatting noise. (guidance)
- Before each commit confirm: one clear purpose; the repo still makes sense with only this commit; rollback needs no unrelated work, and its boundary names the exact files or behavior the commit removes; the focused test command and its exact result are recorded; the runtime harness result is recorded, or `N/A`; the message explains the outcome, not the file list. (guidance)
- Stage only the paths you changed; never `git add -A` blindly.
- Delivery follows the strategy in the feature-document header. Default: one squash commit per repo on a separate delivery branch, plus a history bundle of the work commits, verified before any branch is deleted. Chained PRs only when the owner picks them. (in part)
- History before deleting work branches or worktrees: the item folder gets `history/` with one `git bundle` per repo holding only the item's commits (`git bundle create history/<repo>.bundle <branches> ^<merge-base>`), a readable `HISTORY.md` (each commit with hash, date, author, full message and files, oldest first), a `README.md` with the restore command (`git fetch <bundle> 'refs/heads/*:refs/heads/*'`) and, when needed, uncommitted changes as a `.patch`. Test it first (`git bundle verify`, then fetch into temporary refs and compare each branch hash), commit it, and only then delete branches and worktrees, with the owner's OK. (in part)
- Tests after delivery run on the target branch, not on the feature branches. (guidance)
- Push and pull request creation are the owner's order, never a default step.
- Before an install or a push that follows a batch of parallel units, run the whole test suite once on a clean worktree of the candidate commit, repo root pinned to that worktree and git fsmonitor off (Kaizen: `node tools/suite/suite.mjs --root <worktree> --jobs 6`, started in that worktree; what a fresh one lacks: `tools/suite/README.md`); each unit's focused tests miss what the units break together. (in part)

## Worktrees
- Work in another repository goes in a fresh worktree based on that repository's main, never in a checkout someone else may be using. (in part)
- A worktree lives under a root the owner sets, outside the repo: `<root>/<repo folder name>/<name>`. (in part)
- Copy into a new worktree only files that `.worktreeinclude` lists and git ignores (for example `.env`); never tracked files, never overwrite.
- Install dependencies by lockfile: `npm ci`, `pnpm install --frozen-lockfile`, `yarn install --immutable` (or `--frozen-lockfile`), `bun install --frozen-lockfile`.
- For a Claude-only session inside the repo, prefer native `claude --worktree <name>`. (guidance)
- Parallel units in the same repository share the tree only with declared disjoint edit surfaces. The orchestrator owns git; workers run no repository-wide formatters, generators or installs; a shared file has one owner, or the orchestrator edits it at the end. (in part)
- Units that need the same file use isolated worktrees. (guidance)
- Remove a worktree only after its work is committed and verified, and only with the owner's OK.
- Ignored files such as `.env` do not count as changes, so removing a worktree can lose them silently: check them first. (guidance)
- Leave the branch in place; the owner decides whether to delete it.

## Merge and close
- Merge into a shared branch and closing an item need the owner's explicit order in chat (CORE.md, Never). Never offer either.
- Everything else in the normal flow continues without asking. (guidance)

## Secrets
- If a project versions its env files, that is its own practice. Do not read or print their values; add new keys only when the task needs them. (in part)
- Redact secrets from transcripts and exports before they enter any repo.
- If you see a secret by accident, do not repeat it. Tell the owner where it is. (guidance)

## Destructive actions
- Least destructive option: move to a backup folder instead of deleting. Make the backup first and verify it before removing the original. (in part)
- Never bypass a safety check (no `--no-verify`, no disabling a hook or permission rule).
- If a hook or rule blocks you, report the exact message to the owner. Do not turn it off yourself. (guidance)

## Internal ids
- (guidance) Ids and private paths live in the feature document and the owner's notes, which stay outside the company repo's commits.
- Project code, comments, tests, fixtures, logs and commits get the problem, the solution and the why in plain English.
- Add an id only when the owner asks for it explicitly.
