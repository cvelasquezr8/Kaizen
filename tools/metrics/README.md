# metrics
Tokens, cost and quality numbers for sessions, tasks, review rounds and items. No dependencies; Node 20+.

```
node tools/metrics/metrics.mjs session <session-id|file.jsonl> [--claude-home <dir>] [--json] [--check-cost]
node tools/metrics/metrics.mjs record  <item-dir> <kind> key=value ...
node tools/metrics/metrics.mjs report  <item-dir> [--close] [--judge-item <name>] [--claude-home <dir>] [--out <file>]
```
- `session` reads one Claude Code session (main thread and subagents) and prints tokens and cost per agent, role, task and round, model and total. Each API response counts once (by `message.id`). `--check-cost` exits 1 when a model's computed cost is above Claude Code's own `cost-state` by more than 0.5%. Prices and score weights live in `config.json` (with source and date); a model with no price shows cost `n/a`.
- `audit` auditor keys, case-sensitive: `validator` (agent `validator`; also a Codex fallback run as a validator agent), `codex` (no Claude cost), `verifier` (agent `finding-verifier`), `recheck` (agent `review-validator`). Any other value is listed under Ledger problems. Record each auditor row once, after the verifier's verdict, with `found_confirmed` (the ledger is append-only); the report shows `<n> (<m> unknown)` for rows without it and `n/a` when none has it.
- Tag convention: an agent description starts with `[<task>/r<n>]` (`[T3/r2]` = task T3, review round 2; `[T3]` = round 1). Anything else is task `untagged`. A ledger `tag` row (agent id, task, round) assigns an agent that ran without a tag and wins over the description.
- `record` appends one row to `<item-dir>/metrics/ledger.jsonl`. Kinds and fields: `session` (id, note), `tag` (agent, task, round), `audit` (task, round, auditor, reported, unique, confirmed, refuted, unproven, found_confirmed), `codex` (task, round, log: the file the Codex command saved its output to with `> <log> 2>&1`, see `method/judges.md`; tokens, model and account are read from it), `tdd` (task, red yes|no, green yes|no, tests_added), `correction` (task, round >= 2), `escaped` (task, note). Exit `0` recorded, `2` refused (the ledger is not touched). The ledger never holds hidden judge scores.
- `report` writes `<item-dir>/METRICS-REPORT.md` (layout: `templates/metrics-report.md`) from the ledger and every `session` row in it: totals, tokens and cost per session, role, task and round, Codex tokens, quality per task (raw counts plus a 0-100 score and first-pass yield), where tokens went, and which steps paid off. A bad ledger line is listed with its line number; a session that cannot be found is listed under Missing sessions. Exit `0` written, `1` error.
- `--close`: only at item close, when no worker runs any more. The report then reads the hidden judge's score file (`<judge home>/scores/<item>.md`, `--judge-item` overrides the item name, default the item folder name) and shows the last value per task. Without `--close` that file is never opened and the judge column says `hidden until close`.
- Score per task = start - per_confirmed x confirmed - per_extra_round x (rounds - 1) - per_escaped x escaped, never below the floor (weights in `config.json`).

Test: `node --test tools/metrics/*.test.mjs` (scratch folders only).
