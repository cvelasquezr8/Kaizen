# memcheck
Checks free memory before heavy work (test suites, builds, subagent launches) and can kill orphan processes. No dependencies; Node 20+.

```
node tools/memcheck/memcheck.mjs [--need <GB>] [--kill-orphans]
```
- `--need <GB>`: memory the next task needs. Default 6 (one test run with a 4 GB heap plus margin). `0` always passes.
- `--kill-orphans`: kill the orphan candidates, wait, and measure again.
- Exit: `0` OK, `2` LOW (also after cleanup), `1` bad argument or measurement error.
- Windows measures free commit (the limit that ran out in a crash), macOS measures available RAM. On Windows it runs `powershell.exe` from PATH, or `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` when PATH has none.
- Measurement error: every measurement command has a 10 s timeout (less when a caller passes a total budget to `measure` or `killOrphans`, which then fail with "out of time" or stop), and a reading is rejected unless total memory is a positive number, free memory is between 0 and the total, and the process list is an array. A wrong reading never turns into an OK or LOW verdict.
- Orphan candidate: a node, jest, tsc, npm or npx process whose parent no longer exists. Nothing else is ever killed; other heavy processes are only listed.
- `KAIZEN_MEMCHECK_DRY=1`: list orphans but never kill (used by the tests).

The module also exports `measure(needGb)` (returns `{ ok, freeGb, totalGb, orphans, top, ... }` or throws a measurement error) and `killOrphans(orphans)`; the `memcheck-hook` hook calls them.

Test: `node --test tools/memcheck/memcheck.test.mjs` (runs real measurements, kills nothing).
