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

The module also exports `measure(needGb)` (returns `{ ok, freeGb, totalGb, orphans, top, ... }` or throws a measurement error) and `recordListing(orphans)` (the `memcheck-hook` hook calls these two), and `killListed(pids)`.

Test: `node --test tools/memcheck/memcheck.test.mjs` (runs real measurements, kills nothing).
