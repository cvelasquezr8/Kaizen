# skill-scan
Scans a third-party skill or plugin folder before it is installed and keeps a receipt of what was found, who reviewed it and what was already installed. It installs nothing. No dependencies; Node 20+.

```
node tools/skill-scan/skill-scan.mjs scan <folder>
node tools/skill-scan/skill-scan.mjs review --digest <sha256> --reviewer <name> --report <file>
node tools/skill-scan/skill-scan.mjs inventory --digest <sha256> --decision install|reuse --reason <text>
```
- `scan`: reads every file (no `.git`, links are listed and never followed). Exit `0` PASS, `1` CRITICAL, `2` WARN only, `3` could not scan.
  - CRITICAL: an injection phrase ("ignore previous instructions" and similar), a fake `<system>` tag, a command that reads `.ssh`, `.aws/credentials`, `.gnupg`, `id_rsa`, `auth.json` or `.env`, a download piped into a shell, zero-width or bidi control characters (a byte order mark at the start of a file is ignored), a base64 blob over 200 characters that decodes to a script.
  - WARN: network fetch commands, `eval`/`iex`, recursive delete, writes to the agent config, links, a base64 blob that does not decode to a script, a file over 1 MB (not read).
- Digest: sha256 over the files in sorted order, each as relative path, NUL, size, NUL, bytes. The folder path and timestamps are not part of it, so a clone and a copy match.
- Receipt: `<guard home>/state/scan-receipts/<digest>.json` (guard home = `~/.claude/kaizen`, or `KAIZEN_GUARD_HOME`): `status` (PASS, WARN, CRITICAL), `findings` (rule, severity, file, line; never the matched text), `digest`, `time`, `reviews`, `inventory`. A rescan of the same content keeps its reviews and inventory.
- `review`: adds the non-author review (reviewer name, report path, report sha256, time). The report must exist and not be empty.
- `inventory`: lists the installed skills (`<profile>/skills/*/SKILL.md`) and plugins (`<profile>/plugins/installed_plugins.json`) whose name or description shares a keyword (4+ letters, common words dropped) with the scanned folder, and records the list plus the main thread's `install` or `reuse` decision and reason. The profile is the parent of the guard home.
- `review` and `inventory` exit `0` when recorded, `3` when refused (unknown or malformed digest, empty report, bad decision, missing reason).

## promote
```
node tools/skill-scan/promote.mjs <quarantine folder> <target folder> [--accept-warn <reason that quotes the owner>]
```
The one way a scanned folder gets into a skills or agents folder (the install gate denies the others). It hashes the folder again and needs a receipt for exactly that content with a `validator` review and an inventory entry with the decision `install`, so content changed after the review is refused. It copies (without `.git`) to a hidden staging folder next to the target, hashes the copy, and renames it into place: a failure or a kill before the rename leaves the target untouched. CRITICAL is never promoted; WARN needs `--accept-warn` with the owner's words in double quotes; an existing target is never replaced (move it to a backup first). Exit `0` promoted, `3` refused or failed.

`skill-scan.mjs` also exports `folderDigest(folder)` (the digest `scan` stores, with no side effect) and `receiptFile(digest)`; `promote.mjs` exports `loadReceipt` and `receiptProblem`, which `hooks/install-gate` shares.

Tests: `node --test tools/skill-scan/skill-scan.test.mjs tools/skill-scan/promote.test.mjs` (fixtures are built in a temp folder; the real profile is never touched).
