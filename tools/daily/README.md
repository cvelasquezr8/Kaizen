# daily
Runs the scheduled jobs that are due. `checks/schedule.json` says how often each one is due, its time limit and its command; `checks/schedule.mjs` reads and writes the results and holds the due rule. No dependencies; Node 20+.

It runs from the Kaizen checkout: it needs `checks/`, which an installed copy does not have.

```
node tools/daily/daily.mjs run [--job <id>] [--home <dir>]
```
- With no `--job`, the built jobs that are due run one after another, in the order of the table.
- `--job <id>` runs that one job, due or not. An unknown id, one that waits and one that is a report are usage errors.
- `--home <dir>` replaces the user home: state and logs are under `<dir>/.claude/kaizen`.
- Exit: `0` nothing failed (nothing due, `already running` and low memory included), `1` a job failed or the runner could not do its work, `2` usage error.
- It does not start when free memory is under 2 GB (`measure` of `tools/memcheck`), and says so. When memory cannot be measured it starts nothing and exits 1.

## A job
A job is a script under `tools/daily/`, run as `node <script> <arguments of the table> --home <home>` from the checkout, with no shell. It does not write its result: it prints as its last line
```
RESULT {"status":"ok","summary":"...","named":[],"artifact":null}
```
and exits 0. `status` is `ok`, `found` (it worked and names what is wrong) or `failed`. Only these four fields are kept; nothing else the job prints is. A non-zero exit, no `RESULT` line or an invalid one is `failed` with a fixed summary. A script outside `tools/daily/`, also through a link, is not run.

The result is written after the job ended, so a job whose runner was killed leaves none and is due again. A failed job is due again after 6 hours, at most twice a day.

## Time limit
At `limitSeconds` the runner ends the whole tree of the job and waits until the process table has none of it; the result says `passed its limit of <n> s`. Only processes shown to descend from the job are ended, by parent and creation time: the job first, then each process the table shows under it, one pid at a time, again until none is left. On Windows `taskkill /T` is not used: it follows parent pids with no creation time check, and Windows reuses pids. Elsewhere the job leads a process group of its own, which is ended with it. With no process table only the job is ended.

- A grandchild whose own parent had already ended may not be found.
- A process whose creation time the system hides is never ended, unless it is the job this runner started itself.
- A job that ends within its limit keeps what it left running: nothing looks for it.
- The wait is at most 60 s. If something is still alive, the job is `failed`, no other job runs, the lock stays and names what is left, and the run exits 1.

The limit of the daily backup, 60 s, is an assumption: it was not measured. A limit is read from the table only. Every run line holds the milliseconds of each job that ran, so the numbers can be corrected.

## Lock
`<home>/.claude/kaizen/state/schedule/runner.lock`, one for the machine whatever the profile. It holds the runner (pid and start time) and, while a job runs, the job (id, pid, start time, limit). It is made with an exclusive create.

- A holder is alive when its pid exists and the start time in the process table is the recorded one (10 s of tolerance: a pid can be reused). A process table that cannot be read means alive.
- Runner alive: `already running`.
- Runner dead, job alive inside its limit: `already running`.
- Runner dead, job alive past its limit: the next runner ends the tree of the job, waits for it, and then runs.
- Both dead: the next runner takes the lock.
- A lock that cannot be understood counts as held until it is 1 minute old.

A dead lock is replaced only under the guard file `runner.lock.takeover`, after reading it again. A guard older than 30 s is one a runner left when it died, and is cleared. To unlock by hand, remove `runner.lock` when no runner or job is running.

On Windows a job ends with its runner when that one is killed. What the job had started may live on, and the next run does not look for it.

## Run line
Every run leaves one line in `<home>/.claude/kaizen/logs/runs.jsonl`, component `daily`: `ms`, `verdict` (`ok`, `failed`, `nothing-due`, `already-running`, `low-memory`, `memory-unknown`, `left-running`, `usage`, `error`) and `jobs` (`id`, `status`, `ms`). A log that cannot be written is noted on stderr and changes nothing else.

Test: `node --test tools/daily/daily.test.mjs` (starts real processes on a scratch checkout and scratch homes, and ends only those).
