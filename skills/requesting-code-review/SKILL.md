---
name: requesting-code-review
description: Use when a task is finished and before it is marked done, and before merging, to get two independent audits of the work against the task document
license: MIT
source: https://github.com/obra/superpowers
---

# Requesting Code Review

A finished task is reviewed by two auditors that did not write the code. The orchestrator collects their reports, filters the findings, and decides. No task is done without both reports. Method: `method/judges.md`.

## When

- Every task, right after its own checks pass and before it is marked done.
- Before merge, over the whole feature, when several tasks were closed one by one.

## Steps

1. **Freeze the evidence.** Write the diff of the task to a file in a scratch folder outside the worktree (`git diff <base>`, plus every new untracked file from `git ls-files --others --exclude-standard`, each appended with `git diff --no-index /dev/null <file>`; list the new files in the brief). Collect the task document path, the `S#` the task covers, and the validator commands. The reviewer reads the task document from the top through its `## Log` (the Log holds the original request and the owner corrections, which can change a spec), so the brief must say so.
2. **Run both auditors, independent of each other, in parallel.**
   - `validator`: reads the whole task document, runs the validators, gives PASS or FAIL per check and per `S#`.
   - Codex in read-only critical mode through the `codex-audit` tool (`catalog/tools.md`): hunts bugs, under-detailed plans and information gaps. The tool takes the arguments of `codex exec`.
     ```bash
     node "$KAIZEN_ROOT/tools/codex-audit/codex-audit.mjs" -c model_reasoning_effort=high -s read-only -C <workspace> --skip-git-repo-check -o <report.md> "<brief>" < /dev/null
     ```
     The tool uses the default account and retries once on the second account only when the first is out of quota; the report says which account ran. Fill the brief from [code-reviewer.md](code-reviewer.md). In its Task document line, tell the reviewer to read the whole document through its `## Log`, Log included, and never to stop before it. Give the diff as a file, because Codex cannot read worktree git history. The diff and the brief must not include `.env*` files. `< /dev/null` is required in background runs, or the call hangs. The brief also names the baseline commit and the new untracked files.
   - If both accounts are out of quota or Codex is unavailable, use another model that did not write the code and record the substitution. If no independent model is available, the task stays pending validation and the owner is told.
3. **One report per auditor**, saved with the task (`audits/<task>-validator.md`, `audits/<task>-codex.md`).
4. **Filter.** Merge duplicate findings, then send every serious one (it would reopen or block the task) in a single batch to `finding-verifier`, which starts from "this finding is false".
   - CONFIRMED (reproduced or traced to file:line) reopens the task.
   - REFUTED is listed with its reason.
   - UNPROVEN does not block; it goes to the log as a follow-up.
   - If `finding-verifier` is unavailable or fails, the task stays pending validation, never approved.
5. **Decide and log.** The orchestrator decides which changes are needed and logs why, as `N reported, M unique, K confirmed`. One correction batch sends every confirmed fix to the worker, then one recheck limited to those findings (`review-validator` fits). A second correction runs only when the same finding still fails; after that the task stays `partial` with the open finding named.
6. **Report to the owner:** verdict per `S#`, confirmed findings, anything pending.

An auditor FAIL is input, not a verdict: it becomes findings, and only confirmed findings reopen the task. If the auditors disagree with the plan or the specs, say so; the orchestrator rules on it.
