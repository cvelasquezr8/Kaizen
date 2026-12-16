# Judges
Read when: Closing a task, auditors, hidden judge, scoring
Core rule: see CORE.md, Done means. This file adds the detail.

## Hidden judge
- (not yet practiced) The judge is a set of tests the implementation worker cannot read. The validators in the task table are the visible part; the judge is the held-back part.
- A separate test-writer worker (Sonnet, high effort) writes it from the specs. The orchestrator briefs that worker with the specs quoted, before the implementation worker starts. The orchestrator never writes the tests. The implementation worker never writes, sees, edits or is told about them.
- Location: keys and hidden test files are stored only with `node tools/judge/judge.mjs put <item> <task> <file>`. The tool keeps them in a random store folder recorded only in `judge.json`, outside the project worktree; there is no folder path to write anywhere. The test-writer writes the tests in a scratch folder outside the worktree; the orchestrator puts them and deletes the scratch copy.
- Hiding is enforced by not telling the worker the path, not by file permissions. If a worker names or opens that path, the run is contaminated: rewrite the tests and run again.
- To run: `node tools/judge/judge.mjs test <item> <task>`, or `node tools/judge/judge.mjs test <item> <task> --into <temp copy of the worker result>` for tests that import files next to them (the tool copies the tests in, runs them and deletes the copies; it stores them as `*.judge.test.<ext>`, so they never clash with visible tests). Plans, briefs, task tables and logs write only that command, never a store path: a plan that names the path makes every worker run that reads it contaminated and unscorable.
- Cover each spec rule, including a case where plain tests pass but the behavior is wrong. Skip what the worker's own tests already cover.

## Hidden score
- (not yet practiced) Score = passed hidden assertions / total hidden assertions x 100, per task and per probe run. Same formula everywhere, so scores compare.
- It lives only in an orchestrator-only file outside the project and outside memory mirrors: `<judge home>/scores/<item>.md`, by default `~/.kaizen/scores/<project>.md` with the item name as `<project>`; a table Time / Task / Run / Value written by `tools/judge score`. Never in the task log, the feature document or memory.
- Exception: the item's metrics report (`tools/metrics/README.md`) shows the score only when generated with `--close` at item close, after the last worker has finished; without `--close` it says `hidden until close` and the score file is never opened.
- Only the orchestrator reads it. Workers and editors never see it.
- Use: decide which tasks trigger a lesson (`method/improve-loop.md`) and compare a probe before and after, same task and same model.
- The score is not the verdict. Done still needs Done means.

## Two auditors
Every task closes with two reports. Neither auditor authored the work.
1. Independent validator (`validator`, read-only). It reads its brief and the packet, opens another file only to prove a named suspicion (never the whole feature document), runs the validators the orchestrator authorized, and returns PASS or FAIL per check and per spec.
2. Codex, read-only and critical, through the `codex-audit` tool (`catalog/tools.md`). It hunts bugs, under-detailed plans and information gaps. It never edits and never reads `.env*`. The tool takes the arguments of `codex exec`:
   `node "$KAIZEN_ROOT/tools/codex-audit/codex-audit.mjs" -c model_reasoning_effort=high -s read-only -C <workspace> --skip-git-repo-check -o <report> "<brief>" < /dev/null > <log> 2>&1`
   - The tool uses the default account and retries once on the second account (`KAIZEN_CODEX_SECOND_HOME`) only when the first is out of quota. The report says which account ran.
   - `< /dev/null` is required in background runs, or the command hangs.
   - Exit 3 (`FALLBACK claude-validator`, Codex missing or both accounts out of quota): run the second audit as the `validator` agent in a fresh context with `tools/codex-audit/auditor-prompt.md` plus the same brief; its report names it as the fallback auditor and the reason.
- Both auditors get one packet per task and round (`tools/audit-packet`): `node "$KAIZEN_ROOT/tools/audit-packet/audit-packet.mjs" --repo <repo> --base <baseline> --spec <feature document> --sections <ids> --run "<validator>" [--policy <file>]... --out <file>`, kept outside the worktree. It holds the quoted specs, each validator's output with its exit code, the changed files and the diff (untracked files included, no secrets). Over its size cap, narrow `--sections` or split the task.
- Policy: the packet quotes the repo's `.kaizen/overrides.md` or each `--policy <file>` (for rules kept outside the repo); a breach counts like an unmet spec (not yet practiced)
- Each brief names: the owner's request quoted verbatim, the packet path and the baseline commit. Auditors read the packet first and open another file only to prove a named suspicion, not the whole repo or feature document. Why: a whole-document read costs tens of thousands of tokens; the audit judges the diff and the quoted specs.
- Cheap search: an Opus auditor works from the packet and returns named suspicions (the claim and the file or symbol to check). The orchestrator sends each to a cheap searcher, `local-docs-explorer` (Haiku) for read-only lookups or a Sonnet agent when a command must run, then resumes the same auditor with the evidence. The auditor may open a small file itself when it names it. The validator still runs its own scratch probes; cheap search is for the lookups an auditor asks for.
- One report per auditor per task, schema and gate in `skills/requesting-code-review/code-reviewer.md`, to the orchestrator, who rules and logs why. Auditors report any scratch folder they made; the orchestrator removes it.

## Finding verifier
Agent `finding-verifier`, read-only, starts from "each finding is false". It gets only the merged findings, each with `file:line` snippets, plus the packet path for reference.
1. Merge duplicates (one defect, many wordings).
2. Send the serious findings (would reopen or block the task) in one batch.
3. Verdicts: CONFIRMED (reproduced with a command and its output, or traced to `file:line`; only this reopens), REFUTED (listed with its reason), UNPROVEN (does not block; logged as a follow-up).
4. An auditor FAIL is input, not a verdict: it becomes findings.
5. Log the count: `N reported, M unique, K confirmed`. N counts every listed finding, advisories included.
6. If the auditors disagree with the plan or specs, the orchestrator rules and logs why.

## Corrections and recheck
- One correction batch fixes every CONFIRMED finding. The worker is told which findings to fix and nothing else.
- One recheck, limited to those findings (`review-validator` fits). No new full sweep.
- A second correction runs only when the same finding still fails. A new finding never earns one.
- Still open after that: the open finding is named and any real owner decision is asked. Independent work continues.
- Probes an auditor returns are test requirements; the worker adds them as regression tests.
- Close step: `tools/compliance/compliance.mjs` checks the Done-means artifacts; a task counts as closed only when it prints `PASS <id>`. The `task-close-check` hook runs it on every recorded close; with `KAIZEN_COMPLIANCE` unset (log) a gap is only recorded, `enforce` blocks the close, `off` skips it. (not yet practiced)

## Unavailable auditors
- Validator, second auditor or finding verifier unavailable or failed: the task is pending validation, never approved. Tell the owner.
- `partial` and `pending validation` are results, not task states. In the task table show the row as `blocked` (waiting on an auditor, or on an open finding) or `in progress` (checks still running), with the result and its reason in Detail.
- Serious findings that were not verified keep the task pending.
- Never write PASS that nobody observed. Never retry without end.
- Partial proof forbids claiming the affected work done; independent tasks go on.
