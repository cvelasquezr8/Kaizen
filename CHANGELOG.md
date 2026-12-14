# Changelog
Read when: Why the method changed

Older entries: `changelog/2026-12-04.md` (2026-12-04), `changelog/2026-12-05.md` (2026-12-05 to 2026-12-09).

## 2026-12-10
- **codex-audit, codex-guard:** on Windows the wrapper adds `-c windows.sandbox="unelevated"` and `-c approval_policy="never"` (unless the caller sets them) and drops WindowsApps from the child PATH; `hooks/codex-guard` denies any direct Codex run and names the wrapper. **Why:** a memory note with the flags was skipped twice and the owner got the UAC dialog (`lessons/2026-12-10-codex-no-prompt-flags.md`).
- **chrome-qa:** one shared QA browser per machine; agents and live tests attach to it by default. **Why:** extra profiles and configs only add noise.

## 2026-12-11
- **metrics:** `tools/metrics` rolls session tokens and cost up per role, task and review round, keeps an item ledger, and writes `METRICS-REPORT.md` at item close (`--close` also shows the hidden score). **Why:** the owner wanted every session, task and review measured so the weak spots of the factory show.
- **publish-guard:** a new guard in enforce mode denies git push (also subtree push and an inline push alias), force push, gh pr create and merge, gh release create, gh repo create --push and gh repo sync; the main thread passes only with a first-line hatch that quotes the owner, and a force push needs the owner to say force. The guard core now counts retries per guard and treats any agent id as a subagent. **Why:** the owner decides what is published: "Solo yo decido qué se sube, qué no se sube, qué se crea PR".
- **changelog archive:** entries older than 2026-12-10 moved to `changelog/`; check-method applies the size cap per file. **Why:** the owner chose to archive instead of raising the cap.
- **audit briefs and hub sessions:** auditors get the diff file, the quoted specs and the touched files, not the whole feature document; the hub keeps one topic, delegates long tasks to worker sessions and hands off at about 40% of the window. **Why:** whole-document reads and a crowded hub context cost the most tokens in the 2026-12-10 and 2026-12-11 rounds.
- **lane line:** the one-line lane announcement reads `Kaizen: Answer`, `Kaizen: Change` or `Kaizen: Item` instead of `Lane: ...`; the concept keeps the name lanes. **Why:** the owner asked "podemos cambiarlo a kaizen en ves de Lane?", so every answer shows the method in use.
- **hub-worker:** a skill for working with a second Claude session as a Sonnet worker, only on the owner's order: modes "solo orquestar" (default) and "a la par", chain of command through the hub, report format, quota stops with a handoff, the hub keeps git and both audits. **Why:** the owner asked "si te digo vas a trabajar con un worker, ya sepas como es la conunicacion como es el liderazgo".

## 2026-12-14
- **audit packet:** `tools/audit-packet` builds one file per audit (the quoted specs, each validator's output with its exit code, the changed files and the diff with untracked files; sensitive paths are skipped). Auditors read it first and open another file only to prove a named suspicion; the finding verifier gets the merged findings with `file:line` snippets; an Opus auditor's lookups go to a cheap searcher. **Why:** the owner asked how to make verification cheaper; re-reading the repo and the whole feature document cost tens of thousands of tokens per audit.
- **sensitive paths:** `sensitiveKind` also flags `.npmrc`, `.netrc`, `_netrc`, `.git-credentials` (kind `credentials`) and `*.pfx`, `*.p12` (kind `private-key`). The audit packet, the commit guard, the danger guard and the sensitive-path guard all use it, so they now treat these files like `.env` and keys. **Why:** the first audit-packet review found registry tokens, netrc logins and PKCS#12 bundles missing from the list.
