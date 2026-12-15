# judge
Store for the answer keys a worker must never see, and the scorer that only counts a clean run. No dependencies; Node 20+.

```
node tools/judge/judge.mjs init
node tools/judge/judge.mjs put    <item> <task> <file>
node tools/judge/judge.mjs test   <item> <task> [--into <dir>]
node tools/judge/judge.mjs score  <item> <task> --run <agent_id> --transcript <file> [--value <text>]
node tools/judge/judge.mjs rotate
```
- Base folder: `~/.kaizen`, or `KAIZEN_JUDGE_HOME` when set (tests only). It holds `judge.json`, `judge/`, `runs/` and `scores/`.
- `init` creates `judge/<random 128-bit hex>/` once and records it in `judge.json`, the only place the path is written. No command prints the path or a token. A second `init` changes nothing. `judge.json` is checked on every use: a root that is not `<base>/judge/<32 hex>` is refused, so an edited file cannot send keys elsewhere.
- `put` copies the file to `<root>/<item>/<task>.md` and adds a random marker token (`KZMK-` plus 32 hex) to it. Every token is also appended to `<root>/markers.txt`, so the tripwire still finds a key that was replaced. `storeInfo()` (exported) returns the root and the tokens, or `null` without a store.
- `put` of a `.mjs`, `.js` or `.cjs` file is a hidden test: it is stored as `<root>/<item>/<task>/<stored name>`, with the token as a last `// KZMK-...` line. The stored name is `x.judge.test.<ext>`: `x.judge.test.<ext>` is kept, `x.test.<ext>` is renamed to it and any other `x.<ext>` gets the suffix (the stored name follows the same name rules, and is the one `put` prints), so a hidden test never clashes with a worker's own `x.test.<ext>`. `x.<ext>` and `x.test.<ext>` map to the same stored name, so the later `put` replaces the earlier. A task can hold several test files.
- `test <item> <task>` runs the hidden test files of that task, only those named `*.judge.test.(mjs|js|cjs)`, with `node --test --test-reporter=tap` (sorted list of bare file names, run with the task folder in the store as the working folder, environment inherited, no timeout, output up to 256 MiB) and prints their output with the store path replaced by `<store>` (also as a `file://` URL) and every token by `KZMK-hidden`. Exit `0` when all pass and at least one test passed, `1` when any fails, no test passed (a file without a test, or only skipped tests: stderr says `ran no passing test`; a test titled exactly like its stored file name is counted as that pseudo-test), it cannot start, ends by a signal or prints more than 256 MiB. Without a store or without `*.judge.test.*` files for the task it is refused with exit `1`. A plan or brief writes only this command, never a store path.
- `test <item> <task> --into <dir>` copies the test files into the existing folder `<dir>` (a temporary copy of a worker result), runs them there (as the working folder, so imports of sibling files work and a folder name with `[` or `]` is fine), and always deletes the copies afterwards, also when the run fails. A copy that cannot be deleted is named (names only) on a last line and the exit is `1`. If a file of that name already exists in `<dir>` it is refused with exit `1` and nothing is copied or overwritten.
- `score` appends one row to `scores/<item>.md` only when `runs/<agent_id>.json` says `clean` and its `digest` equals the sha256 of the transcript given with `--transcript`. A missing, unreadable, `contaminated` or `could-not-check` verdict, a verdict without a digest, a changed transcript or an unreadable transcript is refused with exit 1 and writes nothing. `--value` is free text for the row (default `scored`).
- Run verdict file, written by the tripwire hook: `{"verdict": "clean" | "contaminated" | "could-not-check", "digest": "<sha256 hex of the checked transcript>", "time": "<ISO time>"}`.
- `rotate` renames the store folder to a new random root and updates `judge.json`; keys and `markers.txt` move with it, the old root is gone. A failed update puts the folder back.
- Names (item, task) allow letters, digits, `.`, `_`, `-` and spaces; they refuse `/`, `\`, `:`, `..`, a trailing dot or space and Windows reserved names (`con`, `nul`, `com1`...). An agent id allows letters, digits, `_`, `-`.
- Exit: `0` ok, `1` refused or a read/write error, `2` usage error or an invalid name.
- `tripwire.mjs --transcript <file> [--diff <file>] [--paths <file>,...]` looks for a marker token, the store folder name or `.kaizen/judge` in those files: exit `1` contaminated, `0` clean, `3` could not check. The SubagentStop hook `hooks/judge-tripwire` runs it and writes the run verdict file that `score` reads; see its README.

Test: `node --test tools/judge/judge.test.mjs tools/judge/tripwire.test.mjs` (scratch folders only; never touches `~/.kaizen`).
