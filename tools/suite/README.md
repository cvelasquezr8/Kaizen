# suite
One command runs every check and every test file of the repository. No dependencies; Node 20+.

```
node tools/suite/suite.mjs [--root <dir>] [--only <glob>] [--list] [--timeout <seconds>]
```
- Root: `--root`, else `KAIZEN_ROOT`, else the repository that holds `suite.mjs`. Every check and test file runs with the root as its folder and as `KAIZEN_ROOT`.
- What runs: first every `checks/check-*.mjs`, then every `*.test.mjs` under the root, one file at a time, each in its own process. `node_modules`, `.git` and any folder with its own `.git` entry (nested clone, worktree) are left out. Untracked test files run too.
- A test file runs under the Node test runner, as with `node --test` (`only` is ignored, `NODE_TEST_CONTEXT` is set), through `run-file.mjs`, which hands the runner the file as a path and not as a pattern: `[id].test.mjs` runs as itself. A selected file that cannot be run fails.
- A file with a failed test fails, also when it then forces exit code `0`. Limit: when the file calls `process.exit(0)` right after the failure, in a hook or in the next test, the failure never reaches the test runner and the file reads as `ok`.
- A check is `ok` (exit 0), `warn` (exit 0 with a line that starts with `WARN` or `<NAME> WARN`) or `fail` (any other exit). A check that needs an argument (`check-lessons.mjs`) is not run and counts as `warn`; the list is in `suite.mjs`.
- A test file that fails is run once more at the end. Passing then makes it `flaky`; failing again makes it a failure.
- A failed check, and each failed attempt of a test file, prints the last 40 lines of its output under its `FAIL` line, each after `  | `. A passing one prints only its line.
- `--timeout <seconds>` (default 1200) applies to each check and test file. Over it, the process tree is killed and the file counts as failed.
- An interrupt, a termination or a hangup of the runner (SIGINT, SIGTERM, SIGHUP) kills the running file's process tree; the exit is `130`. Outside Windows a hard kill of the runner (SIGKILL) cannot stop its child: the file goes on, with no lease and no time limit.
- `NODE_OPTIONS` with an option that starts with `--test` (`--test-only`, `--test-name-pattern`) changes which tests run or how they are counted: the runner names it and exits `2` without running anything.
- `--only <glob>` filters checks and test files by their path from the root: `*` and `?` stay inside one folder, `**` crosses folders (`hooks/**`, `**/week*.test.mjs`). Quote it. Repeated, it selects what any of the patterns matches. `--list` prints the selection and runs nothing.
- Summary: `checks ok n, warn n, fail n`, `files n`, `fail n` and `flaky n` with the file names, and the total time.
- Exit: `0` no check and no file failed (flakes included), `1` something failed, `2` bad arguments, a `--test` option in `NODE_OPTIONS`, or nothing matches.

## The RAM queue
Before its first test file the runner takes a ticket in the queue of `tools/memcheck/ramqueue.mjs` (6 GB, as `node --test`) and keeps that one lease for all the test files, second runs included. It waits with no limit, prints a line when the reason changes, and queues again when its ticket is pruned or its session is paused. The time limit starts after admission. A queue or measurement error runs the file anyway. Checks take no lease.

- Before each later file it measures memory and then, in one step under the queue lock and without a new turn (`keepLease`), checks the lease and gives it back when one of these fails, printing `new turn for <file>: <why>` and waiting as for the first one: the lease is still in the queue; its session is not paused; the reading covers the need, with what other jobs admitted less than 5 min ago have not allocated yet held back; no waiter of another session has been waiting for more than 60 s. A lease that goes on and is older than 60 s is renewed (it counts as admitted now), so the memory held back for it, the hold on its session and its 2 h ttl start again; a younger one is left as it is, so quick files do not restart the 20 s spacing of others at every file. A check that cannot be made runs the file under the lease already held. The lease is removed at the end of the run; a runner that dies leaves it to the queue, which drops it.
- A file costs no turn of its own, so the suite takes about as long as its files: run it in the background when that is long.
- Run it in a command of its own. A session holds one heavy lease at a time, so the suite waits (up to 15 minutes) behind another heavy command of the same session, such as `node --test` on the same line, and another heavy command of its session waits while the suite runs. A lease holds its session for 15 min from its admission or renewal: one file that runs longer than that does not hold it any more.

A linked worktree has no `checks/private-terms.local.txt` (it is not tracked), so the checks that read it fail there: copy the file or set `KAIZEN_ALLOW_NO_PRIVATE_TERMS=1`.

Test: `node --test tools/suite/suite.test.mjs` (fixture roots, their own queue and a fixed memory reading).
