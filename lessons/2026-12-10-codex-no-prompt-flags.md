# Lesson: Codex no-prompt flags move from memory to script and hook

- Date: 2026-12-10
- Cue key: codex-called-without-wrapper
- Signal: owner correction, repeated. In two sessions (2026-12-08 and 2026-12-10) an orchestrator launched Codex through the wrapper without the Windows no-prompt flags, and the owner got the Codex sandbox UAC dialog (yes/no). A memory note with the exact command already existed; the agent skipped it both times.
- Ladder step: the rule was skipped, so it became a script; a script can be forgotten, so a hook runs it (`CORE.md`, Learning).

## Before
- The flags lived only in a memory note: PATH without the WindowsApps folder, `-c windows.sandbox="unelevated"`, `-c approval_policy="never"`. Without them, the elevated sandbox from `config.toml` raised a UAC dialog; unanswered, the audit failed (ShellExecuteExW 1223, "approval request failed"). The unelevated sandbox alone failed with CreateProcessAsUserW 5 on the WindowsApps pwsh alias.
- Nothing stopped a direct `codex exec` call, so any agent could bypass the wrapper and its quota fallback too.

## Change
- `tools/codex-audit/codex-audit.mjs`: on win32 the wrapper adds both `-c` flags after `exec` (each unless the caller sets that key) and drops WindowsApps entries from the child's PATH. Other platforms are unchanged. `config.toml` is never edited.
- `hooks/codex-guard`: a guard with one critical rule that denies a Bash or PowerShell command running Codex directly (exec, review, resume, fork, a prompt, interactive, runner and shim forms) and names the wrapper command. Management commands and help pass.

## After (evidence)
- Tests: `codex-audit.test.mjs` 8 tests failed on the base wrapper (missing flags, PATH not cleaned) and all pass after the change; `codex-guard.test.mjs` covers the deny and allow corpus, the hatch that must not unlock, and the forced failure. `checks/check-hooks.mjs` HOOKS OK.
- Live run: the Codex audit of this change ran through the corrected wrapper with no flag and no PATH edit on the command line. Codex reported `approval: never` and `sandbox: read-only`, read files and ran its probes, and exited 0 with no UAC dialog and no sandbox error. The default account was out of credits, so the wrapper retried on the second account (`codex-audit: account=second`).
- Audit: two auditors, 14 findings reported, 13 unique, 12 confirmed (bypass forms, `--` handling, PATH spellings, override forms, two false denies, doc drift); one correction batch and a limited recheck. One finding unproven (`codex cloud exec` stays allowed: it runs remotely).

## Decision
- Kept. The rule no longer depends on the agent remembering it: the wrapper sets the flags and the guard blocks the bypass.
