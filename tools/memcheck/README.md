# memcheck
Checks free memory before heavy work (test suites, builds, subagent launches), lists orphan processes, and kills only the ones you name after revalidating them. No dependencies; Node 20+.

```
node tools/memcheck/memcheck.mjs [--need <GB>] [--kill <pid>,<pid>]
```
- `--need <GB>`: memory the next task needs. Default 6 (one test run with a 4 GB heap plus margin). `0` always passes.
- `--kill <pid>,<pid>`: kill the listed orphans, and only those. It does not measure memory. A PID is killed only when it is in the last listing and, read again at kill time, it still has a dead parent, the same name and the same start time as in the listing. A reused PID (same number, new start time), a process with a live parent, an unknown start time or a PID missing from the listing is refused and reported. Windows uses `taskkill /F /PID <pid>` (never `/T`, never an image name); macOS and Linux send SIGKILL to that one PID. Exit `0` when every PID was killed, `1` when any was refused.
- Exit: `0` OK, `2` LOW, `1` bad argument or measurement error.
- Windows measures free commit (the limit that ran out in a crash), macOS and Linux measure available RAM (Linux: `MemAvailable` from `/proc/meminfo`). On macOS and Linux an orphan is a process whose parent is pid 1; a child kept by a subreaper is never listed. On Windows it runs `powershell.exe` from PATH, or `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` when PATH has none.
- Measurement error: every measurement command has a 10 s timeout (less when a caller passes a total budget to `measure` or `killListed`, which then fail with "out of time" or stop), and a reading is rejected unless total memory is a positive number, free memory is between 0 and the total, and the process list is an array. A wrong reading never turns into an OK or LOW verdict.
- Orphan candidate: a node, jest, tsc, npm or npx process whose parent no longer exists. Kaizen does not start those processes, so it cannot know whose they are: a listing never kills. Nothing else is ever killed; other heavy processes are only listed.
- Listing: every run without `--kill` saves the candidates (PID, name, MB, start time; never a command line) in `<guard home>/state/memcheck-listing.json`, replacing the previous one. The output shows PID, name and MB only, never a command line. The guard home is `~/.claude/kaizen` (or the install folder; `KAIZEN_GUARD_HOME` replaces it, for tests). The kill revalidates right before each kill; a process can still change in the milliseconds between that check and the kill.
- `KAIZEN_MEMCHECK_DRY=1`: `--kill` says what it would kill but never kills (used by the tests).

## RAM queue (`ramqueue.mjs`)
Heavy work waits its turn in a machine-wide FIFO queue shared by every Claude session on this machine; the `memcheck-hook` and `memcheck-release` hooks use it. The queue is in `<guard home>/ramqueue`: one JSON file per ticket (id, session, cwd, toolUseId, tool, command (only the matched keyword such as `npm test`, never the command line), needGb, ownerPid, hookPid, background, enqueuedAt, heartbeatAt, admittedAt, ttlMs) and `meta.json` with the time of the last admission. Every change runs under an exclusive lock file (`queue.lock`, stale after 10 s).
```
node tools/memcheck/ramqueue.mjs --status [--json]
```
- `--status`: the leases held and the waiters in order, one line each (position, session, folder, tool and command, GB, age). `--json` prints the same for machines. Tickets that are expired are left out.
- Admission: only the oldest waiting ticket is admitted, when free memory (the `measure` reading above) covers its need and at least 20 s passed since the latest admission of any ticket. Only that head-of-line waiter measures; the others re-read the queue about every 5 s.
- Release: by `tool_use_id`. A subagent (`Agent`, `Task`) ticket is removed at admission and holds no lease; a foreground `Bash` or `PowerShell` ticket stays until the release hook; a background ticket stays until its owner dies or its ttl runs out.
- Owner: the nearest ancestor of the hook process named `claude` or `claude.exe`, found from the process list of `takeSnapshot`; null when there is none.
- Expiry, pruned on every operation: the owner is gone; a waiting ticket's hook process is gone or its heartbeat (refreshed at every poll) is older than max(30 s, 6 poll intervals); the ticket is older than its ttl (waiting 15 min, background lease 30 min, foreground lease 2 h); or a time stored in it (or in `meta.json`) is in the future. A damaged file, a ttl over 2 h or a waiter without an integer `hookPid` is removed; a file that cannot be read (busy) is kept. A lock older than 10 s is stale and is broken under a second lock file, `queue.lock.break` (taken the same way): if that is already taken nobody breaks and the caller keeps waiting; with it held, the lock is read again and removed only if it is still the same stale file (content and time). No path ever renames over or restores a lock, and a release removes the lock only when it holds the releasing process's own token. A breaker older than 10 s is removed with a plain unlink (two crashes in a row inside that window are not covered). A failed write of the lock token removes the lock.
- Fails open for its callers: a queue error never blocks work. A damaged ticket file is removed.
- Exports for the hooks and tests: `enqueue`, `tryAdmit`, `release`, `remove`, `view`, `admission`, `expiryOf`, `ownerPidOf`, `findOwnerPid`, `withLock`, `formatStatus`, `statusJson`. Test-only environment (read only when `KAIZEN_GUARD_TEST=1`, ignored otherwise): `KAIZEN_MEMCHECK_DEADLINE_MS`, `KAIZEN_RAMQUEUE_GRACE_MS`, `KAIZEN_RAMQUEUE_POLL_MS`, `KAIZEN_RAMQUEUE_OWNER_PID`, `KAIZEN_MEMCHECK_FAKE_FREE_GB`, `KAIZEN_MEMCHECK_FAKE_FREE_FILE`.

The module also exports `measure(needGb)` (returns `{ ok, freeGb, totalGb, orphans, top, ... }` or throws a measurement error) and `recordListing(orphans)` (the `memcheck-hook` hook calls these two), and `killListed(pids)`.

Test: `node --test tools/memcheck/memcheck.test.mjs tools/memcheck/ramqueue.test.mjs` (the first runs real measurements and kills nothing; the second uses injected clocks and readings).
