# Changelog
Read when: Why the method changed

Older entries: `changelog/2026-12-04.md` (2026-12-04), `changelog/2026-12-05.md` (2026-12-05 to 2026-12-09).

## 2026-12-10
- **codex-audit, codex-guard:** on Windows the wrapper adds `-c windows.sandbox="unelevated"` and `-c approval_policy="never"` (unless the caller sets them) and drops WindowsApps from the child PATH; `hooks/codex-guard` denies any direct Codex run and names the wrapper. **Why:** a memory note with the flags was skipped twice and the owner got the UAC dialog (`lessons/2026-12-10-codex-no-prompt-flags.md`).
- **chrome-qa:** one shared QA browser per machine; agents and live tests attach to it by default. **Why:** extra profiles and configs only add noise.

## 2026-12-11
- **metrics:** `tools/metrics` rolls session tokens and cost up per role, task and review round, keeps an item ledger, and writes `METRICS-REPORT.md` at item close (`--close` also shows the hidden score). **Why:** the owner wanted every session, task and review measured so the weak spots of the factory show.
