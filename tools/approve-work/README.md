# approve-work

Writes the approved-work list that `commit-guard` reads, so a commit made under a plan the owner approved is not reported as `unapproved-work`, and then keeps, beside an approved plan file, the record of what was approved. A plan file is also asked for the proof of the step before its approval (The rules of a plan). Node 20+, no dependencies.

```bash
node tools/approve-work/approve-work.mjs add --repo <dir> [--wsl <distro>] --plan <path or title> --quote "<owner words>" [--days n]
node tools/approve-work/approve-work.mjs remove --repo <path> --branch <name>
node tools/approve-work/approve-work.mjs list [--records [<plan>]]
```

Run `add` right after the owner approves a plan, once per repository or worktree that will take its commits, and `remove` when the branch lands or the last task on it closes. `metrics estimate --record ... --quote` runs `add` itself (`tools/metrics/README.md`), and the `task-close-check` hook names a plan recorded without it.

Another tool imports the module, which then runs no command: `add({ repo, wsl, plan, quote, days })` with the rules below (it returns the path of the record it wrote, if any), `checkWsl(dir, wsl)` for the usage rules of `--wsl` alone, and `liveEntries()`, the entries that still approve (it throws when the file cannot be read as a list).

- `add` reads the repository top and the branch from git in `<dir>`; neither is ever typed. A linked worktree is its own repository for the guard, so give the worktree folder.
- It refuses a detached HEAD and the branches `main`, `master`, `developer` and `develop` in any letter case (also written behind `heads/`), and needs a non-empty `--quote` with the owner's words; a quote that is still a placeholder, one that starts with `<` and ends with `>`, is a usage error.
- It also refuses a branch whose short name another ref shares (a tag, for example), a HEAD outside `refs/heads`, and a repository path or branch name with a control character.
- It replaces the entry of the same repository and branch and drops expired entries. An entry lasts 7 days (`--days`, 1 to 30); `add` again renews it.
- WSL: `--wsl <distro>` with the absolute Linux path in `--repo` (in Git Bash, set `MSYS_NO_PATHCONV=1`). git runs inside WSL, and the entry names the repository as `//wsl.localhost/<distro>/<Linux path>`. It approves only commits run with that same `wsl -d <distro>`.
- `remove` takes the path as `list` shows it (or the folder itself); it does not run git, so it works after the worktree is gone.

## The record of a plan

When `--plan` names a file (a relative path is read from the current folder), the entry keeps its absolute path with `/`. The entry is written first; after it `add` writes `<plan name without .md>.approval.json` beside the plan, and the command prints `record: <path>`. A title gets no record; a value that ends in `.md` and is no file is said on stderr and taken as a title; a plan with no task table is said too and gets none.

`{ plan, digest, approved, quote, gate, estimate, waves }`, and `missing` when a rule of the plan found something:

- `digest`: what `plan-lint --digest` prints (`tools/plan-lint/README.md`). `approved` and `quote`: the time and the words of this approval.
- `gate`: `{ status: PASS|FAIL, findings }`, the answer of `plan-lint --gate` with the first ten finding lines, over the repository of `--repo` (its share path for WSL), those of the live entries that name the same plan, and `KAIZEN_ROOT` when it is set. The record of a plan of several repositories may say FAIL until the last one is approved.
- `estimate`: `{ line, minutes }`: the `Estimate:` line above the first `##`, outside HTML comments (or null), and the sum of the `est <n> min` of the live rows (null when a live row has none).
- `waves`: with two or more open tasks, what `tools/waves` says can run together; else null.
- `missing`: the names of the rules of the plan that found a proof missing.

A part that fails is `{ error: "could not run: <message>" }` and the others are still written. The approval never depends on the record: unless a rule of the plan is in enforce, the entry is there first, and a record that cannot be written is one line on stderr. The records have a lock of their own in the guard home, so a slow one holds up no approval; while it is held, another record is skipped with that line. Approving the same digest again renews the words and the parts and keeps any other key of the record; another digest replaces it. The newest approval wins in both files: neither an entry nor a record replaces one with a later time.

A record is a JSON object with a `digest` of 64 hex digits, a readable `approved` date and a `plan` of the same file name (the folder may have moved). Any other file at that path is left alone, with one line on stderr.

`list --records [<plan>]` reads, for each plan file of the live entries (an entry that holds an absolute path), or only the one given, whether the record is there: `record <plan>: approved <date>`, with `, changed since` when the digest of the file differs or the file is gone, or `MISSING record of <plan>`; `no record of <plan>` says that the file there is no record of it, and counts as missing. A plan with no task table and no record has the line `no task table: <plan>` and is left out of the count; one that has a record and no table any more, or is empty now, is `changed since`. The last line is `RECORDS OK <n>` (exit 0) or `RECORDS FAIL <missing>/<n>` (exit 1); with no live entry to read it is `RECORDS FAIL no live entry names ...` (exit 1).

## The rules of a plan

`plan-rules.mjs` holds them, one entry each. They are asked of a `--plan` that is a file with a task table: a title and a note ask nothing. The plan of an item is one inside a `NNN - Name` folder of `KAIZEN_ITEMS_ROOT` or of its `items-resolved`; any other plan is a Change and is asked for `gate` only.

| Rule | Function | Asked of | The proof |
| --- | --- | --- | --- |
| `gate` | F24 | every plan | the plan gate passes (`gate` of the record) |
| `estimate` | F16 | an item plan | an `Estimate:` line and `est <n> min` in every live row (`estimate` of the record) |
| `waves` | F19 | an item plan with three or more open tasks | `tools/waves` can work them out (`waves` of the record) |
| `brief` | F21 | an item plan | an item of `## Evidence` names a path, from the plan, its parent or the item folder, of a file that is in the item; and a gap register (a table with ID, Blocks and State) or a line that starts with `Gap register: none` or `No gaps:` |
| `answers` | F22 | an item plan | before `## Log`, a line that starts with `Owner words` and holds a date, with a quote (`>`) among the next three; or an `OWNER-SAID` evidence item with a date and words in quotes |
| `judge` | F23 | an item plan of tier medium or high | a `.md` report in `audits/` of the item whose `kaizen-gate` block says `status: PASS` with the plan digest as `candidate`; or `plan judge skipped:` in the Log followed, on that line, by one of the two reasons of `method/plan-judge.md`, read by its words in any letter case: `confirmed` (every task corrects a confirmed finding), or `tier` and `low` (the risk tier of the plan is low); any other text counts as missing. The reports whose name starts with that of the plan (without `.md` and a last `-PLAN`, any letter case) are read first, then the others, each group newest first, for 5 s at most; a name only sets the order |
| `hidden-test` | F40 | an item plan, for each live high row with a command in code ticks in its Validator | the judge store has a hidden test for the item folder name and the row id, or the Detail says `hidden test: planned` or `no hidden test: <reason>` |

The tier is high when a live row is risk high; low when every Files entry of every live row is docs or config by the extension rule of `tools/risk-tier` (`none` and `item folder only` count as docs); else medium.

Modes are those of the entry `approve-work` of `guards.json`, in the home of the profile that runs the command; a rule with no mode of its own takes that of the entry, else log.

- log: nothing is printed and the approval is the usual one. Each missing rule is one `would-deny` line of the decision log (`<function> <words> (<plan file name>)`) and its name is kept in `missing` of the record, so the same digest approved again adds no line.
- enforce: each missing rule in enforce is printed with how to give its proof, its line says `deny`, neither the entry nor the record is written, and the exit is 1.

A rule that fails counts as missing, with the words `could not be read`. A `guards.json` that cannot be used, an unknown rule name in its entry, or a decision line that cannot be written is one line on stderr, and the approval goes on with every rule in log. In a test run (`KAIZEN_GUARD_TEST=1`), `KAIZEN_TEST_SKIP_RULE=<name>` takes that rule out.

## The list

`<guard home>/state/approved-work.json`: `[{ repo, branch, plan, until, quote, added }]`. The guard reads `repo`, `branch` and `until`.

The guard home is `KAIZEN_GUARD_HOME`, else `<CLAUDE_CONFIG_DIR>/kaizen`, else the guard core's default. Each profile has its own list: run the tool under the profile that commits.

Writes of the list take a lock, go to a temporary file and are renamed into place. A file that cannot be read as a list is left exactly as it is and every command exits 1: the guard blocks main-thread commits on such a file, so repair or move it by hand.

An element that cannot be read as an entry (no repository or branch, or an `until` that is not a date) is never dropped: `add` and `remove` leave the file as it is and name its position, and `list` marks it `unreadable`. A writer that stalled and lost the lock to another one writes nothing and exits 1, unless it stalls in the instant between its last lock check and the rename; a write of the list lost there can only drop an approval, never add one.

An entry never affects the `protected-branch` rule.

Exit codes: 0 done, 1 refused or failed, a rule in enforce included (the list is not written, and no record either), 2 usage. `list --records` exits 1 on `RECORDS FAIL`.

## Limits

- Two Linux folders whose names differ only by a backslash against a slash, or by a trailing space, share one entry: the guard names them the same way.

Test: `node --test --test-reporter=tap tools/approve-work/approve-work.test.mjs tools/approve-work/plan-rules.test.mjs`. They use throwaway repositories, a scratch guard home, items root and judge home, and a fake `wsl` (`KAIZEN_GUARD_WSL`, read only with `KAIZEN_GUARD_TEST=1`).
