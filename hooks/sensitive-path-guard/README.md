# sensitive-path-guard
PreToolUse guard for `Read`, `Write`, `Edit`, `NotebookEdit`, `Grep`, `Glob`, `Bash` and `PowerShell`. It keeps agents away from the content of sensitive paths (path-policy: `.env*` except templates, `.ssh/`, `secrets/`, `auth.json`, `credentials(.json)`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`) and from token-shaped secrets in commands. It parses and classifies; it never runs the command. The one process it starts is `git check-ignore`, for the Grep tool. It runs in log mode until the owner sets it to `enforce` in `guards.json` (see `hooks/lib/README.md`).

## Rules
Each rule name is also the name a hatch uses (`# kaizen-allow <rule>: <reason>` on the first line of a Bash or PowerShell command, main thread only). File tools have no command line, so they have no hatch. Every deny carries a `Recover:` line.

| Rule | Denies |
| --- | --- |
| `sensitive-file` | Read, Write, Edit, NotebookEdit (`file_path`, `notebook_path`) on a sensitive path; Grep whose `path`, positive `glob` or `pattern` names one; a Bash or PowerShell argument, redirect target or `@file` / `--opt=file` / `host:file` part that names one (`cat`, `type`, `Get-Content`, `cp`, `scp`, `curl -d @file`, `git show HEAD:.env`), also through `*` or `?` in the last segment |
| `sensitive-folder` | a recursive search over a folder that holds a sensitive file the call does not exclude: the Grep tool on a directory, `grep -r`, `rg`, `ag`, `ack` |
| `secret-token` | a command holding a token shape: GitHub token and fine-grained token, secret key with the `sk` prefix (20+ characters after the dash), AWS access key, Slack `xoxb-` / `xoxp-`, a private key header. The log keeps the class, never the value |
| `search-too-large` | `ask`, not deny: a folder search with more than 20000 entries that the guard cannot finish checking |
| `judge-path` | Read, Write, Edit, NotebookEdit, Grep or Glob on `~/.kaizen` or any path under it (also through a link or junction, and a Grep or recursive Glob over a parent folder), for every role except the main thread, `validator`, `finding-verifier` and `review-validator`. A `judge` rule: denies in every mode, no hatch, no allowlist |
| `judge-command` | a Bash or PowerShell command that names the store: a `.kaizen` folder in the home folder (`~`, `$HOME`, `$env:USERPROFILE`, `%USERPROFILE%`, an MSYS `/<drive>/...` path into the home folder, or a full path), `.kaizen/judge`, `.kaizen/scores` or `.kaizen/runs`, `judge.json`, `tools/judge`, the 8.3 name `KAIZEN~1`, or the `KAIZEN_JUDGE_HOME` folder (any case, `/` or `\`, also inside `bash -c`, `-Command` or `-EncodedCommand`). Same roles and same `judge` behavior |

## Behavior notes
- Listing names is allowed: Glob, `ls`, `dir`, `Get-ChildItem`, `tree`, `find`, `test`, `stat`. A `find` with `-exec`, `-execdir`, `-ok` or `-okdir` runs a command on what it finds, so its arguments are checked like any other command's.
- For `node`, `python`, `bash`, `sh`, `powershell` and a few relatives, the quoted strings inside an inline script (`node -e "...readFileSync('.env')..."`, `python -c ...`, `-Command`) are checked as paths too, as written (no glob expansion).
- A directory search walks the folder on every call, with no cache. It skips `.git` and `node_modules`, reads at most 20000 entries and does not follow links. The call's own exclusions count: a Grep `glob` (`!.env`, `*.ts`, braces, commas), `--include`, `--exclude`, `--exclude-dir`, `-g`. `Recover:` names a narrower path or the glob that would skip the first hit.
- The Grep tool runs ripgrep, which skips what `.gitignore` lists, so an ignored `credentials.json` is allowed there. Shell `grep -r` does not honor `.gitignore`, so the same folder is denied from Bash. A git failure counts as "not ignored" (deny).
- Relative paths resolve against the input's `cwd`, followed through `cd` / `Set-Location` with a literal argument.
- A Grep `pattern` only counts when it reads as a plain path (a dot or a slash, no spaces), for example `\.env`. A search for the word `credentials` is not a file name.
- Token shapes start at a word edge, so `task-force-management-system-for-big-teams`, a bare prefix and a short docs string are not flagged.
- Deliberate limits: a path built at run time by a script (`node -e "readFileSync('.' + 'env')"`) is out of reach of a lexical hook; `type` filters of Grep are ignored (they can only make the guard stricter); Write and Edit content is not scanned for tokens.
- Judge rules: the store holds answer keys a worker must not see, so these two rules never ask and never log-only. They match the text of a command, not what it opens: a path built at run time (`".ka" + "izen"`) is out of reach, which is why the store path is random and a tripwire checks every subagent run afterwards. A relative `.kaizen/overrides.md` (a project's own folder) stays readable from a command; a Read-style tool is checked as a path, so only the home `.kaizen` is denied there. `tools/judge` is denied for subagents with no exemption, because `judge.mjs` exports `storeInfo()`, which returns the store root and the markers: Kaizen's own judge tests run from the main thread. `KAIZEN_JUDGE_HOME` adds a second protected root (tests only).

## Test
`node --test hooks/sensitive-path-guard/sensitive-path-guard.test.mjs` and `node --test hooks/sensitive-path-guard/judge-isolation.test.mjs`. Fixtures are fake files in a temp folder; token fixtures are built from pieces at run time. One test creates 20001 empty files and takes about half a minute.
