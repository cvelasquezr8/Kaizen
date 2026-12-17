# commit-guard
PreToolUse guard for `Bash` and `PowerShell`. It looks at every `git commit` in the command (also inside `bash -c`, `powershell -Command`, `$( )`, after `cd`, with `git -C <dir>`, `git -c k=v`, or a `GIT_DIR=` / `GIT_INDEX_FILE=` prefix) and checks the message, the lines the commit adds, the staged file names, the branch and the approval. It parses and classifies; it never runs the commit. The one process it starts is `git`. It runs in log mode until the owner sets it to `enforce` in `guards.json` (see `hooks/lib/README.md`).

## Rules
Each rule name is also the name a hatch uses (`# kaizen-allow <rule>: <reason>` on the first line, main thread only). Every deny carries a `Recover:` line. The log keeps the rule and the token class, never the message, a matched term or a path.

| Rule | Denies |
| --- | --- |
| `commit-format` | a first line that is not `type(scope)!: subject` with type `feat fix docs style refactor perf test build ci chore revert` |
| `ai-attribution` | `Co-Authored-By`, "Generated with / by" (not mid-line before a known build tool such as `protoc` or `tsc` when nothing else follows the tool in its sentence; a line that starts with it, any other name such as Claude, or a second name after the tool (`protoc and ChatGPT`) is flagged), an AI attribution line (created, written or assisted by an AI tool), the robot emoji, the vendor no-reply address |
| `internal-id` | in the message: `NNN - Name` (an item folder name: three digits, a dash, a capital letter), `B5-T1` style ids, a private workspace path, a handshake folder name |
| `workflow-phrase` | "hub decision", "as agreed" |
| `private-term` | any term of `private-terms.txt` (one per line, `#` comments, case-insensitive, substring) |
| `secret-token` | a token shape in the message, wherever it comes from (`-m`, `-F`, a heredoc, `--trailer`, a reused commit); the class is logged |
| `diff-internal-id` | `B5-T1` style ids and private paths on a line the commit adds (not `NNN - Name`: `404 - used` is arithmetic) |
| `diff-secret-token` | a token shape on a line the commit adds (the class is logged) |
| `staged-sensitive` | a sensitive file name (path-policy) among the files the commit includes; templates such as `.env.example` pass and so do deletions |
| `protected-branch` | a commit on `main`, `master`, `developer` or `develop` |
| `unapproved-work` | main thread only: the repository or branch is not in `approved-work.json`, the entry expired, the file is missing, or HEAD is detached. The hatch reason must quote the owner in double quotes |
| `unreadable-message` | `ask`, not deny: the message comes from `$(command)`, a variable, `-F -` without a heredoc, or a file that cannot be read. A single-quoted message is plain text (`-m 'fix: quote `npm ci` in docs'`), so it is read |
| `missing-folder` | `ask`, not deny: a `cd` target or `-C` folder of the command does not exist yet (`cd new && git init && git commit`), so there is no repository to inspect. The reason names the kind (`cd target` or `-C folder`), never the path. An existing folder that is not a repository is still an infrastructure failure |
| `private-terms-missing` | not a deny: logged as `info` once per guard home when `private-terms.txt` does not exist, and the private-term check is skipped |

## Where the text comes from
- The message is every `-m` / `--message` (joined as paragraphs), `-F <file>` (relative to the command's folder) or `-F -` with a heredoc, `$(cat <<'EOF' ... EOF)` inside `-m`, `--trailer` lines, and the reused message of `-C`, `-c`, `--reuse-message`, `--reedit-message` and `--amend --no-edit` (read with `git log -1`). A commit with no message source (an editor) has nothing to check. `--fixup` and `--squash` skip the header check.
- The added lines are the `+` lines of `git diff --cached -U0`, plus `git diff -U0` of tracked files with `-a` / `--all`, or of the named paths (`git commit <path>`). The repo is the one the command targets: `-C`, `cd`, `--git-dir`, `--work-tree` (`=` and space forms) and the `GIT_*` prefixes are followed, and every git call the guard makes gets them.
- Cost: one `git rev-parse` (root and branch) plus one `git diff` per scope (the index; the working tree too with `-a` or a path), so 2 or 3 git processes per commit, plus one `git log` per reused message. This keeps a run well inside the 14 s budget on a busy machine.
- `approved-work.json` (`[{ "repo": "<absolute path>", "branch": "<name>", "plan": "<path>", "until": "<date>" }]`) and `private-terms.txt` live in the guard home (`~/.claude/kaizen/state/approved-work.json` and `~/.claude/kaizen/private-terms.txt`). `until` is a date (valid through that day) or a full timestamp.

## Behavior notes
- Any git failure (git missing, a timeout, not a repository, a bad folder; a `cd` or `-C` folder that does not exist yet is the `missing-folder` ask instead) and an unreadable `approved-work.json` are infrastructure failures: reason on stderr, exit 1. Register the guard with `onFailure: "block"` so that blocks the commit.
- The findings of `protected-branch`, `unapproved-work`, `internal-id` and `diff-internal-id` carry the repository top folder as their allowlist `subject` (never logged), so an allowlist entry can match one repository; no other rule has a subject. When two commits of one command raise the same rule, the subject is kept only if both name the same repository.
- The `subject` is set only when the commit runs in the main thread and its folder is certain (`certainCommitDir` in `hooks/lib/scratch.mjs`): the line starts with a `cd` to a plain absolute folder that exists, nothing before the commit moves the folder or changes the shell state, `git` has no `-c`, `--git-dir` or `--work-tree`, the text holds no `GIT_` variable, no command up to the commit has a `VAR=` prefix or a redirect (a failed redirect stops a `cd`), and no word before git holds an escape, a quote, `$` or a backtick (`-C` is followed when its folder exists). Otherwise, and always in a subagent, there is no subject, so no allowlist entry can match; the hook input `cwd` is never used.
- Subagents are not asked for approval here (`danger-guard` denies their commits); their messages and added lines are still checked.
- Deliberate limits: a message built by a script or a PowerShell here-string is unreadable (`ask`); a bare `S3` or `L2` (an AWS service, a cache level) is not an id for this guard; `git commit` run through an alias is not seen.

## Test
`node --test hooks/commit-guard/commit-guard.test.mjs`. Every test uses temp git repos, a temp guard home (`KAIZEN_GUARD_HOME`) and fake files; strings the guard looks for are built from pieces at run time.
