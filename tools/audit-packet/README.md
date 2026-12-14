# audit-packet
Builds one markdown file per audit: the quoted specs, the captured validator output, the changed files and the diff with a few lines of context. Both auditors read it first and open another file only to prove a named suspicion, so an audit no longer pays for re-reading the repo. No dependencies; Node 20+.

```
node tools/audit-packet/audit-packet.mjs --repo <dir> --base <rev> --spec <file> [--sections S1,S3] [--run "<command>"]... --out <file> [--context <n>] [--max-bytes <n>]
```
- `--repo`, `--base`, `--spec`, `--out` are required. `--base` is the revision the work started from.
- Diff: `git diff <base> -U<context>` (default 3; working tree against base, staged and unstaged, renames and copies detected) plus every untracked file not ignored by git, shown as an all-added hunk (with git's `\ No newline at end of file` marker when it applies). Every git path is literal, so a file called `.en[v]` never matches `.env`.
- Labels for a file with no hunk: `binary: <path>` only when git says `Binary files`; `empty: <path>` for an empty new or deleted file; `mode: <path> <old> -> <new>` for a mode-only change; a pure rename shows git's rename header. A symlink or non-regular file is one line and is never followed.
- Sensitive paths (`sensitiveKind` in `hooks/lib/path-policy.mjs`: `.env*`, `.ssh`, `secrets` folders, `auth.json`, `credentials*`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`) are never read: the packet shows `skipped (sensitive): <path>`. The check uses the path relative to the repo. When either side of a rename or copy is sensitive, both are skipped with one line `skipped (sensitive): <old> -> <new>`. A `--spec` path that is sensitive (also after following links) exits 2 with `spec path is sensitive`. Limit: a renamed sensitive file git no longer matches as a rename (under 50% similarity) shows up as a delete plus a new file under its new name.
- Specs: the `## Specs` section of `--spec` verbatim, or with `--sections S1,S3` only the bullets starting `- S1 `, `- S3 ` (in the order named), each with its continuation lines up to the next `- S<digit>` bullet, the next heading or the end of the section. An id with no bullet, or a file with no `## Specs` heading, exits 2.
- `--run "<command>"` (repeatable): each command is POSIX shell, run with `bash -c` (Git Bash on Windows: the first `bash` on PATH that is not in a System32 folder, where it is the WSL launcher) with the repo as working directory, 600 s timeout, stdout and stderr merged in arrival order and decoded as UTF-8. With no bash on PATH the block says `shell not found: bash` with exit `n/a`. The packet records the exit code and duration and the output verbatim; above 20000 characters it keeps the first and last 10000 and a `... cut N chars` line between them. A failing or timed-out command never stops the packet. Give the exact commands the task's validators name, so the auditor does not need to re-run them.
- Order of the packet: `# Audit packet` header (repo, base, HEAD, UTC time, file count), `## Specs`, `## Validators`, `## Changed files`, `## Diff`.
- Size: over `--max-bytes` (default 150000) the packet is still written and stderr says `audit-packet: <n> bytes, over the <max> cap: narrow --sections or split the task`; exit 0.
- Exit: `0` written, `1` git or write error (the git message is printed), `2` usage error.
- Every line ends in CRLF, so a change that only swaps line endings is not visible in the diff; run `file` for that. The tool writes only `--out`, and leaves that file out of the diff when it lies inside the repo.
- The `--out` file can hold command output; keep it outside the worktree, like the audit diff in `method/judges.md`.

Test: `node --test tools/audit-packet/audit-packet.test.mjs` (builds throw-away git repos in the temp folder).
