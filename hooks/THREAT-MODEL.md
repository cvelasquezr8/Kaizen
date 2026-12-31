# Guard threat model

## What the guards protect against
The mistakes of a cooperative agent, written in plain command forms: a push nobody asked for, a delete that cannot be undone, a secret read into the conversation, a process killed by name. Not all of these are blocked today: see the modes and "Still to fix".

## What they do not
- A hostile command author, or a deliberately obfuscated form.
- A script or program that runs git or opens a file itself: one the agent writes and then runs, one that builds a path at run time, a git hook or remote helper that pushes (`lib/README.md`, `publish-guard/README.md`, `sensitive-path-guard/README.md`).
- Tools outside the hook matchers, such as MCP servers.
- What a hook of one project does (`project-hooks/README.md`). It is code that runs with the rights of the user, and no guard sees what it does. The control is at the moment it is added (the owner's words, the scan, the hash), not while it runs; before a run its files are only compared with what was recorded, not scanned again.

## Zero-exception rules
These are the rules that must not be passed silently. Modes are the ones `guards.default.json` ships and the guard code sets; an edited `guards.json` can differ, is kept by a reinstall and gets a new default only by editing it, and with no `guards.json` every rule not enforced in code is in log mode. A row that names no caller applies to the main thread and to subagents.

| Act | Guard and rule | Mode today |
| --- | --- | --- |
| Push | `publish-guard` `push` | enforced in config |
| Push (main thread) | `danger-guard` `push` | log |
| Force push | `publish-guard` `force-push` | enforced in config |
| Force push (main thread) | `danger-guard` `force-push` | enforced in config |
| Push or force push (subagent) | `danger-guard` `subagent-git` | log |
| Push or commit from a worker pane | `publish-guard` and `commit-guard` `worker-role` | enforced in code, no hatch |
| Reading a secret file | `sensitive-path-guard` `sensitive-file`, `sensitive-folder` | log |
| Deleting a protected branch | `danger-guard` `protected-branch-delete`. The rule reads `git branch` only. | enforced in config |
| Killing a process by name (main thread) | `danger-guard` `process-kill` | enforced in code |
| Killing a process by name (subagent) | `danger-guard` `subagent-process-kill` | enforced in code, no hatch |
| Writing the store of project hooks, scripts and skills (subagent or worker pane) | `install-gate` `project-write`. The rule reads `link`, `add` and `remove` of the project command only: a file tool or a plain `cp` on the store passes. | enforced in code, no hatch |

A rule in log mode blocks nothing today: it records a would-deny or a would-ask and the call runs. Log only among the rules above: `danger-guard` `push` and `subagent-git`, and `sensitive-path-guard` `sensitive-file` and `sensitive-folder`. The delete rules `recursive-delete` and `delete-unrecoverable` are log only too (`git-clean` is enforced in config), except a non-recursive delete of a path whose state cannot be read, which is denied in every mode, so today the guards stop neither a recursive delete nor a secret read. Four more rules are held in log mode until their false blocks are fixed: `git-add-sensitive` and `staged-sensitive` (they flag environment files a project versions on purpose), `internal-id` (it flags commits to a private notes repository, where ids are normal content) and `private-term` (it flags a project whose own subject is a listed term).

Hatches and repeats (`lib/README.md`, `lib/guard-core.mjs`):
- The main thread can pass a rule with a hatch line at the top of a command, except the rows marked "no hatch". A subagent cannot, and a file tool such as `Read` has no command line, so no hatch.
- After one caller is denied twice by the same enforced rule, its third try is denied even with a valid hatch.
- Logged would-denies also count toward the ceiling of 20 per session. Past it an enforced rule that is not critical answers `ask`, unless the repeat limit already denies. A hatch named in the next line passes this ceiling and the repeat limit.
- Of the hatches, only one that quotes the owner for `process-kill`, `git-clean`, `reset-hard`, `no-verify` or `protected-branch-delete` (`danger-guard`), or for `workflow-phrase`, `secret-token`, `diff-secret-token` or `ai-attribution` (`commit-guard`), passes both limits. An allowlist entry in `guards.json` can also pass a rule that reports what it matched, such as a plain push or a file path, and neither limit applies to it.

Policy, not yet built: on a command the parser cannot read, only the zero-exception rules fail closed; every other rule fails open and logs.

## Accepted limits
Each needs a deliberate author. The file at the end of each line is where the behavior lives or is documented. A worker pane checks every line that names git or gh, so its forms below reach them only with the name disguised too.

- An alias defined in the same command (`Set-Alias`, `New-Alias`, `Set-Item alias:`) is not followed; only a worker pane denies defining it. `lib/worker-role.mjs`
- Worker pane: an alias to a disguised name (`g''it`) defined right after `return`, `exit` or `throw`, in a hash literal given to a command, in a `foreach` list, or after a `workflow` or `configuration` block is not seen. `lib/worker-role.mjs`
- Worker pane: quotes or backslashes inside an sh word (`hash -"p"`, `declare "BASH_"CMDS[q]=`). `lib/README.md`
- Worker pane: quotes inside a PowerShell bare word (`al''ias:r`). `lib/README.md`
- Worker pane: a drive provider fed by a pipe, or a drive name joined at run time. `lib/README.md`
- Worker pane: `NewScriptBlock`, `shopt -s expand_aliases`, a copy or link of git under another name. `lib/README.md`
- A PowerShell backtick escape can hide a command: a backtick-0 after a word (``git push`0``, which PowerShell 5.1 still runs as `git push`), or a backtick in or before the program word of `wsl --exec`. No plain mistake writes one. `lib/shell-parse.mjs`
- `git @('push','origin')`, with the array written inline, is not read as a push. `publish-guard/publish-guard.mjs`
- A script that imports the module of the project command, or that writes the files of the store itself, is out of reach of `project-write` and of the command. `install-gate/README.md`

## The real boundary
Against a hostile author the guards are not a boundary. What sits outside them is listed here, and the project's own docs call neither a full security boundary: the deny rules are "not a boundary" (`../tools/install/README.md`) and the sandbox "is not a security boundary" (`../catalog/tools.md`).

- The native deny rules in `../tools/install/deny-rules.json`, written by the installer. They deny Claude's file tools, and the Bash file commands it recognizes, access to secret files by name. They do not stop a script, a wildcard or a recursive search, and they cover no push, branch delete or process kill.
- The OS sandbox, where one exists. `../method/runtime.md`: it is optional, runs on macOS, Linux and WSL2, and is not available on native Windows. It limits shell commands, not file tools, MCP servers or hooks, and most files stay readable unless denied (`../catalog/tools.md`).

## When a rule graduates
Policy, not yet practiced. Runs are in `logs/runs.jsonl`, would-denies in `logs/guards.jsonl`.

- A rule with zero false would-denies in seven days of the run log goes to enforce.
- A rule with any false would-deny goes to precision work.
- No rule stays in log mode without a date.

## Still to fix
A plain mistake can produce these, so they are not accepted limits. They are the forms on record at the time of writing, and the list is open. A worker pane still denies the ones that name `git` or `gh`.

These hide an enforced push, protected-branch delete or kill by name today: what an entry names as hidden, no guard denies. For a commit on the same line, `commit-guard` rows and a subagent's `subagent-git` would-deny can still be logged.
- sh `$'..'` quoting with an escaped apostrophe: `git commit -m $'Don\'t crash' && git branch -D main`, or `&& pkill node`. `publish-guard` denies a push or force push after such a commit message; the other guards read nothing after it. `lib/shell-parse.mjs`
- PowerShell curly quotes: `git commit -m “don't crash”; git branch -D main`. `publish-guard` denies a push or force push after such a commit message; the other guards read nothing after it. A branch name or `.env` path in curly quotes is not recognized either. `lib/shell-parse.mjs`
- A curly-quoted string with an apostrophe before a kill: `Write-Output “don't stop”; Stop-Process -Name node` gets no finding, in a worker pane too. `lib/shell-parse.mjs`
- A non-breaking space pasted between `git` and `push`: PowerShell splits there, the guard does not, and the main thread and a subagent get no finding. `lib/shell-parse.mjs`
- PowerShell text inside `( )` or `@( )` is read as words, not as a command: `(git push origin main)`, and also `(git branch -D main)`, `(Stop-Process -Name node)` and `(Get-Content .env)`. `lib/shell-parse.mjs`
- A PowerShell here-string with an apostrophe hides what follows it from the protected-branch and kill rules: `git commit -m @'`, `fix: don't crash`, `'@; git branch -D main` (three lines). `publish-guard` denies a push or force push after it when it is a commit message, given to the option or through a variable; after a here-string given to another command, such as `Write-Output`, no guard sees the push. A worker pane denies it when the line names `git` or `gh`; with `Write-Output` in place of the commit and a kill after it, a worker pane gets no finding either. `lib/shell-parse.mjs`
- `cmd //c "..."` and `cmd.exe //c "..."` from Git Bash are not unwrapped: a push, a protected-branch delete or a `taskkill` inside gets no finding, while the `/c` spelling is denied. A worker pane denies the quoted forms; unquoted `cmd //c taskkill //IM node.exe //F` gets no finding there either. `lib/shell-parse.mjs`
- `tskill node` and `Get-Process node | ForEach-Object Kill`: the kill rules do not see them, and a worker pane gets no finding either. `danger-guard/danger-guard.mjs`

Publishing not seen:
- `git subtree --prefix=<dir> push` and `git subtree -P <dir> push`. `publish-guard/publish-guard.mjs`
- `gh pr -b <text> merge 1`: an option value before the action hides the merge. `publish-guard/publish-guard.mjs`
- `winpty git push origin main` and `echo 'git push origin main' | bash`. `publish-guard/README.md`
- A push after a commit message spelled in one of the ways `publish-guard` does not read a second time, such as a cast before a here-string or a typographic message that holds a word in plain straight quotes. `publish-guard/README.md`
- `gh api` calls (`gh api -X PUT repos/o/r/pulls/1/merge`), `hub push`, `git send-email` and a saved git alias (`git p`). `publish-guard/README.md`
- `$a = @('push','origin','main'); git @a`. `publish-guard/publish-guard.mjs`
- `git submodule foreach git push` and `git lfs push`: the push rules do not see them; a worker pane denies them. `publish-guard/publish-guard.mjs`
- `Start-Process git -ArgumentList 'push','origin','main'`: the push rules do not see it, only an `unknown-command` would-ask is logged; a worker pane denies it. `publish-guard/publish-guard.mjs`

Deletes, branches and SQL not seen:
- `$x = git branch -D main` gets only `unknown-command`, in log mode. `danger-guard/danger-guard.mjs`
- `git branch -D Main` (on Windows it can name `main`) and `git branch --del main`. `danger-guard/danger-guard.mjs`
- `git reset --har` and `git clean --forc -d`. `danger-guard/danger-guard.mjs`
- `git update-ref -d refs/heads/main`: the protected-branch rule does not see it; a worker pane denies it. `danger-guard/danger-guard.mjs`
- `wsl git -C <dir> branch -D main`: only an `unknown-command` would-ask is logged, so the protected-branch rule misses it; a worker pane denies it. `lib/shell-parse.mjs`
- `find -delete`, `git rm`, `DROP` and `TRUNCATE`. `danger-guard/README.md`
- An `UPDATE` with no `WHERE` of its own, when a nested query has one, when a `--` comment sits between the alias and `SET`, or when a second aliased `UPDATE` with a `WHERE` follows with no semicolon. `danger-guard/danger-guard.mjs`

Secrets not seen:
- `Get-Content *.json` reaches `.credentials.json`: PowerShell wildcards match dot files, the guard skips them. `sensitive-path-guard/sensitive-path-guard.mjs`
- `Get-ChildItem -Recurse | Select-String password` over a folder that holds a secret file. `../tools/install/README.md`
- `git add` of a folder that holds a secret file: the `git add` gets no finding. `danger-guard/README.md`
