# publish-guard
PreToolUse guard for `Bash` and `PowerShell` (`tool_input.command`). What gets published, and which pull request is opened or merged, is the owner's decision, so an agent never does it on its own: it asks. The guard parses the command with `hooks/lib/shell-parse.mjs` (so `env`, `bash -c`, `powershell -Command`, `$( )`, a folder or `.exe` in the name and `git -C d -c k=v` are read too) and never runs it.

## Rules
Seven rules, none `critical`, so the mode in `guards.json` applies (`hooks/guards.default.json` ships `publish-guard` in `enforce`; without a `guards.json` entry a guard runs in `log` and only records a would-deny). Each reason is fixed text (never the command).

| Rule | Denied | Allowed |
| --- | --- | --- |
| `push` | any `git push` without a force flag; `git subtree push`; any use of `git -c alias.<x>=<value naming push> ...`; `git -C d -c k=v push`, `--config-env` and `--attr-source` before `push`; behind `env`, `VAR=x`, `bash -c`, `$( )`, `powershell -Command`; with a full path or `git.exe`; `--help` too | `git status`, `commit`, `fetch`, `pull`, `remote`, `log`, `config alias.p push`, `git help push`, `git subtree split` |
| `force-push` | a push with `-f` (alone or bundled, as in `-fu`), `--force`, `--force-with-lease`, `--force-if-includes` or a `+refspec`. It hits `force-push` only, never `push` | the same as `push` |
| `pr-create` | `gh pr create` and its alias `gh pr new`, with `-R x` or `--repo x` before or after `pr` | `gh pr view`, `list`, `checkout`, `diff`, `status`, `gh issue create`, `gh help pr create` |
| `pr-merge` | `gh pr merge` | the same read-only `gh` commands |
| `release-create` | `gh release create` | `gh release list`, `view` |
| `repo-push` | `gh repo create ... --push` and `gh repo sync` | `gh repo view`, `gh repo create` without `--push` |
| `unreadable` | (1) a `git` or `gh` whose subcommand word is not plain text the shell runs as it stands: `git $'push'`, `git $"push"`, `git $sub`, `gh pr $action`, and in PowerShell `git ('push')`, `gh ('pr') ('create')`; (2) a command the parser cannot read (`env --`, `sudo`, `ssh`, `xargs`, a name built at run time) whose own words run `git` followed later by `push`, `gh` followed by `pr create`, `pr new`, `pr merge`, `release create`, `repo sync` or `repo create --push`, or `xargs` handing on `git` or `gh` | the same commands with plain words; variables and substitutions in arguments, as in `git commit -m "$(date)"` or `gh api repos/$OWNER/x`; the text of other commands, as in `sudo ls; echo "git push"`, `timeout 60 npm test && git stash push -m wip` or `sudo ls .git/hooks/pre-push` |

## Hatch
Each rule has `hatchValid: ownerQuote`: the main thread may start the command with the first line `# kaizen-allow <rule>: "<the owner's words>"`, and the owner's words must be in quotes (straight or curly). `force-push` is stricter: the quoted words must also say force (`force`, `forced`, `forzar`: the text has `forc` or `forz`), so `"si, sube"` does not unlock a force push and `"si, haz force push"` does. A reason without a quote, a hatch for another rule (a `push` hatch on a force push too), and any hatch from a subagent (`agent_id` set, whatever its `agent_type`) leave the deny in place. The `Recover:` line tells the main thread to ask the owner and a subagent to ask the orchestrator.

The `push` and `force-push` rules have the same names as the rules of `danger-guard`, so one hatch line covers both guards (for `force-push` the quoted words must say force for `publish-guard`). The retry count of the core is kept per guard, so a deny of one guard never uses up the allowance of the other.

## Behavior notes
- The retry cap of the core applies in `enforce` mode: the same caller hitting the same rule three times in a session is denied even with a hatch, and a session with 20 denies gets `ask` for every flagged call.
- shortcut: `--help` is not treated as safe (an option value could be spelled `--help`), so `gh pr create --help` and `git push --help` are denied; use `gh help pr create` to read the flags. Upgrade if agents need the `--help` form.

## Known limits
- Not seen: a persistent git alias (`git config alias.p push`, then `git p`; only a `-c alias.<x>=...` on the same command is seen), `gh api` (a raw `POST /repos/.../pulls`), the `hub` CLI, a `git remote` helper or hook that pushes, `git send-email`, any tool outside Bash and PowerShell (an MCP GitHub server), a wrapper the parser passes through (`nice`, `setsid`, `winpty`), and `echo 'git push' | bash`.
- A command the parser cannot read is checked on its own words only (`ssh host "echo git push"` is denied, because the guard cannot tell text from a command there); one built at run time that never spells the command is not seen.

## Test
`node --test hooks/publish-guard/publish-guard.test.mjs`. It spawns the guard with a temporary `KAIZEN_GUARD_HOME` and covers the deny and allow corpora (Bash and PowerShell), log mode versus `enforce`, the hatch (quoted, unquoted, another rule, from a subagent), the fixed reason and the forced-failure case.
