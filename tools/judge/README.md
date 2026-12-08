# judge
Store for the answer keys a worker must never see, and the scorer that only counts a clean run. No dependencies; Node 20+.

```
node tools/judge/judge.mjs init
node tools/judge/judge.mjs put    <item> <task> <file>
node tools/judge/judge.mjs score  <item> <task> --run <agent_id> --transcript <file> [--value <text>]
node tools/judge/judge.mjs rotate
```
- Base folder: `~/.kaizen`, or `KAIZEN_JUDGE_HOME` when set (tests only). It holds `judge.json`, `judge/`, `runs/` and `scores/`.
- `init` creates `judge/<random 128-bit hex>/` once and records it in `judge.json`, the only place the path is written. No command prints the path or a token. A second `init` changes nothing. `judge.json` is checked on every use: a root that is not `<base>/judge/<32 hex>` is refused, so an edited file cannot send keys elsewhere.
- `put` copies the file to `<root>/<item>/<task>.md` and adds a random marker token (`KZMK-` plus 32 hex) to it. Every token is also appended to `<root>/markers.txt`, so the tripwire still finds a key that was replaced. `storeInfo()` (exported) returns the root and the tokens, or `null` without a store.
- `score` appends one row to `scores/<item>.md` only when `runs/<agent_id>.json` says `clean` and its `digest` equals the sha256 of the transcript given with `--transcript`. A missing, unreadable, `contaminated` or `could-not-check` verdict, a verdict without a digest, a changed transcript or an unreadable transcript is refused with exit 1 and writes nothing. `--value` is free text for the row (default `scored`).
- Run verdict file, written by the tripwire hook: `{"verdict": "clean" | "contaminated" | "could-not-check", "digest": "<sha256 hex of the checked transcript>", "time": "<ISO time>"}`.
- `rotate` renames the store folder to a new random root and updates `judge.json`; keys and `markers.txt` move with it, the old root is gone. A failed update puts the folder back.
- Names (item, task) allow letters, digits, `.`, `_`, `-` and spaces; they refuse `/`, `\`, `:`, `..`, a trailing dot or space and Windows reserved names (`con`, `nul`, `com1`...). An agent id allows letters, digits, `_`, `-`.
- Exit: `0` ok, `1` refused or a read/write error, `2` usage error or an invalid name.
- `tripwire.mjs --transcript <file> [--diff <file>] [--paths <file>,...]` looks for a marker token, the store folder name or `.kaizen/judge` in those files: exit `1` contaminated, `0` clean, `3` could not check. The SubagentStop hook `hooks/judge-tripwire` runs it and writes the run verdict file that `score` reads; see its README.

Test: `node --test tools/judge/judge.test.mjs tools/judge/tripwire.test.mjs` (scratch folders only; never touches `~/.kaizen`).
