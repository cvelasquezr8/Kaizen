# codex-audit: Codex audit with a second account and a built-in fallback

Why: the Codex audit is the second auditor of every task. When the default account runs out of quota, or Codex is not installed, the audit would fail and the task would wait. This wrapper runs the audit on the default account, retries once on a second account (only when it is logged in) only on a quota error, and otherwise tells the orchestrator to run the second audit with a fresh-context Claude agent.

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
| `KAIZEN_CODEX_SECOND_HOME` | path to a second `CODEX_HOME` with its own login (`CODEX_HOME=<folder> codex login`). Optional. The wrapper only checks that `<folder>/auth.json` exists before the retry; it never reads it. |

The first account is whatever codex uses by default (an inherited `CODEX_HOME`, else codex's own default). The wrapper never sets it.

To make the fallback automatic for every session, set `KAIZEN_CODEX_SECOND_HOME` in the `env` block of `~/.claude/settings.json` (an exported shell variable reaches only that shell). Without it, a default account out of quota ends in exit 3 `quota-exhausted` and the task falls back to the second-auditor rule of `method/judges.md`, even when a second login exists. The retry happens only after the default account reports out of quota; to move to the second account earlier (default nearly empty), run the wrapper with `CODEX_HOME=<second folder>`.

## Exit codes

| Exit | Meaning |
|---|---|
| 0 | the audit succeeded; after `codex-audit: tokens=<n>` (printed only when codex's own stderr has a `tokens used` pair; the echoed message on stdout is never read), the last line is `codex-audit: account=default` or `codex-audit: account=second` |
| 3 | fallback: no Codex audit ran to completion (see below) |
| 2 | no arguments (usage), or a Windows `.cmd` shim whose node script cannot be determined |
| other | codex's own exit code: a failure that is not a quota error (no retry, not a fallback) |

A run counts as out of quota when it exits non-zero and one of codex's error lines matches, case-insensitive. Only codex's own errors are checked, on stdout or stderr, because `codex exec` echoes the prompt and the files it reads and those can contain quota words: lines that start with `ERROR:` (optionally after a `[timestamp]` prefix, ANSI colors stripped), and JSON event lines (`codex exec --json`) whose `type` is `error` and whose `message` matches. The phrases (one constant, `QUOTA`, in `codex-audit.mjs`): `usage limit`, `usage_limit_reached`, `credits_depleted`, `quota exceeded`, `insufficient_quota`, `workspace credit`, `out of credits`, `spend cap`, `spend limit`, `usage is exhausted`.

## Fallback (exit 3)

Exit 3 prints two lines to stderr:

```
codex-audit: FALLBACK claude-validator <reason>
codex-audit: auditor prompt: <path to auditor-prompt.md>
```

`<reason>` is `codex-missing` (the binary was not found), `quota-exhausted` (the default account is out of quota and there is no second account, or both are) or `second-not-logged-in` (the default account is out of quota and `KAIZEN_CODEX_SECOND_HOME` has no `auth.json`: run `CODEX_HOME=<folder> codex login`).

The orchestrator then:

1. Launches the `validator` agent in a fresh context (not the author of the work) with `auditor-prompt.md` and the same brief as the first auditor (the owner request verbatim and the audit packet path).
2. Names it in the report: the first line is `second auditor: Claude validator (fallback), reason: <reason>`.
3. Treats its report like the Codex report: findings go through the finding verifier before anything reopens.

## Rules

1. Run every Codex audit through this wrapper, not through `codex exec` directly.
2. Never read or print a Codex `auth.json`.

## Check

```bash
node --test tools/codex-audit/codex-audit.test.mjs
```

Uses a fake codex script (and, on Windows, a fake npm `.cmd` shim) and a temp folder, makes no real call, and removes the folder at the end.
