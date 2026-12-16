# hooks/lib
Shared libraries of the guard hooks. Plain Node 20+, no dependencies. Guards import them with a relative path, so keep this folder next to the guards.

| File | What it gives a guard |
| --- | --- |
| `guard-core.mjs` | `runGuard({ name, rules, budgetMs })`: reads the hook input, runs the rules (they get `ctx.deadline`), settles each finding, writes the log, answers Claude Code; a guard that cannot finish in `budgetMs` from process start answers a `guard-budget` deny. `parseHatch(command)`, `ownerQuote(reason)` (a hatch reason that quotes the owner's words, for a rule's `hatchValid`). |
| `shell-parse.mjs` | `parse(command, shell)`: splits a command line into simple commands and looks inside `bash -c`, `eval`, `$( )`, backticks, heredocs, `powershell -Command/-EncodedCommand`, `cmd /c` and `find -exec`. `isParam(arg, full, min)` matches an abbreviated PowerShell parameter. Each command has `unreadable: true` when it runs something the parser cannot read (`sudo`, `xargs`, `ssh`, a name built at run time, `env` with an option). `gitArgs(argv)`: `{ sub, rest, dirs, gitDir, workTree }` of a `git` command, skipping the global options and the separate value of `-C`, `-c`, `--namespace`, `--config-env`, `--attr-source`, `--git-dir` and `--work-tree`. |
| `path-policy.mjs` | `normalizePath`, `isInside`, `sensitiveKind`: one path normalizer (separators, drive letters, MSYS, `~`, UNC, `..`, links and junctions) and the list of sensitive paths. |
| `token-shapes.mjs` | `tokenClass(text)`: the class of the first token shape found (GitHub, `sk` key, AWS, Slack, private key header), or null; never the match itself. |
| `item-ledger.mjs` | `await recordInItem(itemDir, kind, fields, key)`: appends one row to an item's `metrics/ledger.jsonl` through `tools/metrics/ledger.mjs` (imported on demand). Refuses a `metrics/` folder or ledger that is a link out of the item folder; returns `null` when a row of that kind with the same `key` field already exists. Used by `item-context` and `task-close-check`. |
| `board-rows.mjs` | `boardRows(text)`: `{ main, stray, first }` of a `STATUS.md`: the data rows of its main table (first table with Task and State columns), how many task rows sit outside it and the 1-based line of the first one (0 when none). Also `findColumns`, `cells`, `plain`. Used by `task-close-check`. |
| `guard-report.mjs` | `node guard-report.mjs`: per guard the would-deny count, distinct sessions, hatch and allowlist uses and the last 10 would-deny lines. Exit 3 when there is no data. |

## Writing a guard
```js
import { runGuard } from '../lib/guard-core.mjs';
runGuard({ name: 'my-guard', rules: [{ name: 'my-rule', check: (ctx) => /* a finding or a falsy value */ }] });
```
A rule is `{ name, judge?, critical?, enforce?, hatchValid?(reason, ctx), check(ctx) }`. `check` returns nothing, or `{ verdict: 'deny'|'ask'|'info', reason, recover?, subject?, tokenClass? }`. `ctx` is `{ input, role, caller, isMain, mode, hatch, deadline }`.
- `reason` is logged and shown to the agent: write fixed text, never the command or a matched secret (name the token class in `tokenClass`).
- `subject` (for example a path) is only matched against allowlist entries and is never logged.
- `judge` and `critical` rules deny in every mode and accept no hatch and no allowlist.
- `enforce: true` makes that one rule behave as if its guard were in enforce mode (a finding is denied or asked, not logged as `would-deny`), while the allowlist, the hatch, the retry cap and the ceiling still apply. The guard's other rules keep its mode. A rule set to `enforce` in `guards.json` `rules` acts the same way. Its finding is settled before an ask from a rule without its own enforce setting (`enforce: true` or a `rules` entry), so that ask cannot hide it.
- `hatchValid` lets a rule demand more from a hatch reason (a push hatch must quote the owner).
- `ctx.deadline` is the end of the guard's time budget as an absolute `Date.now()` value (whole ms). A rule that loops over many entries checks it, and a rule that starts a subprocess passes `Math.max(1, Math.min(<its own timeout>, ctx.deadline - Date.now()))` as the timeout, so it stops in time. A rule that finds the deadline passed may answer with a normal finding (for example an `ask` that the search was too large).

## Behavior
- Caller key is `main` when the input has no `agent_id`, else `<agent_type>:<agent_id>`. The role is `agent_type` (`main` when absent). `isMain` is true only when the input has no `agent_id`, whatever `agent_type` says.
- Mode comes from `guards.json`: `{"guards":{"<name>":{"mode":"log"|"enforce","rules":{"<rule>":"log"|"enforce"}}},"allow":[{"guard","rule","match","reason"}]}`. `rules` is optional; a rule it does not name takes the guard mode. A missing file means `log`; an invalid one, a `rules` value that is not `log` or `enforce`, or a `rules` key that names no rule of the guard is an infrastructure failure (a typo must not leave a rule in log mode). `match` is a regular expression tested against the finding's `subject`.
- Precedence: judge or critical deny, then retry cap, ceiling, allowlist, hatch, mode. A rule acts in the mode of its entry in `rules`, else the guard mode; `enforce: true` in code and `judge`/`critical` cannot be weakened by a `log` entry.
- Hatch: the command's first line is `# kaizen-allow <rule>: <reason>`. Only the main thread may use it. Every use is logged (the `hatch` field holds the reason, cut at 200 characters).
- Retry cap: the 3rd hit of the same rule of the same guard by the same caller in a session is denied. Ceiling: after 20 denies in a session every further flagged call is answered `ask`. Both brake only a rule that acts in enforce mode: `enforce: true`, a `rules` entry `enforce`, or no `rules` entry in a guard in enforce mode (a `rules` entry `log` keeps the rule in log mode); otherwise they are logged as `would-deny` and `would-ask` and nothing is blocked. A call that no rule flags never touches the counters. Counters live in `state/guards-<session>.json` as `{ denies, hits: { "<guard>|<caller>|<rule>": n } }`, updated under a lock file with a temp file and a rename. Allowed hits (hatch, allowlist) do not count.
- Budget: `budgetMs` (default 4000) counts from process start (`performance.now()`), so a slow node start eats into it; the hook timeout is 5 s. A guard that runs out of time is not an infrastructure failure. These cases answer `deny` with "<guard> could not finish in <N> ms; retry the call, and tell the orchestrator if it repeats", log one `guards.jsonl` row with rule `guard-budget` and verdict `deny`, and exit 0: an async rule still running at the deadline; a rule that returns after the deadline with nothing to report (a finding that is not `info` is kept as the answer); a rule that throws after the deadline; a state-lock wait that reaches the deadline (the wait is capped at the time left, never the full 3 s). The `guard-budget` deny takes no state lock and counts toward neither the retry cap nor the ceiling. An error before the deadline stays an infrastructure failure, and so does a failed write of the `guard-budget` row.
- Log: one JSON line per finding in `logs/guards.jsonl` with `time, session, caller, guard, rule, verdict, hatch, allowlist, reason` (plus `tokenClass`). Verdicts: `would-deny`, `would-ask` (log mode), `deny`, `ask`, `allow` (hatch or allowlist), `info`. A time-budget deny is the rule `guard-budget` with verdict `deny`. Allowed calls with no finding write nothing.
- Infrastructure failure (bad stdin, bad `guards.json`, a throwing rule, an unreadable or invalid counter state, a failed log write): a reason on stderr and exit 1. Running out of the time budget is answered, not an infrastructure failure (see Budget). Register guards with `onFailure: "block"` so that blocks the call.

## Guard home
The guard home is the `kaizen/` folder the guard was installed into, found from the script location (`<target>/kaizen/hooks/lib` has `<target>/kaizen/manifest.json` two folders up), so a project-scope install keeps its own config, log and state. A guard run from a clone (no manifest there) uses `~/.claude/kaizen`.

## Environment (tests only)
- `KAIZEN_GUARD_HOME`: replaces the guard home, the folder that holds `guards.json`, `logs/` and `state/`. Every test points it at a temp folder.
- `KAIZEN_GUARD_TEST=1`: the switch for the two variables below; without it they are ignored, so a stray value in the environment cannot fake the process list.
- `KAIZEN_GUARD_PROCESS_TABLE=<JSON file [{pid, ppid, name, created (ISO)}]>`: replaces the real process list read by `process-tree.mjs` (a missing or unreadable file counts as no table). Needs `KAIZEN_GUARD_TEST=1`.
- `KAIZEN_GUARD_SELF_PID=<pid>`: replaces the pid of the hook process in the session check. Needs `KAIZEN_GUARD_TEST=1`.
- `KAIZEN_GUARD_FORCE_FAIL=<guard name>`: makes that guard, and no other, fail at once, to prove a crash blocks the call. Any other value crashes nothing.

## Tests
`node --test hooks/lib/guard-core.test.mjs`, `shell-parse.test.mjs`, `path-policy.test.mjs`, `guard-report.test.mjs`, `item-ledger.test.mjs`, `board-rows.test.mjs`.
