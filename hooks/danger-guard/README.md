# danger-guard
PreToolUse guard for `Bash` and `PowerShell` (`tool_input.command`). It parses the command with `hooks/lib/shell-parse.mjs` (so `bash -c`, `powershell -Command`, `cmd /c`, `$( )` and heredocs are read too), classifies it, and never runs it. It starts `git` (to check a delete) and, for a kill by literal PID, reads the process list once. It runs in log mode until the owner sets it to `enforce` in `guards.json` (see `hooks/lib/README.md`).

## Rules
Each rule name is also the name a hatch uses: `# kaizen-allow <rule>: <reason>` on the first line (main thread only). Every deny carries a `Recover:` line.

| Rule | Denies |
| --- | --- |
| `recursive-delete` | `rm -r`, `Remove-Item -Recurse`, `rmdir /s`, `rd /s`, `del /s` when a target is not inside the input's `scratchpad_dir` (a `..` escape, a junction out, a sibling folder with the same text prefix, a path with a variable, or no `scratchpad_dir` at all) |
| `delete-unrecoverable` | a non-recursive delete outside `scratchpad_dir` of anything that is not one named tracked file with no uncommitted changes: untracked, modified, staged, ignored, a folder, a glob, an unnamed target |
| `delete-recoverable` | not a deny: one named tracked, clean file outside `scratchpad_dir` is allowed and logged as `info` (`git checkout` brings it back) |
| `push`, `force-push` | `git push` from the main thread; a force push (`-f`, `--force`, `--force-with-lease`, `+ref`) needs its own `force-push` hatch. Both hatch reasons must quote the owner in double quotes |
| `reset-hard` | `git reset --hard` (main thread) |
| `git-clean` | `git clean` with `-f` or `--force` |
| `protected-branch-delete` | `git branch -D` (or `-d -f`) of `main`, `master`, `developer`, `develop` |
| `process-kill` | any kill whose target is not one or more literal positive PIDs: `taskkill` with `/IM`, `/T`, `/FI`, `/S` (a remote host), a non-literal `/PID` or no `/PID`; `Stop-Process` / `kill` (PowerShell) with `-Name`, `-InputObject`, a variable or a substitution; `pkill`; `killall`; sh `kill` with a substitution, a variable, `%1`, `0` or a negative target (`kill -9 -1`, `kill -- -1234`; a leading signal and `--` are not targets); `wmic process ... delete` or `call terminate` unless it is `where processid=<n>`; `Invoke-CimMethod` / `Invoke-WmiMethod` with `Terminate`; a `.Kill()` or `.Terminate()` call on an expression; a kill word inside a wrapper the parser cannot read (`xargs`, `sudo`, `nice`, `setsid`, `stdbuf`, `busybox`, `ionice`, `taskset`, `chroot`, `unbuffer`, `nohup` with options). Main thread: denied in every mode, even while the guard is in log mode; the hatch is `# kaizen-allow process-kill: "<owner words>"` and the reason must quote the owner in double quotes. One or more literal PIDs (`taskkill /PID 1234`, `Stop-Process -Id 1234,5678`, `kill -9 1234`, `kill -s KILL 1234`) stay allowed only when every PID belongs to the calling session (see Behavior notes); a PID of another session, or one that cannot be shown to be in this one, is denied with the same rule |
| `subagent-process-kill` | the same commands from a subagent: `critical`, denied in every mode with no hatch and no allowlist |
| `sql-no-where` | a `DELETE FROM` or `UPDATE ... SET` statement with no `WHERE` in any argument or heredoc |
| `no-verify` | `--no-verify` on any git command, `git commit -n` |
| `git-add-sensitive` | `git add` of a path `path-policy` marks sensitive (`.env`, `.ssh`, keys, credentials) |
| `subagent-git` | a subagent running `git commit`, `push`, `merge`, `rebase`, `tag` or `reset` (no hatch for a subagent) |
| `unknown-command` | `ask`, not deny: a wrapper the parser cannot read (`sudo`, `ssh`, `xargs`, `nice`), a command name built at run time, or nesting deeper than 4 levels |

## Behavior notes
- Relative targets are resolved against the input's `cwd`, followed through `cd` / `Set-Location` with a literal argument. After a `cd` with a variable, only absolute targets can be resolved; a relative one counts as outside the scratchpad.
- The recoverable check is `git ls-files` plus `git status --porcelain` run in the input's `cwd`. "Not a git repository" and "outside the repository" are answers (not recoverable, so deny). Any other git failure (git missing, a timeout, a missing `cwd`) is an infrastructure failure: reason on stderr, exit 1.
- Deliberate limits: `find -delete`, `git rm`, `DROP`/`TRUNCATE`, and a `git add` of a folder that holds secrets are not covered here; the commit and sensitive-path guards watch the staged result.

- Session check for a kill by literal PID (`taskkill /PID`, `kill`, `Stop-Process -Id`, `wmic process where processid=<n> delete`): the session root is the nearest ancestor of the hook process named `claude` or `claude.exe`; every target PID must be a descendant of it (subagents run in the same claude process, so they count as the session). Along each parent chain a parent must have been created no later than its child, otherwise the PID was reused and the chain is broken. Everything that cannot be shown is denied: no process table, a PID missing from it, no claude ancestor, a loop, a timeout. The deny reason says the PID belongs to another session or to the owner.
- The process list is read once per run, only when a literal-PID kill is present: on Windows one `powershell -NoProfile` call (`Get-CimInstance Win32_Process`), `wmic process get` if that fails; elsewhere `ps -A -o pid=,ppid=,lstart=,comm=`. The read has a 3.5 s budget (PowerShell 2.5 s, about 1.1-1.4 s on a normal Windows machine). The code is `hooks/lib/process-tree.mjs`.
- Environment, for tests only (like `KAIZEN_GUARD_HOME`), read only when `KAIZEN_GUARD_TEST=1` is also set: `KAIZEN_GUARD_PROCESS_TABLE=<JSON file [{pid, ppid, name, created (ISO)}]>` replaces the real process list (a missing or unreadable file counts as no table), and `KAIZEN_GUARD_SELF_PID=<pid>` replaces the pid of the hook process. Tests never read the real list and never kill anything.

## Test
`node --test hooks/danger-guard/danger-guard.test.mjs`. On Windows it also runs the real `powershell.exe -NoProfile -Command` and `cmd.exe /d /c` to print the argv of allow-corpus commands and compares it with the parser's split. Destructive corpus commands are only classified, never executed.
