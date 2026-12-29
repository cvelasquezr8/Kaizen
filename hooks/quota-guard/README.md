# quota-guard
PreToolUse guard for the agent launch tools (`Agent`, `Task`). It stops new workers when the account is close to its limit, so what is left goes to closing the work and writing the handoff. It also records a launch that lacks the proof of the step before it (Rules of a launch).

## What it reads
The usage file of the running profile, `<config folder>/kaizen/state/usage-claude.json` (`CLAUDE_CONFIG_DIR`, else `~/.claude`), which `tools/usage` writes. The quota rule reads nothing else. The rules of a launch read the call and files of its item (below). The guard writes only the guard log and state.

A reading counts when `usedPercent` is a number, it was read at most 15 minutes ago and not in the future, and its reset time is not past. A reset time that is null or unreadable is not past.

## Quota rule
`quota-stop`.

| Readings | Answer |
| --- | --- |
| 5-hour at 90% or more, or weekly at 96% or more, in a reading that counts | deny: the window, the percent, the reset time (or that it is unknown), launch no more workers and write the handoff |
| No limit reached and a reading missing or old | the launch goes on, one `info` row, and one line of `additionalContext` that names the window, how old it is and how to record a reading |
| The 5-hour window is null beside a weekly reading that counts and is under its limit | silent: the account has no 5-hour window open |
| Every reading counts and is under its limit | silent |

No usage file, one that is not JSON or one of another form counts as missing readings. Any other failure of the hook (a crash, the 15 s hook timeout, a file that cannot be read, a broken `guards.json`, a log that cannot be written) lets the launch go on.

## Rules of a launch
They are in `launch-rules.mjs` and judge only a launch whose description starts with a task tag (`[<task>]` or `[<task>/r<n>]`). A launch with no tag loads no reader and is judged by `quota-stop` alone.

| Rule | Agents | Recorded when | Mode today |
| --- | --- | --- | --- |
| `task-row` | `worker` | the ledger of the item has no `task` row with `estimate.wallMs` above 0 whose task is the tag, or starts with the tag and a hyphen | log |
| `challenge` | `worker` | the text of the task row after `risk high:`, up to the next semicolon, holds `irreversible`, `migration`, `enforce switch` or `publishing` (whole words, any case), and the challenge record is missing or its last verdict is not PROCEED | log |
| `packet` | `validator`, `critic`, `review-validator`, `finding-verifier` | no absolute path of the brief is a file whose first line starts with `# Audit packet` (first 200 bytes read). Not asked when the description holds the word plan or challenge | log |

- **The item** is the `NNN - Name` folder of the first path of the brief that lies in `KAIZEN_ITEMS_ROOT` or in its `items-resolved` folder and is there. With no such path, a tagged launch of any agent of the table gets one `info` line, under `task-row`, and the two rules that read the item judge nothing.
- **The task row** of `challenge` is looked for in the first task table of each `.md` file of the item that the brief names by its absolute path, and in the one of `STATUS.md` only when none of them has it. Its id is the first word of the Task cell. A word of the description after the tag that is an id in a named file comes first (`[AB1/r1] B2 T7 ...`; never looked for in `STATUS.md`), then the tag, then the part of the tag after its last hyphen. No row: silent.
- **The record** is the `.md` file the row names with `challenge: <file>` (a path from the item folder; in code ticks when it holds spaces), else `audits/<tag>-decision-challenge.md`. `challenge: none, <reason>` is not asked. The last verdict is the one of the last line that holds the word verdict and PROCEED, HOLD or REDESIGN (the first of them on that line).

Each finding is recorded once per session, rule and tag. A file that cannot be read, or an error of a rule, is one `info` line and stops nothing.

## Mode
Log mode: a launch over a limit is logged as `would-deny` and goes on. To stop it, set the rule to `enforce` in `guards.json`:

```json
{ "guards": { "quota-guard": { "mode": "log", "rules": { "quota-stop": "enforce" } } } }
```

The three rules of a launch record first: each stays in log mode whatever the mode of the guard, until it has its own `enforce` entry under `rules`. A rule that blocks holds back the note of the quota rule, so the hook prints one answer.

There is no hatch: an agent launch has no command line to hold one.

## Known limits
- With `quota-stop` set to `enforce` by its own entry under `rules`, a launch it stops is not recorded by the rules of a launch: the core judges a rule with such an entry first and ends at its deny. With the guard mode `enforce` and no entry, they are recorded.
- A path is found only as it is written under `KAIZEN_ITEMS_ROOT` (`/` and `\` are the same): a relative path, or the same folder under another name (a mount, an MSYS `/c/...` form), is not seen. A file with no extension in a folder with spaces is found only in code ticks or quotes, or at the end of its line.
- A linked ledger, board, plan or record is not followed (one `info` line), and a linked packet does not count.
- A tagged launch reads the ledger, the board and the named files of the item on every call. On a slow disk or a network share that can take seconds; a run past the 15 s hook timeout lets the launch go on.
- A session the app opens is not an agent launch, so it is not stopped.
- A profile whose readings nobody records is never stopped: it only gets the note. The desktop app runs no status line, so there the figures are recorded by hand.
- One failure of the guard core still answers deny, also in log mode: the state lock held for 3 s while a limit is reached. Running out of time does not: the budget of this guard (20 s) is longer than its hook timeout.
- In enforce mode, the third stopped launch of one caller in a session is answered with the retry cap line of the guard core; the window, the percent, the reset time and the handoff stay in its `Recover:` line. A session that already has 20 denies from any guard is asked instead of denied, and that question names no window.

## Test
`node --test hooks/quota-guard/quota-guard.test.mjs`. It spawns the hook with a fixed clock, a temporary guard home and a temporary config folder.
