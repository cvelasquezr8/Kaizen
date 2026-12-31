# daily
Runs the scheduled jobs that are due. `checks/schedule.json` says how often each one is due, its time limit and its command; `checks/schedule.mjs` reads and writes the results and holds the due rule. No dependencies; Node 20+.

Kaizen has no daily sweep. Where the machine has a daily task of Windows, outside Kaizen, that cleans the temp folder, that task does it; elsewhere the sweep by hand (`scratch-ledger sweep --apply`) does it. Processes a session recorded and left running are ended by that sweep on every machine (without `--apply` it only lists; `tools/scratch-ledger`).

It runs from the Kaizen checkout: it needs `checks/`, which an installed copy does not have. At its start it removes every variable of git from its environment (`GIT_...`, any case) but the settings (`GIT_CONFIG...`): a runner started from a git hook carries the ones of that repository, and no job may work there.

```
node tools/daily/daily.mjs run [--job <id>] [--home <dir>]
```
- With no `--job`, the built jobs that are due run one after another, in the order of the table.
- `--job <id>` runs that one job, due or not. An unknown id, one that waits and one that is a report are usage errors.
- An entry whose key is not `F<digits>`, or whose `every` is not `day`, `week` or `month`, is never run (`checks/schedule.mjs` names it `FAILED`); with `--job` it is a usage error.
- `--home <dir>` replaces the user home: state and logs are under `<dir>/.claude/kaizen`.
- Exit: `0` nothing failed (nothing due, `already running` and low memory included), `1` a job failed or the runner could not do its work, `2` usage error.
- It does not start when free memory is under 2 GB (`measure` of `tools/memcheck`), and says so. When memory cannot be measured it starts nothing and exits 1.

## A job
A job is a script under `tools/daily/`, run as `node <script> <arguments of the table> --home <home>` from the checkout, with no shell. It does not write its result: it prints as its last line
```
RESULT {"status":"ok","summary":"...","named":[],"artifact":null}
```
and exits 0. `status` is `ok`, `found` (it worked and names what is wrong: at least one name that is not blank) or `failed`. Only these four fields are kept; nothing else the job prints is. A non-zero exit, no `RESULT` line or an invalid one is `failed` with a fixed summary. A script outside `tools/daily/`, also through a link, is not run.

The result is written after the job ended, so a job whose runner was killed leaves none and is due again. A failed job is due again after 6 hours, at most twice more in the same day. Both count inside one local day: on a later day a failed result is due at once, whatever the period, so a job that failed late is tried again after midnight.

## Time limit
At `limitSeconds` the runner ends the whole tree of the job and waits until the process table has none of it; the result says `passed its limit of <n> s`. Only processes shown to descend from the job are ended, by parent and creation time: the job first, then each process the table shows under it, one pid at a time, again until none is left. What is found goes into the lock before anything is ended, and again when a later read finds more. On Windows `taskkill /T` is not used: it follows parent pids with no creation time check, and Windows reuses pids. Elsewhere the job leads a process group of its own, which is ended with it. With no process table only the job is ended.

- A grandchild whose own parent had already ended may not be found.
- A process whose creation time the system hides is never ended, unless it is the job this runner started itself. It counts as still there, so the lock stays.
- A job that ends within its limit keeps what it left running: nothing looks for it.
- The wait is at most 60 s. If something is still alive, the job is `failed`, no other job runs, the lock stays and names what is left, and the run exits 1.

The limit of the daily backup, 60 s, is an assumption: it was not measured. A limit is read from the table only. Every run line holds the milliseconds of each job that ran, so the numbers can be corrected.

## Lock
`<home>/.claude/kaizen/state/schedule/runner.lock`, one for the machine whatever the profile. It holds the runner (pid and start time) and, while a job runs, the job (id, limit, the times right before and right after it was started, pid) and what was found under it. It is made with an exclusive create. The job is written before it is started, with no pid, and again with its pid.

- The runner is alive when its pid exists and the start time in the process table is the recorded one (10 s of tolerance: a pid can be reused). A process table that cannot be read means alive.
- Runner alive: `already running`.
- Runner dead with a job: the next runner looks in the process table for what is alive of the job: the processes the lock names (the job is the one made between its two start times, 1 s on each side) and any that descend from them, also under a parent that is dead. Under a parent this run never saw alive only what was made before the limit of the job and the 60 s of the wait is taken; under one it saw, what was made before it was seen gone. A hidden creation time is no sighting. The death of the job is not enough.
  - Alive inside the limit: `already running`.
  - Alive past the limit: the next runner ends them, waits for them, and then runs.
  - Nothing alive: the next runner takes the lock.
  - No process table: `already running`.
- Runner dead, job with no pid: held until the limit of the job has passed, then free; a start more than 5 minutes ahead of the clock counts as passed. Off Windows such a job may still live after that.
- A lock that cannot be understood counts as held until it is 1 minute old.

A dead lock is replaced only under the guard file `runner.lock.takeover`, which holds who made it: the lock is read again, the guard has to be the maker's still, and the lock is read back after. A guard older than 30 s is one a runner left when it died, and is cleared. To unlock by hand, remove `runner.lock` when no runner or job is running.

When a runner is killed, what its job had started may live on: the next run looks for it as above. A process whose own parent had already ended may not be found.

What the table cannot show:
- A process number that the system gives to another program within seconds, or within the minute of the wait when the table cannot be read, can be taken for one of the job, and that program be ended.
- A number that is given again inside the tree of the job is not followed.
- A runner killed between the result of a leftover and the lock counts that failure twice.
- What was started by a process that began and ended between two reads is not found. Nor is what a process no run saw alive started after the limit of the job and the wait.

## Backup job
`backup-job.mjs` is the daily backup (`F63`). It runs `tools/engram-backup` twice: `backup` into the folder of `KAIZEN_ENGRAM_BACKUP_DIR`, then `verify` of that file in the restore folder `kaizen-daily-restore` of the temp folder. The store is `ENGRAM_DATA_DIR` when set, else `.engram` of the home.

```
node tools/daily/backup-job.mjs [--home <dir>]
node tools/daily/backup-job.mjs --check [--profiles] [--home <dir>]
```
- `ok` needs both steps and every removal. The summary has the size, how many proven backups stay and how many backups were removed.
- A run that fails says why: `the backup failed: <cause>` or `the restore proof of <backup> failed: <cause>`. The cause is a phrase of this job, chosen by how the message of the backup tool starts; only an exit number, a signal name or an error code is taken from the message. A message the job does not know gives `the backup tool ended with exit <n>` (or the signal or the error code). The words of the tool are printed nowhere, also in a run by hand: run `engram-backup.mjs` itself to read them.
- The folder must be a full path (on Windows with a drive or a share at its start) outside the store, also under another name for it (a link, a share name). With no usable folder nothing is written and nothing is removed.
- The restore folder holds a copy of the memory. It is removed before the run and after it, whether the run passed or failed. A run that is killed leaves it until the next run removes it. While the proof runs, the restored copy has the permissions of the temp folder. A link in its place is not followed: the job fails.
- The name `kaizen-daily-restore` in the temp folder belongs to this job, which removes whatever has it.
- A backup that passed gets `<backup>.proof.json` beside it, one that failed its proof `<backup>.failed.json`: who made it (`kaizen-daily`), the file name, the SHA-256 and the time. A proof that ended by itself without `VERIFY OK` is a failed one, whatever its exit. A proof that did not start, or ended by a signal, leaves no mark. On Windows a proof ended by another process looks like a failed one and is marked so.
- A proof that fails because of the machine (no Engram, a full disk) marks the backup failed too, and of the failed ones only the newest stays: the result says the cause.
- Only a file with a mark that agrees with its manifest, on a SHA-256 of 64 hexadecimal digits, is ever removed. Any other file of the folder is never touched.
- After an `ok` it keeps the newest 14 proven backups and the oldest proven one of this month and of each of the 11 before (local time of `createdAt` in the manifest), and the backup of the run. The other proven ones are removed.
- Of the failed ones only the newest stays, after a failed run too.
- A removal takes the `.db`, then its manifest, then the mark, so a run that stops half way is finished by the next one. A removal that fails makes the run `failed` and names the file.
- Move a backup, its manifest and its mark together. A mark whose `.db` is gone is taken for a removal that stopped half way, and it is removed with the manifest.
- After the proof, the backup of the run must still be among the proven ones, with its size. If it is not, the run is `failed` with `the new backup is not in the folder any more` and no proven backup is removed. When the reason is that the system does not let its mark or manifest be read, the run says `the new backup could not be read after its proof (<code>)` instead and keeps its path in the result.
- The old backups are not read again: one damaged after its proof still counts as proven.
- The limit of 60 s is an assumption, not a measure. A backup killed at the limit leaves a `.partial` file, a copy of the memory, which this job never touches because it cannot prove who made it: delete it by hand. A backup killed before its mark stays for good too.
- A run by hand takes no lock. Use `daily.mjs run --job F63` when a session may be running the job: two runs at once share the restore folder.
- `--check` prints `BACKUP DIR OK` when the folder of the environment is set, is outside the store and the restore folder, and exists or can be made. It creates nothing. With `--profiles` the value is read from the `env` block of `.claude/settings.json` and `.claude-worker/settings.json` of the home: both must name the same folder, and the line is `BACKUP DIR OK 2`. Otherwise one line per problem and exit 1. No other value of a settings file is printed.

Test: `node --test tools/daily/backup-job.test.mjs` (made-up stores, a fake engram binary and scratch homes).

## Restore drill
`restore-drill.mjs` restores the newest proven backup of the backup job into a folder of its own and reads the newest memory back with Engram. Run it by hand.

```
node tools/daily/restore-drill.mjs --backup-dir <dir> [--target <dir>] [--home <dir>]
```
- `DRILL OK <backup>: <n> observations, <n> sessions, newest #<id>` and exit 0 only when every step passed. Any other ending, a usage error too, is one `drill failed: <why>` line on stderr and exit 1.
- The restore and its proof are `engram-backup.mjs verify`: SHA-256, integrity check, counts equal to the manifest, and Engram opens the copy. A restore that fails is `the restore of <backup> failed: <cause>`, with the causes of the backup job.
- A mark or manifest that the system does not let be read fails the drill: an older backup is never drilled in its place.
- The manifest is read before the restore and again after the read-back: a SHA-256 or a count that changed in between fails the drill.
- The newest memory is the highest `id` of `observations` with no `deleted_at`, read from the backup file. Then `engram timeline <id> --before 1 --after 1 --all` runs on the restored folder only (no other `ENGRAM_*` variable, no release check). The drill needs what follows the marker of that id to start with the title of the backup and ` <<<`: white space is folded, and a title cut with `...` passes when at least 40 characters of it are there. No title or content is printed.
- The live store (`ENGRAM_DATA_DIR` when set, else `.engram` of the home) is never opened. The drill refuses a target that is it, holds it or sits in it, also through a link, and a temp folder inside it. With `--target` it also refuses a live store that is a link to a folder that does not exist.
- The default target is a new `kaizen-restore-drill-*` folder in the temp folder. It holds a copy of private memory and is removed when the drill ends, passed or failed; a removal that fails is a failed drill that names it. A drill that is killed (Ctrl-C too) leaves it: delete it by hand.
- `--target <dir>` uses your own folder, which must be inside the temp folder (the rule of `verify`) and empty or absent. It is left in place: delete it by hand.

Test: `node --test tools/daily/restore-drill.test.mjs` (made-up stores, a fake engram binary and scratch homes).

## Health jobs
`health-jobs.mjs` holds the daily doctor (`F67`) and the daily liveness check (`F68`). Each runs `checks/doctor.mjs` or `checks/liveness.mjs` of this checkout with `--home <home> --kaizen <checkout>`, saves the whole output (stdout, then stderr) and prints its result.

```
node tools/daily/health-jobs.mjs doctor|liveness [--home <dir>]
```
- The report is `doctor-<YYYY-MM-DD>.txt` or `liveness-<YYYY-MM-DD>.txt` (local day) in the state folder; a second run of a day replaces it. The last 30 of each kind stay, by the date in the name, and always the one just written; no other file is touched. It can hold paths of this machine: it is never printed, and the result holds only counts, names and the path of the report.
- Doctor: `found` names the `BROKEN` lines, without `liveness`, `start-context` and `schedule`; one of these that ends by saying its module is missing from the Kaizen clone or cannot be loaded is named too. With exit 1 and no other broken line, it names all of them. `UNKNOWN` lines are counted, not broken.
- Liveness: `found` names the broken components; dormant and unknown ones are counted only.
- `failed`, never `ok`: the check cannot start, ends by a signal or prints more than 8 MB; its output cannot be read (no item line for the doctor, no summary line for the liveness check, or an exit or a count that says otherwise); or the report cannot be saved, or the old ones cannot be listed or removed. In the last case the report was saved: the result keeps its path and the names. The job has no time limit of its own: the one of the runner applies.
- A run by hand saves the report but writes no schedule result: use `daily.mjs run --job F67` (or `F68`) for that.

Test: `node --test tools/daily/health-jobs.test.mjs` (fake checks in a scratch checkout, scratch homes).

## Rule review
`rule-review.mjs` is the monthly review of rules (`F06`): a rule of a guard that has not fired in 60 days is put to the owner, who says keep or retire. The runner runs `list`; its `found` result makes the start line print the rules after the name of the function, which asks the question.

```
node tools/daily/rule-review.mjs list [--home <dir>]
node tools/daily/rule-review.mjs answer <guard>/<rule> keep|retire --quote "<words of the owner>" [--home <dir>]
```
- Retiring a rule is never done here: it is its own task. `answer ... retire` only records the answer.
- Guards: every folder of `hooks/` whose `<name>/<name>.mjs` has a line that starts with a call to `runGuard` (`await` and spaces allowed, so a comment is none). Rules: the names in backticks in the first column of the first table of its README whose first header cell is `Rule`, written `<guard>/<rule>`. The table needs its leading pipe, and fenced lines are not read. A guard with no such table is printed as `no rule table: <guard>`, counted in the summary and asks nothing.
- History: the whole days since the first good line of `logs/guards.jsonl` of `.claude` and of `.claude-worker` of the home; the shorter of the two counts, since a rule may live in one profile only. A profile with no `kaizen` folder is not one; one with no log or an empty one has 0 days. Under 60 the list starts with `not enough history: <n> of 60 days`, asks nothing and is `ok`.
- A good line is an object with a text `guard` and `rule` and a `time` in ISO form (`2026-01-31T12:00:00.000Z`, so an impossible date is none) at most 5 minutes ahead; any verdict means the rule fired. Other lines are counted as damaged in the summary.
- Age of a rule: the committer date of the oldest version of the run of README versions that hold it, from HEAD back along the first parent, so what a merge brought in is dated at the merge. A rule that HEAD does not hold has age 0. A rule removed and put back is as old as its return.
- One line per rule, the first that fits: `retire, waits for its own task`, `not enough history` (under 60 days in its table), `fired` (a line in the last 60 days), `keep` (answered keep less than 60 days ago), else `ask`, or `not asked` while the log is too short.
- `keep` holds for 60 days; `retire` holds until the rule leaves its table. The last answer of a rule counts.
- Result: `found` with the rules to ask in `named`, else `ok`; the summary has the counts only.
- `failed`, never `ok`: a decision log, the answers file, `hooks/`, a guard script or a README cannot be read (a log or an answers file that is a link to nothing too), the answers file has a damaged line, no guard is found, git cannot answer (also after 60 s) or has lost a version, or the clone is shallow. A failure of git says what was asked (the shallow check, or the history or the versions of the README of which guard) and the exit, signal or code, never a word of git.
- `answer` writes the result of `F06` itself, worked out again, so a partial answer leaves `found` with what is left. It is worked out and written again while the answers file grew since, so answers given at once end in the result of all of them. A result left by an answer given while the monthly job runs is put right by `daily.mjs run --job F06`. Exit `0` recorded; `1` refused (a rule that is not being asked now, a review that cannot be made), or the answer or the result could not be written, or the new result is `failed`; `2` a wrong command line, a word other than `keep` or `retire`, no quote, or one with no words: without the spaces and quotation marks around it a quote needs a letter or a digit and must not be `<...>`. A refusal and a `2` write nothing.
- The answers are in `state/schedule/rule-review.jsonl` under `<home>/.claude/kaizen`, one `{ time, rule, answer, quote }` per line, appended, the quote as it was given. A line with another time form, a rule that is not `<guard>/<rule>` or a quote with no words is damaged, and is fixed by hand. The quote is printed nowhere and is in no result.

Limits that are accepted:
- The review needs the main profile (`.claude`) and its log: the state folder is under it, so in a home with the worker profile only it counts as a profile with no history and nothing is asked.
- A `retire` is judged by the dates of the commits. A rule removed and put back before the answer but received after it, or a branch older than the rule that edits the README, can keep the answer or end it.

Test: `node --test tools/daily/rule-review.test.mjs` (scratch checkouts with a git history of their own and scratch homes; the last tests run the shipped table, runner and start hook on a scratch home).

## Report results
`report-results.mjs` writes the schedule results of the weekly report (`F13`), the general report (`F14`) and the surprise audit (`F42`) when they end. `metrics.mjs week` and `surprise-audit.mjs sample` load it, from the Kaizen checkout only; the results go to the state folder of the user home. The runner starts none of the three.

Only the scheduled run writes: `week` with none of `--from`, `--to`, `--split`; `sample` with none of `--item`, `--dry-run`, `--replay`, `--date`. Every other run and command writes nothing.
- A run that ends with an error, or throws, is `failed` and the summary holds only its exit number (for the audit, an exit other than 0 and 4). The output and the exit of the command do not change. A command line of the audit that is wrong before the command is known (an unknown option, or one with its value missing) writes nothing; `week` with an unknown option is a weekly run that ended with exit 1.
- Weekly report: `ok` names the `.md` file.
- General report: a weekly run that ended with 0 also runs `factory-report` over each folder of the items root that is named `NNN - Name` and has a `STATUS.md`, with `--as-of` the end of the weekly window, `--split` its start and `--config` when given, into `GENERAL-REPORT-<date>.md` beside the weekly file. It reads the session history of the default Claude home, whatever `--claude-home` said. With no such folder, or a report that fails, `F14` is `failed`, the error goes to stderr and the exit of `week` stays 0. When the weekly run failed, `F14` is `failed` too.
- A scheduled weekly run whose week has its reports writes none, says `exists <file>` for each and ends with 0; `--again` writes both. The weekly one is there when its `.json` has the window of the week, was made at or after its end and not in the future, with the same arguments, the same notes and no source missing, and its `.md` is the text that `.json` gives; the items root and the notes file have to be readable. `F13` is then `ok` with the date of that report, not of the run. Only then is the general one looked at. It stays, and `F14` with it, when `F14` is an `ok` of that file dated from the weekly report to now, its snapshot has the same window and items and `factory-report --verify` passes on it; a run with `--claude-home` always writes it. Else it is written again, and only a written one turns a `failed` `F14` into `ok`. Any doubt writes the report. An items root that came from `KAIZEN_ITEMS_ROOT` is not compared, and a general report made alone while the default Claude home was missing stays.
- Surprise audit: `ok` for exit 0, also with nothing to sample (the summary has the number of closed tasks); `found` for exit 4, with the ids of the promises under their threshold and the path of the report. A later audit with nothing to sample is `ok` and clears an earlier `found`; the report of that one stays.
- A result that cannot be written is one line on stderr, `schedule result <id> not written: <code>`, and changes no exit. The same holds when `checks/schedule.mjs` is missing or cannot be loaded: the report is made as usual.

Test: `node --test tools/daily/report-results.test.mjs` (real commands, scratch homes and made-up items).

## Run line
Every run leaves one line in `<home>/.claude/kaizen/logs/runs.jsonl`, component `daily`: `ms`, `verdict` (`ok`, `failed`, `nothing-due`, `already-running`, `low-memory`, `memory-unknown`, `left-running`, `usage`, `error`) and `jobs` (`id`, `status`, `ms`).
- `reason`, on the line of an `error`: the error code, or `an error with no code`.
- `reason`, on each failed job: the fixed summary of the runner, with the exit code or the signal when the job ended with an error; `the result could not be written (<code>)`; or `reported by the job`. Never a word the job printed.
- `ended`: the id of a job that a dead runner left and this run ended. It gets no result.

A result of what a job left running is written once, however many later runs find it still there. A log that cannot be written is noted on stderr and changes nothing else.

Test: `node --test tools/daily/daily.test.mjs` (starts real processes on a scratch checkout and scratch homes, and ends only those).
