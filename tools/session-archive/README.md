# session-archive
Archives one exported session zip into an Item: extract, redact, rescan, index. No dependencies; Node 20+; needs `tar` or `unzip` on PATH.

```
node tools/session-archive/session-archive.mjs <zip> <item-dir> --slug <slug> --title <title> --id <session-id> --what <text> --outputs <text> [--date YYYY-MM-DD]
```
- Writes `<item-dir>/archived-sessions/<date>-<slug>/` (`--date` defaults to today, local time) and appends one row to `<item-dir>/archived-sessions/INDEX.md`: `| <date> | <title> | <id> | <what> | <outputs>; `<date>-<slug>/` |`. A `|` in a cell becomes `\|` and a line break becomes a space. A missing INDEX.md is created with a header and CRLF; an existing one keeps its line endings.
- Every flag except `--date` is required, none repeats, none may be empty. `--slug` is `^[a-z0-9][a-z0-9-]*$`, `--id` is `^[A-Za-z0-9_-]+$`.
- Before extracting, the zip central directory is read: an entry that is a symbolic link, has an absolute name or holds a `..` segment is refused (exit 1). The dated folder is created without recursion, so a folder that already exists is never reused or removed.
- Extraction runs `tar -xf <zip> -C <folder>` and, when that fails, `unzip -q <zip> -d <folder>` (Git Bash tar is GNU tar and cannot read a zip; Windows System32 `tar.exe` can).
- Redaction covers every extracted file with no NUL byte in its first 8 KiB; binary files are listed as skipped and left untouched. `--title`, `--what` and `--outputs` are redacted too. Redaction repeats (at most 5 passes) until a pass changes nothing, and the folder is then rescanned with the same rules. The INDEX heading and row are redacted too (id and item folder name included).
- Prints `archived <folder>: <files> files, <redactions> redactions, <skipped> binary skipped, index row added`, preceded by one `skipped binary: <path>` line per skipped file.

Exit codes:
- `0` archived.
- `1` unsafe zip entry, extractor failure, nothing extracted, an extracted symbolic link or junction (or an entry whose real path is outside the folder), or a secret still found by the rescan. The folder is removed (and `archived-sessions` too when this run created it and it is empty), except for the rescan failure: it is kept for inspection. INDEX.md is untouched.
- `2` usage error, one stderr line, nothing written: missing or unknown flag, missing value, empty value, repeated flag, bad slug, id or date, zip not a file, item dir not a folder, target folder already exists, `archived-sessions` or `INDEX.md` is a symbolic link or junction.

Exports for tests and callers: `verifyClean(dir) -> string[]` (text files that still match a rule) and `escapes(dir) -> string[]` (links, junctions and paths leaving the folder).

## What is redacted (`redact.mjs`)
`redactCount(text) -> { text, count }`. The generic rules are copied verbatim from the owner's private redaction script: Anthropic and OpenAI API keys, GitHub tokens (classic and fine-grained), AWS access key ids, Slack tokens, Google API keys, JWTs, private key blocks, Azure client secrets, `key = "value"` assignments with random-looking values, and env-style PASSWORD, SECRET, TOKEN, API_KEY and PRIVATE_KEY assignments. Added here: gmail and googlemail addresses become `[REDACTED-EMAIL]`, and the values of `agent_id=` and `access_code=` become `[REDACTED]`. Redacting an output again counts 0.

Known limit: coverage equals the private script plus those two rules. A secret shape neither covers stays in the archive; follow-up is one shared module.

Test: `node --test tools/session-archive/session-archive.test.mjs` (fixture zips need System32 `tar.exe` on Windows or `zip` elsewhere; without one the zip cases are skipped).
