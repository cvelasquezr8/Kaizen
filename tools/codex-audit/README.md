# codex-audit: Codex audit with a second account and a built-in fallback

Why: the Codex audit is the second auditor of every task. When the default account runs out of quota, or Codex is not installed, the audit would fail and the task would wait. This wrapper reads the newest usage snapshot of each account before every call and starts on the second account when the default one is at the safe point (5% or less left). It also retries once on the other account on a quota error, and otherwise tells the orchestrator to run the second audit with a fresh-context Claude agent.

```bash
node tools/codex-audit/codex-audit.mjs <codex exec args...> < /dev/null
# same arguments as `codex exec`; on Windows two `-c` flags are added for you (see below), for example:
node tools/codex-audit/codex-audit.mjs -s read-only -C <workspace> --skip-git-repo-check -o <report.md> "<brief>" < /dev/null
```

Node 20+, no dependencies, Windows and macOS. Codex's stdout and stderr pass through on their own streams. Status lines go to stderr, prefixed `codex-audit:`. Stdin is read once (when it is not a TTY) and the same bytes are replayed to each attempt, so a retry sees the same prompt; a background run must still close it (`< /dev/null`) or the read waits for the end of input.

On Windows the wrapper never runs a `.cmd`/`.bat` through `cmd.exe` (it would re-parse `%VAR%`, quotes and a trailing backslash in the arguments). A bare `codex` is resolved through `PATHEXT` only (never an extensionless file). For the npm `codex.cmd` shim it reads the shim, takes the node script it launches (`"%dp0%...codex.js"`) and spawns `node <script> exec <args>` with an argument array; an `.exe` is spawned directly. If the script cannot be determined it fails closed: a `codex-audit:` error and exit 2, no fallback.

## Windows: no prompts

On Windows the wrapper changes what the child codex gets, so no UAC dialog appears:

- Right after `exec` it adds `-c windows.sandbox="unelevated"` and `-c approval_policy="never"`.
- The child's `PATH` loses every WindowsApps folder entry (both accounts; the wrapper's own lookup of the codex binary still uses the original `PATH`).

Why: `[windows] sandbox = "elevated"` in `~/.codex*/config.toml` raises a UAC prompt on every run, and the unelevated sandbox fails (`CreateProcessAsUserW` error 5) when `PATH` holds the WindowsApps alias folder. Never edit `config.toml` for this.

To override, pass your own `-c windows.sandbox=...` or `-c approval_policy=...` (also `--config key=value`); each key is checked on its own, so overriding one still adds the other. A key counts as set through `-c key=v`, `--config key=v`, `--config=key=v`, an attached `-ckey=v`, a quoted key (`"windows.sandbox"=v`) or a parent table (`windows={sandbox=...}`); arguments after `--` are the prompt and are never read as options. A `PATH` entry is dropped when its folder name is `WindowsApps`, whether padded, quoted or ending in a separator; every other entry is kept as it was. Other platforms: arguments and environment pass through untouched. The `codex-guard` hook denies a direct `codex exec`, so agents come here.

## Environment

| Variable | Meaning |
|---|---|
| `KAIZEN_CODEX_BIN` | codex binary. Default: `codex` on PATH. A `.js`/`.mjs` path runs with the current node (used by the tests). |
| `KAIZEN_CODEX_SECOND_HOME` | path to a second `CODEX_HOME` with its own login (`CODEX_HOME=<folder> codex login`). Optional. The wrapper only checks that `<folder>/auth.json` exists before it uses the account; it never reads it. |
| `KAIZEN_SECOND_AUDITOR` | which second auditor runs. Unset, empty or `codex`: Codex, as described here. `critic`: exit 3 with reason `owner-choice` before anything else, Codex is never called, and the orchestrator runs the `critic` agent. Any other value: exit 2 with a message, no call. Set it in the `env` block of `~/.claude/settings.json` to save Codex quota. |
| `CODEX_HOME` | the default account's home when set, else `<user home>/.codex`. The wrapper never sets it for the default account. |

The default account is whatever codex uses by default (an inherited `CODEX_HOME`, else codex's own default). If that folder is the same as `KAIZEN_CODEX_SECOND_HOME` (compared as resolved paths, case-insensitive on Windows) there is one account only, named `second`: no safe-point switch and no retry.

To make the fallback automatic for every session, set `KAIZEN_CODEX_SECOND_HOME` in the `env` block of `~/.claude/settings.json` (an exported shell variable reaches only that shell). Without it, a default account out of quota ends in exit 3 `quota-exhausted` and the task falls back to the second-auditor rule of `method/judges.md`, even when a second login exists.

## Safe-point switch

Before each call the wrapper reads the newest usage snapshot of the default account and, when it is usable, of the second one. A window is at the safe point when `used_percent >= SAFE_POINT_USED_PERCENT` (95, so 5% or less is left) and its `resets_at` is still in the future; after the reset the account counts as usable again. An account is at the safe point when its 5-hour or its weekly window is, or when its newest snapshot reports a reached limit (below).

Data source: the rollout files codex writes, `<home>/sessions/<YYYY>/<MM>/<DD>/rollout-*.jsonl`. Each `token_count` event carries a `rate_limits` snapshot with a `timestamp`; the snapshot with the newest `timestamp` among the files read is used. A snapshot with no numeric window and no reached type is skipped; one stamped more than 5 minutes in the future (clock skew) is ignored; a line without a usable `timestamp` is dated by its file's modification time, a reached one too. The result is `{ windows, reached, time, file }` of that newest snapshot: its numeric windows (possibly none), its reached type or null, and its time in ms. The scan is bounded, since a sessions tree can hold thousands of large files: `MAX_DAY_FOLDERS` (2) newest day folders, at most `MAX_DIR_READS` (12) directory reads, and the `MAX_ROLLOUT_FILES` (10) most recently modified rollouts of those folders, read whole. Links and junctions are never followed (a link as `<home>/sessions` itself means no data), nothing outside `<home>/sessions` is opened, and the home is resolved to an absolute path first. A file or folder that cannot be read, a line that does not parse and a window without a numeric `used_percent` are skipped. Inside one window usage only grows and an expired window is not at the safe point, so an older window snapshot can only under-state the safe point. A reached snapshot, though, puts an account at the safe point, so a newer healthy snapshot that was skipped because its file could not be read can keep the second account for up to `REACHED_RETRY_MINUTES`; the quota retry covers that call. No snapshot found means no data and the wrapper behaves as without this feature; so does an unexpected error anywhere in the usage check (`why=default-no-data`), which never stops an audit. The second account is read only when the default one is at the safe point.

Reached limit: an account out of credits keeps writing snapshots with both windows null and `rate_limit_reached_type` set to a non-empty string (for example `workspace_member_credits_depleted`). Such a snapshot counts, and the newest snapshot by time decides: a newer snapshot without a reached type (a normal one) ends it at once. The account is at the safe point while that snapshot is younger than `REACHED_RETRY_MINUTES` (60); after an hour the default is tried again, a failed try writes a new reached snapshot and restarts the hour, and the quota retry below still saves that call. A reached type that is not a plain token (`[A-Za-z0-9_.-]`, 1 to 64 characters) still counts but is read as `unknown`, so nothing odd reaches stderr. A reached type reads as `reached=<type>` where a window reads `<window>=<pct>%`.

The first row that matches decides where the call starts. `<window>` is `5h` or `weekly` (else `<n>m`), `<pct>` is `used_percent` as read; for a reached limit the value is `reached=<type>`:

| Case | Starts on | `why=` |
|---|---|---|
| both accounts are the same folder | `second`, alone | `same-home` |
| default below the safe point | default | `default-ok` |
| default has no snapshot | default | `default-no-data` |
| default at the safe point, no usable second account (not set, or no `auth.json`) | default (it still has up to 5%) | `default-safe-point-no-second:<window>=<pct>%` |
| default at the safe point, second below it or without a snapshot | second | `default-safe-point:<window>=<pct>%` |
| default at the safe point and second at the safe point | none: exit 3 | `safe-point-both` (a FALLBACK reason, see below) |

When it switches, a status line says why before codex runs (`codex-audit: default account at the safe point (5h 97% used, resets <ISO time>), starting on the second account`; for a reached limit `codex-audit: default account at the safe point (<type> at <ISO time>, default retried after <ISO time>), starting on the second account`). The success line is `codex-audit: account=<default|second> why=<reason>`; `account=` stays first so the metrics ledger still reads the bare name. After a quota error the retried run reports `why=retry-after-quota`.

The retry stays: a quota error on the start account retries once on the other one. The second is retried only when it is logged in (second home unset: exit 3 `quota-exhausted`; set without `auth.json`: exit 3 `second-not-logged-in`). When the call started on the second, the default is retried without a login check. A quota error on both ends in exit 3 `quota-exhausted`; with one account only (same home) it ends there after one call.

Limits: a snapshot exists only after a codex run wrote it, so the figure can lag real usage, and the quota retry covers that gap. When Codex changes its rollout format (a format change) the wrapper finds no snapshot and behaves as it did before this feature.

## Exit codes

| Exit | Meaning |
|---|---|
| 0 | the audit succeeded; after `codex-audit: tokens=<n>` (printed only when codex's own stderr has a `tokens used` pair; the echoed message on stdout is never read), the last line is `codex-audit: account=default why=<reason>` or `codex-audit: account=second why=<reason>` |
| 3 | fallback: no Codex audit ran to completion (see below) |
| 2 | no arguments (usage), or a Windows `.cmd` shim whose node script cannot be determined |
| other | codex's own exit code: a failure that is not a quota error (no retry, not a fallback) |

A run counts as out of quota when it exits non-zero and one of codex's error lines matches, case-insensitive. Only codex's own errors are checked, on stdout or stderr, because `codex exec` echoes the prompt and the files it reads and those can contain quota words: lines that start with `ERROR:` (optionally after a `[timestamp]` prefix, ANSI colors stripped), and JSON event lines (`codex exec --json`) whose `type` is `error` and whose `message` matches. The phrases (one constant, `QUOTA`, in `codex-audit.mjs`): `usage limit`, `usage_limit_reached`, `credits_depleted`, `quota exceeded`, `insufficient_quota`, `workspace credit`, `out of credits`, `spend cap`, `spend limit`, `usage is exhausted`.

## Fallback (exit 3)

Exit 3 prints two lines to stderr:

```
codex-audit: FALLBACK critic <reason>
codex-audit: auditor prompt: <path to agents/critic.md>
```

`<reason>` is `codex-missing` (the binary was not found), `codex-not-runnable` (on Linux, the codex on PATH is under a Windows-drive mount such as `/mnt/c/...`, the Windows install reached over WSL interop, which cannot start; decided by the path, and an explicit `KAIZEN_CODEX_BIN` is never refused), `quota-exhausted` (the default account is out of quota and there is no second account, or both are), `second-not-logged-in` (the default account is out of quota and `KAIZEN_CODEX_SECOND_HOME` has no `auth.json`: run `CODEX_HOME=<folder> codex login`) `safe-point-both` (both accounts are at the safe point, so no call was made) or `owner-choice` (`KAIZEN_SECOND_AUDITOR=critic`: Codex is never called).

The orchestrator then:

1. Launches the `critic` agent (`agents/critic.md`, Opus at high effort) in a fresh context, briefed with only the audit packet path, the repo, the baseline, the candidate and the reason: no owner chat, plan, description of the work, author or other auditor report, so its review is not anchored on theirs.
2. Names it in the report: the first line is `second auditor: critic (Claude, blind), reason: <reason>`.
3. Treats its report like the Codex report: findings go through the finding verifier before anything reopens.

## Rules

1. Run every Codex audit through this wrapper, not through `codex exec` directly.
2. Never read or print a Codex `auth.json`.

## Check

```bash
node --test tools/codex-audit/codex-audit.test.mjs
```

Uses a fake codex script (and, on Windows, a fake npm `.cmd` shim) and a temp folder, makes no real call, and removes the folder at the end. Every run points `HOME` and `USERPROFILE` at a temp folder and sets or removes `CODEX_HOME` and `KAIZEN_CODEX_SECOND_HOME` itself, so the tests never see a real account.
