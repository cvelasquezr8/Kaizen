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

1. **Freeze the evidence.** Build the audit packet in a scratch folder outside the worktree: `node "$KAIZEN_ROOT/tools/audit-packet/audit-packet.mjs" --repo <repo> --base <baseline> --spec <feature document> --sections <ids> --run "<validator>" [--policy <file>]... --out <packet.md>`. It holds the quoted specs, each validator's output with its exit code, the changed files and the diff (untracked files included, sensitive paths skipped); `--run` commands are POSIX shell. Under `## Project policy` it quotes the repo's `.kaizen/overrides.md`, or each `--policy` file instead. Build the brief: the owner's request quoted verbatim, the packet path and the baseline commit. The brief also names the candidate: the commit sha the audit judges, or for uncommitted work the 64-hex digest from `git diff <base> | sha256sum` (the hex only, without the trailing `-`). Auditors read the packet first and open another file only to prove a named suspicion, not the whole repo or feature document; the brief may point to one document section when a spec needs it (`method/judges.md`).
2. **Run both auditors, independent of each other, in parallel.**
   - `validator`: reads the brief, runs the validators, gives PASS or FAIL per check and per `S#`.
   - Codex in read-only critical mode through the `codex-audit` tool (`catalog/tools.md`): hunts bugs, under-detailed plans and information gaps. The tool takes the arguments of `codex exec`.
     ```bash
     node "$KAIZEN_ROOT/tools/codex-audit/codex-audit.mjs" -c model_reasoning_effort=high -s read-only -C <workspace> --skip-git-repo-check -o <report.md> "<brief>" < /dev/null
     ```
     The tool uses the default account and retries once on the second account only when the first is out of quota; the report says which account ran. Fill the brief from [code-reviewer.md](code-reviewer.md). Give the packet, because Codex cannot read worktree git history. The packet skips `.env*` and other sensitive paths; the brief must not include them. `< /dev/null` is required in background runs, or the call hangs.
   - If both accounts are out of quota or Codex is unavailable, use another model that did not write the code and record the substitution. If no independent model is available, the task stays pending validation and the owner is told.
   - **Risk panel.** When the task's risk flag is high, or a command below prints a line, also run three read-only reviews from the same packet, one lens each (correctness, security, tests): `validator` agents in fresh contexts, each brief the auditor brief plus `Lens: <lens>; run the spec and policy stage, then only this lens; list the other lenses as skipped (panel) in the coverage line`. A hit raises the risk flag to high. Reports: `audits/<task>-panel-<lens>.md`, with the schema and the gate; their findings join step 4.
     ```bash
     sed -n '/^## Changed files/,/^## Diff/p' <packet.md> | grep -Ei '(auth|login|billing|payment|invoice|migrat|\.github/workflows|\.gitlab-ci|secret|credential|\.pem\b|\.key\b|\.env|\.npmrc|\.netrc|id_rsa|id_ed25519|id_ecdsa|\.pfx|\.p12|\.ssh/|hooks/|\.claude/|settings[^/|]*\.json)'
     sed -n '/^## Diff/,$p' <packet.md> | grep -v '^+++ ' | grep -Ei '^\+.*(password|secret|api[_-]?key|access[_-]?token|private key|alter table|drop table|child_process|exec\(|eval\()'
     ```
3. **One report per auditor**, saved with the task (`audits/<task>-validator.md`, `audits/<task>-codex.md`).
4. **Filter.** Merge duplicate findings, then send every serious one (it would reopen or block the task) in a single batch to `finding-verifier`, with their `where` snippets and the packet path, never the feature document. It starts from "this finding is false".
   - CONFIRMED (reproduced or traced to file:line) reopens the task.
   - REFUTED is listed with its reason.
   - UNPROVEN does not block; it goes to the log as a follow-up.
   - A staged audit whose stopping finding is REFUTED or UNPROVEN runs its skipped quality lenses on the same packet before the task closes.
   - If `finding-verifier` is unavailable or fails, the task stays pending validation, never approved.
   - Record one `finding` ledger row per merged finding: the verifier's entries with their verdict, the merged findings not sent to it as `UNVERIFIED`, numbered after the verifier's last `U<n>`, never reusing one.
   - Then run `node "$KAIZEN_ROOT/tools/metrics/metrics.mjs" findings <item> --task <task> --round <n> --record`; after it, record a zero `audit` row (`node "$KAIZEN_ROOT/tools/metrics/metrics.mjs" record <item> audit task=<task> round=<n> auditor=<name> reported=0 unique=0 confirmed=0 refuted=0 unproven=0 found_confirmed=0`) for an auditor with no findings; with no findings at all, record only the zero rows.
5. **Decide and log.** The orchestrator decides which changes are needed and logs why, as `N reported, M unique, K confirmed`. One correction batch sends every confirmed fix to the worker, then one recheck limited to those findings (`review-validator` fits); when an audit stopped at a failed spec or policy rule, the recheck also runs its skipped quality lenses over the whole diff. A second correction runs only when the same finding still fails; after that the task stays `partial` with the open finding named.
6. **Report to the owner:** verdict per `S#`, confirmed findings, anything pending.

An auditor FAIL is input, not a verdict: it becomes findings, and only confirmed findings reopen the task. If the auditors disagree with the plan or the specs, say so; the orchestrator rules on it.
