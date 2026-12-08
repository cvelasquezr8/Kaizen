# codex-audit: Codex audit with a second account and a built-in fallback

Why: the Codex audit is the second auditor of every task. When the default account runs out of quota, or Codex is not installed, the audit would fail and the task would wait. This wrapper runs the audit on the default account, retries once on a second account only on a quota error, and otherwise tells the orchestrator to run the second audit with a fresh-context Claude agent.

```bash
node tools/codex-audit/codex-audit.mjs <codex exec args...> < /dev/null
# same arguments as `codex exec`, passed unchanged, for example:
node tools/codex-audit/codex-audit.mjs -s read-only -C <workspace> --skip-git-repo-check -o <report.md> "<brief>" < /dev/null
```

Node 20+, no dependencies, Windows and macOS. Codex's stdout and stderr pass through on their own streams. Status lines go to stderr, prefixed `codex-audit:`. Stdin is inherited, so a background run must close it (`< /dev/null`).

## Environment

| Variable | Meaning |
|---|---|
| `KAIZEN_CODEX_BIN` | codex binary. Default: `codex` on PATH. A `.js`/`.mjs` path runs with the current node (used by the tests). |
| `KAIZEN_CODEX_SECOND_HOME` | path to a second `CODEX_HOME` with its own login (`CODEX_HOME=<folder> codex login`). Optional. The wrapper never reads it. |

The first account is whatever codex uses by default (an inherited `CODEX_HOME`, else codex's own default). The wrapper never sets it.

## Exit codes

| Exit | Meaning |
|---|---|
| 0 | the audit succeeded; the last line is `codex-audit: account=default` or `codex-audit: account=second` |
| 3 | fallback: no Codex audit ran to completion (see below) |
| 2 | no arguments (usage) |
| other | codex's own exit code: a failure that is not a quota error (no retry, not a fallback) |

A run counts as out of quota when it exits non-zero and one of codex's error lines matches, case-insensitive. Only lines that start with `ERROR:` (optionally after a `[timestamp]` prefix, ANSI colors stripped) are checked, on stdout or stderr, because `codex exec` echoes the prompt and the files it reads and those can contain quota words. The phrases (one constant, `QUOTA`, in `codex-audit.mjs`): `usage limit`, `usage_limit_reached`, `credits_depleted`, `quota exceeded`, `insufficient_quota`, `workspace credit`, `out of credits`, `spend cap`, `spend limit`, `usage is exhausted`.

## Fallback (exit 3)

Exit 3 prints two lines to stderr:

```
codex-audit: FALLBACK claude-validator <reason>
codex-audit: auditor prompt: <path to auditor-prompt.md>
```

`<reason>` is `codex-missing` (the binary was not found) or `quota-exhausted` (the default account is out of quota and there is no second account, or both are).

The orchestrator then:

1. Launches the `validator` agent in a fresh context (not the author of the work) with `auditor-prompt.md`, the task document and the diff as a file.
2. Names it in the report: the first line is `second auditor: Claude validator (fallback), reason: <reason>`.
3. Treats its report like the Codex report: findings go through the finding verifier before anything reopens.

## Rules

1. Run every Codex audit through this wrapper, not through `codex exec` directly.
2. Never read or print a Codex `auth.json`.

## Check

```bash
node --test tools/codex-audit/codex-audit.test.mjs
```

Uses a fake codex script and a temp folder, makes no real call, and removes the folder at the end.
