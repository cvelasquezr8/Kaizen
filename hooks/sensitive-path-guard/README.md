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

## Behavior notes
- Listing names is allowed: Glob, `ls`, `dir`, `Get-ChildItem`, `tree`, `find`, `test`, `stat`. A `find` with `-exec`, `-execdir`, `-ok` or `-okdir` runs a command on what it finds, so its arguments are checked like any other command's.
- For `node`, `python`, `bash`, `sh`, `powershell` and a few relatives, the quoted strings inside an inline script (`node -e "...readFileSync('.env')..."`, `python -c ...`, `-Command`) are checked as paths too, as written (no glob expansion).
- A directory search walks the folder on every call, with no cache. It skips `.git` and `node_modules`, reads at most 20000 entries and does not follow links. The call's own exclusions count: a Grep `glob` (`!.env`, `*.ts`, braces, commas), `--include`, `--exclude`, `--exclude-dir`, `-g`. `Recover:` names a narrower path or the glob that would skip the first hit.
- The Grep tool runs ripgrep, which skips what `.gitignore` lists, so an ignored `credentials.json` is allowed there. Shell `grep -r` does not honor `.gitignore`, so the same folder is denied from Bash. A git failure counts as "not ignored" (deny).
- Relative paths resolve against the input's `cwd`, followed through `cd` / `Set-Location` with a literal argument.
- A Grep `pattern` only counts when it reads as a plain path (a dot or a slash, no spaces), for example `\.env`. A search for the word `credentials` is not a file name.
- Token shapes start at a word edge, so `task-force-management-system-for-big-teams`, a bare prefix and a short docs string are not flagged.
- Deliberate limits: a path built at run time by a script (`node -e "readFileSync('.' + 'env')"`) is out of reach of a lexical hook; `type` filters of Grep are ignored (they can only make the guard stricter); Write and Edit content is not scanned for tokens.

## Test
`node --test hooks/sensitive-path-guard/sensitive-path-guard.test.mjs`. Fixtures are fake files in a temp folder; token fixtures are built from pieces at run time. One test creates 20001 empty files and takes about half a minute.
