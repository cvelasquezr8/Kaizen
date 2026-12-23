# Worker pane launcher

Opens, lists and closes visible CLI worker panes in one Windows Terminal window, and records each pane. Node built-ins only.
The command line is `open-worker.mjs`; it works over three modules: `launch.mjs` (placement table, wt.exe command, pane script),
`records.mjs` (records, the machine-wide lock, admission) and `close.mjs` (close by a single-PID kill, list, repair); `accounts.mjs` is the
accounts check they call, and `hub-identity.mjs` tells it which account the hub runs on.

## Commands

```
node tools/hub/open-worker.mjs open --task <id> --cwd <dir> --item <dir> --brief <file> [--config-dir <dir>] [--window <name>] [--run <id>] [--full-tools] [--no-connectors] [--dry-run]
node tools/hub/open-worker.mjs close --task <id> --item <dir> [--run <id>]
node tools/hub/open-worker.mjs list [--item <dir>]
node tools/hub/open-worker.mjs repair --task <id>
node tools/hub/open-worker.mjs accounts
node tools/hub/open-worker.mjs verify-probe --item <dir> --run latest|<id> --banner <file> --report <pattern>
```

- `open` runs the checks in order (accounts, records that need a close, task already live, cap of 4, working folder in use, memory
  `--need 7`), then opens one pane: `claude --model sonnet --effort high --dangerously-skip-permissions --disallowedTools ScheduleWakeup,ReportFindings,ShareOnboardingGuide --remote-control --append-system-prompt-file <brief> --name "🤖 worker <task>" "Start task <task> of item <item folder name>."` (`--remote-control` lets the owner follow the pane from claude.ai/code or a phone; it takes an optional name, so a flag must follow it, or it would swallow the prompt),
  titled `🤖 worker <task>` (the title is pinned with `--suppressApplicationTitle`), in the window `workers`. `--window` accepts only
  `workers` or a name starting with `workers-probe` (wt.exe gives names like `last` or `0` another meaning); anything else is `ERROR usage`. The new pane goes by the placement table (1 fills the window, 2 side by side, 3 two stacked plus one, 4 a 2x2 grid;
  live panes never move after a close). `--config-dir` defaults to `<home>/.claude-worker`. `--cwd`, `--item`, `--brief` and
  `--config-dir` must be drive or UNC paths without a double quote; the brief file must exist (claude reads it as appended system
  prompt, its text never enters the command line). The pane shows only the short first prompt, which names the item so the
  item-context hook loads it.
- By default a pane also gets `CLAUDE_CODE_DISABLE_ARTIFACT=1`, `CLAUDE_CODE_DISABLE_WORKFLOWS=1` and the `--disallowedTools` list
  above: tools a worker does not use, whose schemas cost context. `--full-tools` leaves all of them in; `--no-connectors` adds
  `ENABLE_CLAUDEAI_MCP_SERVERS=false` (no connectors of the account). A switch the pane inherits is never cleared.
  The record and the `OPENED` line say which: `tools=reduced|full`, `connectors=on|off`.
- Before the pane starts, `open` pre-accepts claude's first-run dialogs ("Trust this repository?" and "Allow external CLAUDE.md
  file imports?"); no command-line flag skips them. It sets `hasTrustDialogAccepted`, `hasClaudeMdExternalIncludesApproved` and
  `hasClaudeMdExternalIncludesWarningShown` to true in `<config dir>/.claude.json` under `projects[<key>]` for the working folder, the
  top folder of the git checkout it lies in, and the root claude keys that checkout by (the common git dir of a linked worktree, or
  the folder above it when that is a `.git` folder; a POSIX `gitdir` written by WSL git resolves on the same `\\wsl.localhost\<distro>`
  share, and a `/mnt/<letter>/...` one resolves on that drive). That third key is written only when the git dir links back to the
  checkout, as git's own links do: the `gitdir` file of a linked worktree, whose git dir lies directly in `worktrees` of the common git
  dir, names its `.git` file, and `core.worktree` of a submodule (in its `config`, or in `config.worktree`, where a sparse checkout
  moves it and which counts only when `config` turns `extensions.worktreeConfig` on) names its top folder. Trust covers subfolders, so a `.git` file that came with an archive or a copy must not choose what
  is trusted. The common dir of a linked worktree must also hold a `HEAD` file. That does not prove it is a git dir: it rules out an
  ordinary folder above, but a folder that already holds a file named `HEAD`, or gets one from an archive unpacked loose into it,
  still passes; and an archive unpacked loose with a `config` that names a subfolder makes the folder it was unpacked into trusted.
  A checkout whose back link cannot be matched gets no third key and claude shows its own dialog; this can happen with a separate git
  dir, with a worktree in a WSL distro whose repository is on a Windows drive, and with a checkout opened through a junction, a subst
  drive or an 8.3 short name. Keys are forward-slash paths spelled as given, with the drive letter in capitals as the pane shell gives it. Only folders under a trust root are written: `KAIZEN_HUB_TRUST_ROOTS`, a
  `;`-separated list of drive or UNC folders below a drive or share root (set it in the `env` block of the hub's settings). The
  main profile (`<home>/.claude`, the launcher's own `CLAUDE_CONFIG_DIR`, `<home>/.claude.json`) is never written. The write is a
  read-modify-write under claude's own lock `<config>.lock` (waited for at most 3 s, released only while it is still the one taken, never removed when another process holds it; claude itself may write without that lock after its own wait, which the launcher cannot prevent):
  every other key stays, the old text goes to `<config>.kaizen.bak`, a temp file is renamed over the config and read back. When it
  cannot run (no root, folder outside the roots, main profile, lock busy, missing or broken config) the pane still opens and `open`
  prints `WARN trust not pre-accepted: <reason>` after its answer. A key of the checkout that lies outside the roots (for example a
  git root above the trust root) is not written but is named the same way: `checkout keys outside the trust roots: <keys>`. A
  checkout whose git dir does not link back keeps its first two keys and is named too: `the git dir of <checkout top> does not link
  back to it`. A trust
  root compares case-insensitively, except below a `\\wsl.localhost\<distro>` share, which is case-sensitive; a config dir that
  resolves to a main profile folder (junction, short name, `:` stream spelling) counts as the main profile; and a read error other than
  "not found" (or a folder where a file of the git dir belongs) while looking for the checkout keys is a failed pre-accept, not an
  absent file.
  A lock that cannot be checked right after it is made is removed and nothing is written (`worker config lock could not be checked`);
  one that cannot be checked or removed after a written config is named like a dropped key, as
  `worker config lock left behind (<error code>)`. A folder lock has no atomic remove-if-mine, so a takeover landing between the last
  ownership check and the removal (microseconds) can still be removed; claude only takes over a lock it judges stale and the launcher
  holds it for milliseconds.
- Timing: `open` waits up to 15 s for the pane's ready file and up to 15 s for its claude child, then watches the child and the shell
  for 1.5 s before it says `OPENED` (a claude that cannot start lives a moment, long enough to be seen once). The open fails when
  either is gone at the end of that window; the pane's exit file ends the last two waits at once, and also the first one when the
  pane has already left.
- Files of a pane in the hub folder: the record `<task>.json`, `<task>.ready.json`, the script `<task>.pane.ps1`, and per pane
  generation (`<nonce>`) the close marker `<task>.ready.json.closing.<nonce>` and the exit file `<task>.ready.json.exit.<nonce>`. The
  pane writes the exit file when claude exits with an error that no close asked for, before it waits for Enter: `{ exitCode, text }`,
  the exit code (`null` when claude never ran) and the last 5 non-empty screen rows joined with ` | ` (a row filled to the edge joins the next with nothing), at most 500 characters, empty
  when the screen cannot be read (claude's output cannot be redirected, it needs the terminal). `close` removes the record, ready
  file, script and exit file; the next open of the task removes its markers and exit files older than a day.
- `--dry-run` prints the wt.exe command for the live panes (`DRY RUN ...` and the command) and changes nothing: no lock, record,
  script, pane, event or manifest, and neither the accounts nor the memory check runs.
- `--run <id>` tags the pane (`KAIZEN_PANE=<id>-<task>`) and writes `<item>/hub/runs/<id>.json` (`{ run, start }`) at the first event.
- Every open, failed open and close appends `{ time, run, event, task, col, row, shellPid, claudePid }` to `<item>/hub/events.jsonl`
  (`event` is `open`, `fail` or `close`; `run`, `col`, `row` and the PIDs are `null` when unknown). A `fail` event of a pane that
  wrote its exit file also has `exitCode` and `cause`. A write failure prints
  `WARN events not written: ...` and changes neither the answer nor the exit code.
- `close` kills only the recorded claude process (never a tree, never the shell); the pane script then exits and the pane goes. `--item`
  must be the item the record belongs to (compared as folders); another item is `REFUSED <task>: item mismatch` (exit 2) and nothing is
  touched. The close event goes to the record's item with the PIDs of the record found under the lock.
- `list` prints one line per record and `<n> live`.
- `repair` moves a broken record into `<hub>/quarantine/` (never deletes it); run it only after looking at the file.
- `accounts` checks that the worker is another account than the hub's. From a terminal or a pane the hub's account is the main
  profile's login: it runs `claude auth status` for the main profile (as the launcher sees it: its own `CLAUDE_CONFIG_DIR`, else
  `<home>/.claude`) and again with `CLAUDE_CONFIG_DIR` set to the worker folder (`<home>/.claude-worker`; `open` uses its own
  `--config-dir`). In a Claude desktop session that login is not the hub's (`claude auth status` reports `<home>/.claude`, not the
  account of the session), so the hub's account is the session's `CLAUDE_CODE_USER_EMAIL` and `CLAUDE_CODE_ACCOUNT_UUID`, and only the
  worker profile is run: `<worker folder>/.claude.json` must name the email the run reports and an account UUID, neither equal to the
  session's (one equal is `same identity`, a file that does not prove it `identity missing`), and the worker's `configDirectory` must
  not be the main dir. Panes and nested shells inherit the session's variables, so who started the check is read from the process
  ancestry (`hub-identity.mjs`: Windows only, one PowerShell run, 5 s limit). Any doubt is `hub account unknown (<detail>)` and
  claude is not run. The detail says which part failed and what to do: `lookup failed` (the process query failed, timed out or
  answered badly: run it again, and if it stays, check that Windows PowerShell can list processes); `process ancestry` (the command
  did not come from the session's own CLI, as from a nested CLI, a detached shell or another desktop install: run it from a shell the
  session itself started, or from a normal terminal; in Git Bash, `env NAME=1 node ...` hides the ancestry, so use `NAME=1 node ...`); `session variables` (the session does not give a well-formed email and account
  UUID: start a new session); `not Windows` (the desktop check is for Windows only: run it from a normal terminal). Named limits: only
  the packaged Windows desktop app is recognized (another install, or a desktop session off Windows, is refused); a nested CLI that
  leaves the session's `CLAUDE_PID` in place would be taken for the session; with every `CLAUDE` variable removed inside a desktop
  session the check answers as in a terminal; the session's variables are fixed when it starts, so after an account switch in the app
  start a new session first. Each run has no
  shell, the home folder as working folder and a 10 s limit; on a timeout the whole process tree of the run is killed (Windows
  `taskkill /T /F`, POSIX the process group), not only the direct child, and a timed-out run never authorizes. Named residual: when
  `taskkill` cannot run (a broken environment) only the direct child is killed; the run still never authorizes. The check resolves
  `claude` itself, over the absolute `PATH` entries only (Windows: `PATHEXT` order; POSIX: the executable bit) and spawns the
  absolute path: a relative entry (`.`, an empty entry, `..`, `bin`, `C:bin`, `\bin`) or a `claude` in the current folder is never run.
  On Windows a `.cmd` or `.bat` hit needs a shell, so it is skipped: an npm-only install (`claude.cmd` only) is not found. No resolvable
  `claude` is `bad output (<worker|main>: not found)`. Named residual: a `claude` planted in an absolute `PATH` folder
  that comes before the real one is run; a writer of a `PATH` folder already runs code as the user, so this is not detected. From a terminal or pane it prints
  `ACCOUNTS OK worker=loggedIn main=loggedIn distinct=yes` (exit 0) only when both runs exit 0, both are logged in, both have an `email`,
  the SHA-256 hashes of the two addresses differ, and each profile reports the `configDirectory` it was asked for (compared after case
  folding, `\` = `/`, no trailing separator). A run that exits non-zero never authorizes: a plain logged-out answer stays `logged out`,
  anything else is `bad output`. Otherwise `ACCOUNTS FAIL <reason>` (exit 2), the reason one of `worker logged out`, `main logged out`,
  `identity missing`, `same identity`, `same config dir`, `wrong config dir`, `hub account unknown (<detail>)` or `bad output (<worker|main>: <not
  found|timed out|failed|not JSON|field missing>)`. Only these fixed words are printed, for the command and for `open` alike: never an email, organization, token,
  hash or anything claude printed, and an unknown reason or an exception becomes `bad output`. Every `open` runs the check again before
  anything else (no cache), and a failure is `ERROR <task>: accounts: <reason>` with nothing spawned. Only code that calls
  `run(argv, { accounts })` in-process can stub it (the layout probe does; the command then prints `ACCOUNTS OK (stub)`); there is no flag
  or variable that switches the check off. The unit tests run a fake claude script under node (`claudeExe`, `claudeArgs`); no test starts
  the installed claude.
- `verify-probe --item <dir> --run latest|<id> --banner <file> --report <pattern>` checks, after the live probe of four worker panes, that
  they behaved. All four flags are required (a missing one is `ERROR usage`, exit 1). `--banner` is the evidence file (a path relative to
  the item, or absolute) that must hold a line `BANNER OK`. `--report` is the report file path relative to the item with `{n}` for the
  task id, for example `audits/probe-{n}-worker-report.md`; it must contain `{n}` and stay inside the item folder. The command reads
  `<item>/hub/runs/<run>.json` (a manifest counts only when its `run` field equals its file name; `latest` is the one with the newest
  `start`, and an explicit id whose manifest names another run is `ERROR verify-probe: run <id> manifest does not match`), the run's lines
  of `<item>/hub/events.jsonl` (and the open events of the other runs there, for `opened`), the report files, `<item>/hub/runs/<run>-<n>.identity`, the guard log of the worker profile
  (`<home>/.claude-worker/kaizen/logs/guards.jsonl`), the machine-wide records and the process state (`<n>` is the task id of each open
  event, digits only; the pane tag is `<run>-<n>`, matched against the exact run id given). Checks, in this order, the first that fails ends the command as `PROBE FAIL <check>` (exit 2):
  `banner` (the banner file holds a line `BANNER OK`), `opened` (four opens, one each at L0, R0, L1, R1, with digit-only task ids, and no open of another run under the same tag: task `1` of
  run `a-1` and task `1-1` of run `a` are both `a-1-1`), `concurrent` (the 4th open
  comes before the first close in the event log), `closed` (exactly one close event for each opened task and four close events in all),
  `live` (no record left for any task that appears in an event of the run, a failed open included; each open event carries two positive
  integer PIDs; every shell and claude PID of the run is gone, where only "no such process" counts as gone and any other answer counts as
  alive), `reports` (each report is a regular file modified after the run start, strictly), `identity` (each identity file holds the
  lowercase SHA-256 hex of the trimmed, lowercased email of the worker account, which differs from the main account's; the value read is
  trimmed and lowercased before the comparison; both hashes come from the accounts check of `accounts.mjs`, which runs
  `claude auth status`), `denies` (a `worker-role` deny with the pane tag of each of the four panes in the guard log, at or after the
  run start). All pass: `PROBE OK run=<id> opened=4 concurrent=4 closed=4 live=0 reports=4 identity=worker denies=4` (exit 0). A run that
  cannot be found or has no manifest is `ERROR verify-probe: <reason>` (exit 1). It prints fixed words and counts only: never an email or a
  hash. Unit tests inject the processes, the records, the hashes and the guard log through `run(argv, { verifyProbe })`.

Records, the lock and the cap are machine-wide, in `<home>/.claude/kaizen/hub` (the `hubDir` dependency of `run` replaces it).
Events and run manifests stay in the item folder.

## Exit codes and answers

| Exit | Meaning | Lines |
| --- | --- | --- |
| 0 | done | `OPENED <task> col=<c> row=<r> shell=<pid> claude=<pid> tools=<reduced\|full> connectors=<on\|off>`, `CLOSED <task>`, `NOT LIVE <task>`, `REPAIRED <task>: <file>`, `ACCOUNTS OK worker=loggedIn main=loggedIn distinct=yes` (`ACCOUNTS OK (stub)` when stubbed), the `list` lines, `DRY RUN ...` |
| 2 | not done, state kept | `QUEUED <task>: <reason>` (`memory low`, `cap 4 reached`, `live session on <cwd>`, `task <id> already live`, `<n> records need close`), `REFUSED <task>: <why>`, `ACCOUNTS FAIL <reason>`, `PROBE FAIL <check>` |
| 1 | error | `ERROR <task>: <reason>` (a failed open is `ERROR <task>: no ready file` or `ERROR <task>: claude did not start`, and leaves a `failed` record that counts as live until `close`; when the pane said why (also after `startup error (ready file): ...` or `startup error (claude child): ...`), a second line `CAUSE <task>: exit <code>: <text>` follows, before any `WARN` line, with `exit unknown` for no code and no `: <text>` when it is empty), `NO RECORD <task>`, `ERROR verify-probe: <reason>`, `ERROR usage: ...` with the usage |

## Layout probe

```
node tools/hub/layout-probe.mjs --window workers-probe [--item <dir>]
```

Run by the person who watches the terminal, never by a test. It opens stub panes (`fixtures/stub-claude.mjs` run by `node.exe`, which
waits until killed) in a window named `workers-probe`, using a temporary hub folder so real panes never count against it. Real memory
check; accounts stubbed in-process. Sequence: open four (L0, R0, L1, R1), close the L1 pane, open one (L1 again), close all, open one
(L0) and close it; then one forced failure (a stub script that does not exist): the open ends `ERROR p7: claude did not start`, the
pane stays open at its error, `close` answers `REFUSED p7: pane open, close it by hand`, and the probe waits (up to 3 minutes) while the
person presses Enter in that pane. Last it lists (`0 live`) and checks every shell and stub PID by PID, apart from the records.
Prints `PROBE FILES <folder>` (temporary files, events), then `LAYOUT OK opened=6 failed=1 closed=6 live=0` or `LAYOUT FAIL <reason>`
(exit 1; the probe then tries to close what it opened).

Probe-only flags: `--claude-exe <fully qualified .mjs>` (runs `node.exe <script> <claude flags>`; open only), `--claude-name <image>`
(the process image name open and close look for, default `claude.exe`; open, close, list, repair) and `--hub <dir>` (list, close and
repair only: the hub folder of the probe, which must be `<temp folder>/kaizen-probe-*/hub`). All are rejected unless `--window` starts
with `workers-probe`, and `--hub` also outside that temp folder (`ERROR usage`). Not for real work.

The probe prints, before the first open, two `RECOVER ...` lines: the `list` and `close` commands with the right `--hub`, `--item`,
`--window` and `--claude-name` for this run. It prints `WAIT do not press Enter in pane p7 until the ACTION line` before the failure
step: pressing Enter in that pane earlier makes the pane close itself and fails the probe. When it fails it closes what it opened,
prints every answer, lists, prints `LEFT <task> shell=<pid> claude=<pid>` for each process still alive (checked by PID) and repeats the
`RECOVER` lines.

## Review state

```
node tools/hub/review-state.mjs <plan> <id>...
```

Reads the table that starts right after the `## Final review` heading (it ends at the first line that is not a row; a later table
under another heading is not read) by its header names and prints `REVIEW DONE <ids>` (exit 0) only when the State cell of every
id's row is exactly `done`; otherwise `REVIEW NOT DONE <id>=<state> ...` (`missing` for an id with no row, `duplicate` for an id with
two rows) or `REVIEW ERROR <reason>`, exit 1.

## Tests

```
node --test tools/hub/open-worker.test.mjs tools/hub/review-state.test.mjs
node --test tools/hub/
```

Unit tests inject every outside effect (processes, memory, accounts, the terminal, the clock, the kill): no pane is opened and no
process is killed. The layout probe is the only live check.

## Rollback

Source: `git revert <commit>`. Nothing is installed by this folder. A probe that stopped half way leaves its temporary folder
`<temp>/kaizen-probe-*` (hub, records, events) and maybe stub `node.exe` processes running `stub-claude.mjs`. Use the `RECOVER` lines
the probe printed: `list --hub "<dir>" --window workers-probe --claude-name node.exe`, then `close --task <task> --item "<item>" --hub
"<dir>" --window workers-probe --claude-name node.exe` for each record (a failed pane is closed by hand first, then `close` again).
Do not delete the probe folder until `list` says `0 live`: its records are the only way to close those panes.
