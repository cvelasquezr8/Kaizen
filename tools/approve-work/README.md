# approve-work

Writes the approved-work list that `commit-guard` reads, so a commit made under a plan the owner approved is not reported as `unapproved-work`. Node 20+, no dependencies.

```bash
node tools/approve-work/approve-work.mjs add --repo <dir> [--wsl <distro>] --plan <path or title> --quote "<owner words>" [--days n]
node tools/approve-work/approve-work.mjs remove --repo <path> --branch <name>
node tools/approve-work/approve-work.mjs list
```

Run `add` right after the owner approves a plan, once per repository or worktree that will take its commits, and `remove` when the branch lands or the last task on it closes. `metrics estimate --record ... --quote` runs `add` itself (`tools/metrics/README.md`), and the `task-close-check` hook names a plan recorded without it.

Another tool imports the module, which then runs no command: `add({ repo, wsl, plan, quote, days })` with the rules below, `checkWsl(dir, wsl)` for the usage rules of `--wsl` alone, and `liveEntries()`, the entries that still approve (it throws when the file cannot be read as a list).

- `add` reads the repository top and the branch from git in `<dir>`; neither is ever typed. A linked worktree is its own repository for the guard, so give the worktree folder.
- It refuses a detached HEAD and the branches `main`, `master`, `developer` and `develop` in any letter case (also written behind `heads/`), and needs a non-empty `--quote` with the owner's words; a quote that is still a placeholder, one that starts with `<` and ends with `>`, is a usage error.
- It also refuses a branch whose short name another ref shares (a tag, for example), a HEAD outside `refs/heads`, and a repository path or branch name with a control character.
- It replaces the entry of the same repository and branch and drops expired entries. An entry lasts 7 days (`--days`, 1 to 30); `add` again renews it.
- WSL: `--wsl <distro>` with the absolute Linux path in `--repo` (in Git Bash, set `MSYS_NO_PATHCONV=1`). git runs inside WSL, and the entry names the repository as `//wsl.localhost/<distro>/<Linux path>`. It approves only commits run with that same `wsl -d <distro>`.
- `remove` takes the path as `list` shows it (or the folder itself); it does not run git, so it works after the worktree is gone.

## The list

`<guard home>/state/approved-work.json`: `[{ repo, branch, plan, until, quote, added }]`. The guard reads `repo`, `branch` and `until`.

The guard home is `KAIZEN_GUARD_HOME`, else `<CLAUDE_CONFIG_DIR>/kaizen`, else the guard core's default. Each profile has its own list: run the tool under the profile that commits.

Writes take a lock, go to a temporary file and are renamed into place. A file that cannot be read as a list is left exactly as it is and every command exits 1: the guard blocks main-thread commits on such a file, so repair or move it by hand.

An element that cannot be read as an entry (no repository or branch, or an `until` that is not a date) is never dropped: `add` and `remove` leave the file as it is and name its position, and `list` marks it `unreadable`. A writer that stalled and lost the lock to another one writes nothing and exits 1, unless it stalls in the instant between its last lock check and the rename; a write lost there can only drop an approval, never add one.

An entry never affects the `protected-branch` rule.

Exit codes: 0 done, 1 refused or failed (nothing written), 2 usage.

## Limits

- Two Linux folders whose names differ only by a backslash against a slash, or by a trailing space, share one entry: the guard names them the same way.

Test: `node --test --test-reporter=tap tools/approve-work/approve-work.test.mjs`. It uses throwaway repositories, a scratch guard home and a fake `wsl` (`KAIZEN_GUARD_WSL`, read only with `KAIZEN_GUARD_TEST=1`).
