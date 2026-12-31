# approve-work

Writes the approved-work list that `commit-guard` reads, so a commit made under a plan the owner approved is not reported as `unapproved-work`, and then keeps, beside an approved plan file, the record of what was approved. A plan file is also asked for the proof of the step before its approval (The rules of a plan). Node 20+, no dependencies.

```bash
node "$HOME/.claude/kaizen/tools/approve-work/approve-work.mjs" add --repo <dir> [--wsl <distro>] [--also <dir>]... --plan <path or title> --quote "<owner words>" [--days n] [--mode single|hub-worker|hub-paralelo|hub-orquestador]
node "$HOME/.claude/kaizen/tools/approve-work/approve-work.mjs" remove --repo <path> --branch <name>
node "$HOME/.claude/kaizen/tools/approve-work/approve-work.mjs" list [--records [<plan>]]
```

Run the installed copy, as above, not the one of a checkout or a branch.

Run `add` right after the owner approves a plan, once per repository or worktree that will take its commits, and `remove` when the branch lands or the last task on it closes. `metrics estimate --record ... --quote` runs `add` itself (`tools/metrics/README.md`), and the `task-close-check` hook names a plan recorded without it.

Another tool imports the module, which then runs no command: `add({ repo, wsl, also, plan, quote, days, mode }, written)` with the rules below (it returns the path of the record it wrote, if any, and calls `written` with it before the question of a rule is printed), `checkWsl(dir, wsl)` and `checkMode(mode)` for the usage rules of `--wsl` and `--mode` alone, and `liveEntries()`, the entries that still approve (it throws when the file cannot be read as a list).

- `add` reads the repository top and the branch from git in `<dir>`; neither is ever typed. A linked worktree is its own repository for the guard, so give the worktree folder.
- It refuses a detached HEAD and the branches `main`, `master`, `developer` and `develop` in any letter case (also written behind `heads/`), and needs a non-empty `--quote` with the owner's words; a quote that is still a placeholder, one that starts with `<` and ends with `>`, is a usage error.
- It also refuses a branch whose short name another ref shares (a tag, for example), a HEAD outside `refs/heads`, and a repository path or branch name with a control character.
- It replaces the entry of the same repository and branch and drops expired entries. An entry lasts 7 days (`--days`, 1 to 30); `add` again renews it.
- WSL: `--wsl <distro>` with the absolute Linux path in `--repo` (in Git Bash, set `MSYS_NO_PATHCONV=1`). git runs inside WSL, and the entry names the repository as `//wsl.localhost/<distro>/<Linux path>`. It approves only commits run with that same `wsl -d <distro>`.
- `--also <dir>`, once for each folder: another repository that the plan cites, looked at by the plan gate only. Give it for a plan of several repositories, at the approval of each. `metrics estimate --record` does not take it yet. With `--wsl`, a Linux path in it is read by its share path, as `--repo` is. One that is no folder is one line on stderr that names it as given; the gate does not look in it and the approval goes on. With a title or a plan with no task table there is no gate, and nothing is said.
- `--mode single|hub-worker|hub-paralelo|hub-orquestador`: how the tasks of the plan are split among sessions (`skills/hub-worker/lifecycle.md`), kept in the record of the plan. Any other value, an empty one too, and a mode with a `--plan` that is no file are usage errors that write nothing.
- `remove` takes the path as `list` shows it (or the folder itself); it does not run git, so it works after the worktree is gone.

## The record of a plan

Which form `--plan` takes: an Item approves its plan file, a Change a title, and a Change opened inside a session of an item approves the plan file of that item (`method/lanes.md`). A commit of a session that named an item, under an approval that is only a title, is recorded by `commit-guard` (rule `title-approval`).

When `--plan` names a file (a relative path is read from the current folder), the entry keeps its absolute path with `/`. The entry is written first, except when a rule in enforce is asked (The rules of a plan); after it `add` writes `<plan name without .md>.approval.json` beside the plan, and the command prints `record: <path>`. A title gets no record; a value that ends in `.md` and is no file is said on stderr and taken as a title; a plan with no task table is said too and gets none.

`{ plan, digest, approved, quote, gate, estimate, waves }`, `mode` when one is kept, and `missing` when a rule of the plan found something:

- `digest`: what `plan-lint --digest` prints (`tools/plan-lint/README.md`). `approved` and `quote`: the time and the words of this approval.
- `gate`: `{ status: PASS|FAIL, findings }`, the answer of `plan-lint --gate` with the first ten finding lines, over the repository of `--repo` (its share path for WSL), the folders of `--also`, those of the live entries that name the same plan, and `KAIZEN_ROOT` when it is set. Without `--also`, the record of a plan of several repositories may say FAIL until the last one is approved.
- `estimate`: `{ line, minutes }`: the `Estimate:` line above the first `##`, outside HTML comments (or null), and the sum of the `est <n> min` of the live rows (null when a live row has none).
- `waves`: with two or more open tasks, what `tools/waves` says can run together; else null.
- `mode`: the `--mode` given. The same digest approved again without it keeps the old one, unless it is none of the four; another digest does not inherit it. Of two approvals of one digest at once, a mode that only one was given is kept.
- `missing`: the names of the rules of the plan that found a proof missing.

A part that fails is `{ error: "could not run: <message>" }` and the others are still written. The approval never depends on the record: unless a rule of the plan is in enforce, the entry is there first, and a record that cannot be written is one line on stderr. The records have a lock of their own in the guard home, so a slow one holds up no approval; while it is held, another record is skipped with that line. Approving the same digest again renews the words and the parts and keeps any other key of the record; another digest replaces it. The newest approval wins in both files: neither an entry nor a record replaces one with a later time.

A record is a JSON object with a `digest` of 64 hex digits, a readable `approved` date and a `plan` of the same file name (the folder may have moved). Any other file at that path is left alone, with one line on stderr.

`list --records [<plan>]` reads, for each plan file of the live entries (an entry that holds an absolute path), or only the one given, whether the record is there: `record <plan>: approved <date>`, with `, changed since` when the digest of the file differs or the file is gone, or `MISSING record of <plan>`; `no record of <plan>` says that the file there is no record of it, and counts as missing. A plan with no task table and no record has the line `no task table: <plan>` and is left out of the count; one that has a record and no table any more, or is empty now, is `changed since`. The last line is `RECORDS OK <n>` (exit 0) or `RECORDS FAIL <missing>/<n>` (exit 1); with no live entry to read it is `RECORDS FAIL no live entry names ...` (exit 1).

## The rules of a plan

`plan-rules.mjs` holds them, one entry each. They are asked of a `--plan` that is a file with a task table: a title and a note ask nothing. The plan of an item is one inside a `NNN - Name` folder of `KAIZEN_ITEMS_ROOT` or of its `items-resolved`; any other plan is a Change and is asked for `gate` and `mode` only.

| Rule | Function | Asked of | The proof |
| --- | --- | --- | --- |
| `gate` | F24 | every plan | the plan gate passes (`gate` of the record) |
| `estimate` | F16 | an item plan | an `Estimate:` line and `est <n> min` in every live row (`estimate` of the record) |
| `waves` | F19 | an item plan with three or more open tasks | `tools/waves` can work them out (`waves` of the record) |
| `brief` | F21 | an item plan | an item of `## Evidence` names a path, from the plan, its parent or the item folder, of a file that is in the item; and a gap register (a table with `ID`, `Blocks` and `State`) or a line that starts with `Gap register: none`, `Gaps: none` or `No gaps:` (not `none of ...`) |
| `answers` | F22 | an item plan | before `## Log`, a line that starts with `Owner`, also behind a list marker, a heading mark or bold marks, and holds a date, with words in double quotes on it or a quote line (`>`) that is not empty among the next three; or an `OWNER-SAID` evidence item with a date and words in double quotes. A short answer counts |
| `judge` | F23 | an item plan of tier medium or high | of the `.md` reports in `audits/` of the item whose `kaizen-gate` block names the plan digest as `candidate`, the newest says `status: PASS` and not `blocking: yes`; or `plan judge skipped:` in the Log section, outside comments and fences, followed, on that line, by one of the two reasons of `method/plan-judge.md`, read by its words in any letter case: `confirmed` (every task corrects a confirmed finding), or `tier` and `low` (the risk tier of the plan is low); any other text counts as missing. The reports whose name starts with that of the plan (without `.md` and a last `-PLAN`, any letter case) are read first, then the others only when none of those names the digest, each group newest first; no file is opened after 5 s, and a report read by then counts even when the read ends later |
| `hidden-test` | F40 | an item plan, for each live high row with a command in code ticks in its Validator | the judge store has a hidden test under the item folder name and the key of the row, or the Detail says `hidden test: planned` or `no hidden test: <reason>`. The key is the name of the plan without `.md` and a last `-PLAN`, then `-` and the id of the row without a mark after it (`Export-T1` for row `T1:` of `Export-Plan.md`), since plans of one item share their ids |
| `mode` | F52 | every plan with a wave of two or more tasks in `waves` of the record; a plan whose waves could not be worked out is not asked by this rule, and by `waves` only when that one asks it: an item plan with fewer than three open tasks, or a Change, keeps the error in `waves` of the record with nothing said | the `--mode` of this run, or the one the record beside the plan already keeps for this digest; a record that cannot be read is no mode |

Today every rule of this table only records: `gate`, `estimate`, `waves`, `brief`, `answers`, `judge`, `hidden-test` and `mode` only log a missing proof until `guards.json` says `enforce`.

While `mode` is missing and only records, `add` also prints its question on stdout, once, after its other lines: the tasks of the first wave that can run together, the four modes with `hub-worker` marked as recommended, and the option to add. In enforce the refusal carries the same text. The kept mode is the proof, so while a rule is in enforce the record of a plan with tasks that can run together, approved without `--mode`, is read before a refusal; that of any other plan is not.

The tier is high when a live row is risk high; low when every Files entry of every live row is docs or config by the extension rule of `tools/risk-tier` (`none` and `item folder only` count as docs; commas or semicolons, a line number and a note in parentheses as in `tools/waves`; an entry that is nothing but a note in parentheses counts as code); else medium.

Modes are those of the entry `approve-work` of `guards.json`, in the home of the profile that runs the command; a rule with no mode of its own takes that of the entry, else log.

- log: nothing is printed, the question of `mode` aside, and the approval is the usual one. Each missing rule is one `would-deny` line of the decision log (`<function> <words> (<item number> <plan file name> <first 12 of the digest>)`, never a path) and its name is kept in `missing` of the record.
- enforce: each missing rule in enforce is printed with how to give its proof, its line says `deny`, neither the entry nor the record is written, and the exit is 1, also when its line cannot be written.
- One line for each profile, rule and digest, refused or approved: the decision log of the profile is read before a line is added, so a digest logged as `would-deny` gets no `deny` line later. Two runs at the same moment can still write one each.

A rule that fails counts as missing, with the words `could not be read` and, when the error has a code, that code in parentheses. A `guards.json` that cannot be used, or an unknown rule name in its entry, is one line on stderr and every rule only records. A decision line that cannot be written is one line on stderr too and changes nothing else. In a test run (`KAIZEN_GUARD_TEST=1`), `KAIZEN_TEST_SKIP_RULE=<name>` takes that rule out.

## The list

`<guard home>/state/approved-work.json`: `[{ repo, branch, plan, until, quote, added }]`. The guard reads `repo`, `branch` and `until`.

The guard home is `KAIZEN_GUARD_HOME`, else `<CLAUDE_CONFIG_DIR>/kaizen`, else the guard core's default. Each profile has its own list: run the tool under the profile that commits.

Writes of the list take a lock, go to a temporary file and are renamed into place. A file that cannot be read as a list is left exactly as it is and every command exits 1: the guard blocks main-thread commits on such a file, so repair or move it by hand.

An element that cannot be read as an entry (no repository or branch, or an `until` that is not a date) is never dropped: `add` and `remove` leave the file as it is and name its position, and `list` marks it `unreadable`. A writer that stalled and lost the lock to another one writes nothing and exits 1, unless it stalls in the instant between its last lock check and the rename; a write of the list lost there can only drop an approval, never add one.

An entry never affects the `protected-branch` rule.

Exit codes: 0 done, 1 refused or failed, a rule in enforce included (the list is not written, and no record either), 2 usage. `list --records` exits 1 on `RECORDS FAIL`.

## Limits

- Two Linux folders whose names differ only by a backslash against a slash, or by a trailing space, share one entry: the guard names them the same way.
- A link inside an item is followed, also out of it: a file behind it counts for `brief`.
- A plan may cite itself in its evidence, and counts then as a file of the item.
- A plan that cannot be read has no digest, so its lines are written again at each try.
- A plan reached by another path (a junction, `//wsl$/` for `//wsl.localhost/`), or run with no `KAIZEN_ITEMS_ROOT`, is taken for a Change with nothing said, so only `gate` and `mode` are asked.
- The plan gate looks at any path the plan names, also one outside the repositories or on another host.
- `hidden-test`: an item whose folder name holds an accented letter cannot be asked of the judge store, so the rule counts as missing; the Detail can then say why there is no test. The same holds for a plan whose file name holds an accent, a bracket or a plus sign.
- `hidden-test`: any text in code ticks in a Validator is taken for a command, and `hidden test: planned` counts also when the words around it deny it.

Test: `node --test --test-reporter=tap tools/approve-work/approve-work.test.mjs tools/approve-work/plan-rules.test.mjs`. They use throwaway repositories, a scratch guard home, items root and judge home, and a fake `wsl` (`KAIZEN_GUARD_WSL`, read only with `KAIZEN_GUARD_TEST=1`).
