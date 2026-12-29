# quota-guard
PreToolUse guard for the agent launch tools (`Agent`, `Task`). It stops new workers when the account is close to its limit, so what is left goes to closing the work and writing the handoff.

## What it reads
The usage file of the running profile, `<config folder>/kaizen/state/usage-claude.json` (`CLAUDE_CONFIG_DIR`, else `~/.claude`), which `tools/usage` writes. It reads nothing else and writes only the guard log and state.

A reading counts when `usedPercent` is a number, it was read at most 15 minutes ago and not in the future, and its reset time is not past. A reset time that is null or unreadable is not past.

## Rule
One rule, `quota-stop`.

| Readings | Answer |
| --- | --- |
| 5-hour at 90% or more, or weekly at 96% or more, in a reading that counts | deny: the window, the percent, the reset time (or that it is unknown), launch no more workers and write the handoff |
| No limit reached and a reading missing or old | the launch goes on, one `info` row, and one line of `additionalContext` that names the window, how old it is and how to record a reading |
| The 5-hour window is null beside a weekly reading that counts and is under its limit | silent: the account has no 5-hour window open |
| Every reading counts and is under its limit | silent |

No usage file, one that is not JSON or one of another form counts as missing readings. Any other failure of the hook (a crash, the 15 s hook timeout, a file that cannot be read, a broken `guards.json`, a log that cannot be written) lets the launch go on.

## Mode
Log mode: a launch over a limit is logged as `would-deny` and goes on. To stop it, set the rule to `enforce` in `guards.json`:

```json
{ "guards": { "quota-guard": { "mode": "log", "rules": { "quota-stop": "enforce" } } } }
```

There is no hatch: an agent launch has no command line to hold one.

## Known limits
- A session the app opens is not an agent launch, so it is not stopped.
- A profile whose readings nobody records is never stopped: it only gets the note. The desktop app runs no status line, so there the figures are recorded by hand.
- One failure of the guard core still answers deny, also in log mode: the state lock held for 3 s while a limit is reached. Running out of time does not: the budget of this guard (20 s) is longer than its hook timeout.
- In enforce mode, the third stopped launch of one caller in a session is answered with the retry cap line of the guard core; the window, the percent, the reset time and the handoff stay in its `Recover:` line. A session that already has 20 denies from any guard is asked instead of denied, and that question names no window.

## Test
`node --test hooks/quota-guard/quota-guard.test.mjs`. It spawns the hook with a fixed clock, a temporary guard home and a temporary config folder.
