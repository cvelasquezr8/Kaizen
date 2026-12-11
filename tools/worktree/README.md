# worktree
Creates and removes a git worktree under a root the owner sets, with the repo's `.worktreeinclude` files copied in and dependencies installed. No dependencies; Node 20+; Windows and macOS.

```
node tools/worktree/worktree.mjs create <name> [--root <dir>] [--base <ref>] [--branch <b>] [--no-install]
node tools/worktree/worktree.mjs remove <name> [--root <dir>] [--force]
```
- Run it from inside the repo (a linked worktree works too; the folder name is the main repo's). A value of `--base`, `--branch` or `--root` that starts with `-` is a usage error, and so is a name that ends in `.`. Root: `--root`, else the env var `KAIZEN_WORKTREE_ROOT`, else a usage error (no default path). The worktree lives at `<root>/<repo folder name>/<name>`.
- `create`: refuses an existing target, then `git worktree add -b <branch> <target> <base>`. Branch defaults to `worktree-<name>` (as native), base to `HEAD`.
- Copy rule, same as native: a file is copied only when `.worktreeinclude` (`.gitignore` syntax) lists it and git ignores it. Tracked files are never copied, and a file the base commit tracks is never overwritten (the tool prints how many it kept). Paths that are or sit under a link (symlink or junction) are skipped with one warning, so nothing outside the repo is copied in. Relative paths are kept and contents are never printed. No `.worktreeinclude` means nothing is copied, and the tool says so.
- Install, chosen by lockfile (skipped with `--no-install`, or when there is none): `package-lock.json` runs `npm ci`; `pnpm-lock.yaml` runs `pnpm install --frozen-lockfile`; `yarn.lock` runs `yarn install --immutable` when `.yarnrc.yml` exists, else `yarn install --frozen-lockfile`; `bun.lockb` or `bun.lock` runs `bun install --frozen-lockfile`. The tool checks the package manager is on PATH first. The last stdout line is the target path.
- `remove`: refuses when `git status --porcelain` in the worktree is not empty, unless `--force`. After it succeeded it warns which of the worktree's own ignored files that match `.worktreeinclude` were lost. The branch is never deleted; the owner decides.
- Exit: `0` ok, `1` refused or failed (one stderr line), `2` usage.

## Native `claude --worktree` and this tool
Native `claude --worktree <name>` creates `.claude/worktrees/<name>/` on branch `worktree-<name>` from the default branch and honors `.worktreeinclude`. Prefer it for a Claude-only session inside the repo: nothing to set up.

Use this tool when the worktree must live under an owner-set root outside the repo, or must have its dependencies installed. It adds:
- a root outside the repo (native has no setting for it);
- the dependency install (native never installs);
- a guarded remove for item close (native only prompts on exit, and ignored files such as `.env` do not count as changes there, so they can be lost silently).

## Limits
- Only the install command above is run, with fixed arguments; on Windows it goes through a shell because package managers are `.cmd` shims, with the current-folder lookup disabled (`NoDefaultCurrentDirectoryInExePath`) so a tracked `npm.cmd` in the worktree never runs.
- A failed install or copy leaves the worktree in place and exits `1`; the tool's own line is the last one (the package manager keeps its own output above it).
- The worktree path must resolve inside the root (real paths compared); a root folder that links elsewhere is refused for `create` and `remove`.
- `.worktreeinclude` patterns that match huge folders (for example `node_modules`) copy every file one by one; list small config files instead.

Test: `node --test tools/worktree/worktree.test.mjs`.
