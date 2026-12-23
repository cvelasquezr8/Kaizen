---
name: requesting-code-review
description: Use when a task is finished and before it is marked done, and before merging, to get the independent audits of its risk tier against the task document
license: MIT
source: https://github.com/obra/superpowers
---

# Requesting Code Review

A finished task is reviewed by the auditors of its risk tier, none of whom wrote the code: low the validator alone, medium the validator and Codex, high both plus the panel. The orchestrator collects their reports, filters the findings, and decides. No task is done without the reports of its tier. Method: `method/judges.md`.

## When

- Every task, right after its own checks pass and before it is marked done.
- Before merge, over the whole feature, when several tasks were closed one by one.

## Steps

1. **Freeze the evidence.** Build the audit packet in a scratch folder outside the worktree, from a clean checkout of the tiered commit (`git status` empty, HEAD the task's commit; the tier file is written in step 2), so the auditors review exactly that candidate: `node "$KAIZEN_ROOT/tools/audit-packet/audit-packet.mjs" --repo <repo> --base <baseline> --spec <feature document> --sections <ids> --run "<validator>" [--policy <file>]... --out <packet.md>`. It holds the quoted specs, each validator's output with its exit code, the changed files and the diff (untracked files included, sensitive paths skipped); `--run` commands are POSIX shell. The packet ends with `## Production and logs`: the plan's `Production code:` line and its `## Failure and logs` section. For a Change, whose short plan lives in chat, save the short plan as a scratch file with a `## Specs` heading, pass it as `--spec`, and pass `--production yes|no` and, when it is yes, `--failure-logs` with the plan's Failure and logs line. Under `## Project policy` it quotes the repo's `.kaizen/overrides.md`, or each `--policy` file instead. Build the brief: the owner's request quoted verbatim, the packet path and the baseline commit. The brief also names the candidate: the commit sha the audit judges, or for uncommitted work the 64-hex digest from `git diff <base> | sha256sum` (the hex only, without the trailing `-`). Auditors read the packet first and open another file only to prove a named suspicion, not the whole repo or feature document; the brief may point to one document section when a spec needs it (`method/judges.md`).
2. **Run the auditors of the risk tier, independent of each other, in parallel.** Compute the tier first and write `audits/<task>-tier.txt` (`method/judges.md`); a low tier runs `validator` alone and skips the Codex bullet. Line 1 of the tier file is the tool output, line 2 `repo <absolute repo path> base <baseline sha>`; each brief quotes both, and every report names the final head as its gate candidate. A correction is a new local commit on the same branch; the baseline stays the recorded one. Cheap search: an Opus auditor returns named suspicions (the claim and the file or symbol); the orchestrator sends each to `local-docs-explorer` (Haiku) for lookups or a Sonnet agent when a command must run, then resumes the auditor with the evidence.
   - `validator`: reads the brief, runs the validators, gives PASS or FAIL per check and per `S#`.
   - Codex in read-only critical mode through the `codex-audit` tool (`catalog/tools.md`): hunts bugs, under-detailed plans and information gaps. The tool takes the arguments of `codex exec`.
     ```bash
     node "$KAIZEN_ROOT/tools/codex-audit/codex-audit.mjs" -c model_reasoning_effort=high -s read-only -C <workspace> --skip-git-repo-check -o <report.md> "<brief>" < /dev/null
     ```
     The tool uses the default account and retries once on the second account only when the first is out of quota; the report says which account ran. Fill the brief from [code-reviewer.md](code-reviewer.md). Give the packet, because Codex cannot read worktree git history. The packet skips `.env*` and other sensitive paths; the brief must not include them. `< /dev/null` is required in background runs, or the call hangs.
   - If the tool exits 3 (`FALLBACK critic <reason>`: Codex unavailable, both accounts out of quota, or `KAIZEN_SECOND_AUDITOR=critic`), run the `critic` agent in a fresh context instead, briefed with only the packet path, repo, baseline, candidate and reason (`method/judges.md`); its report is `audits/<task>-codex.md`, since it fills the Codex slot. Record the substitution. If no independent model is available, the task stays pending validation and the owner is told.
   - **Risk panel.** When the task's risk tier is high (its risk flag is high, or the command below prints `TIER high`), also run three read-only reviews from the same packet, one lens each (correctness, security, tests): `validator` agents in fresh contexts, each brief the auditor brief plus `Lens: <lens>; run the spec and policy stage, then only this lens; list the other lenses as skipped (panel) in the coverage line`. Reports: `audits/<task>-panel-<lens>.md`, with the schema and the gate; their findings join step 4.
     ```bash
     node "$KAIZEN_ROOT/tools/risk-tier/risk-tier.mjs" --repo <repo> --base <baseline> --head <commit> [--raise high]
     ```
     Pass `--raise high` when the flag is high; a plan can raise the tier, never lower it. Without `--head` the tool judges the working tree. With no tier file the task is medium, or high when its flag is high or the packet hits a high pattern.
3. **One report per auditor**, saved with the task (`audits/<task>-validator.md`, `audits/<task>-codex.md`).
4. **Filter.** Merge duplicate findings, then send every serious one (it would reopen or block the task) in a single batch to `finding-verifier`, with their `where` snippets and the packet path, never the feature document. It starts from "this finding is false".
   - CONFIRMED (reproduced or traced to file:line) reopens the task.
   - REFUTED is listed with its reason.
   - UNPROVEN does not block; it goes to the log as a follow-up.
   - A staged audit whose stopping finding is REFUTED or UNPROVEN runs its skipped quality lenses on the same packet before the task closes.
   - If `finding-verifier` is unavailable or fails, the task stays pending validation, never approved.
   - The orchestrator writes each round's verdicts file, `audits/<task>-verdicts-r<n>.md`, always with its round number (the first reports are round 1, a report named `-r<n>` is round `n`, a bare recheck is round 2): the verifier's report when one ran, ending with the `kaizen-findings` block (`agents/finding-verifier.md`), with one more `UNVERIFIED` line for each merged finding not sent to it, or `none` when there was no finding. Name each source by its auditor key: `validator`, `codex`, `recheck` (a recheck auditor, whatever agent ran it), `verifier`, `critic`, `panel` or `panel-<lens>`; a finding you raised yourself is `hub` or `orchestrator`, a source only, with no zero row. The block is the last thing in the file. Name the audited candidate in the task row's Detail cell as `delivered: <sha or digest>`.
   - The close hook writes the finding and audit rows from these files only on an item whose `metrics/close-gate.json` is usable, for a task dated on or after its `since`, with `KAIZEN_COMPLIANCE` not `off`: record none by hand there. When the hook prints `failed` for the findings it wrote no close row and tries again at the next stop: clear the cause and stop again, and record nothing by hand. When it prints `would refuse`, and in any other case, the next two bullets are how the rows get written.
   - Record one `finding` ledger row per merged finding: the verifier's entries with their verdict, the merged findings not sent to it as `UNVERIFIED`, numbered after the verifier's last `U<n>`, never reusing one.
   - Then run `node "$KAIZEN_ROOT/tools/metrics/metrics.mjs" findings <item> --task <task> --round <n> --record`; after it, record a zero `audit` row (`node "$KAIZEN_ROOT/tools/metrics/metrics.mjs" record <item> audit task=<task> round=<n> auditor=<name> reported=0 unique=0 confirmed=0 refuted=0 unproven=0 found_confirmed=0`) for an auditor with no findings; with no findings at all, record only the zero rows.
5. **Decide and log.** The orchestrator decides which changes are needed and logs why, as `N reported, M unique, K confirmed`. One correction batch sends every confirmed fix to the worker, then one recheck limited to those findings (`review-validator` fits); when an audit stopped at a failed spec or policy rule, the recheck also runs its skipped quality lenses over the whole diff. A second correction runs only when the same finding still fails; after that the task stays `partial` with the open finding named.
6. **Report to the owner:** verdict per `S#`, confirmed findings, anything pending.

An auditor FAIL is input, not a verdict: it becomes findings, and only confirmed findings reopen the task. If the auditors disagree with the plan or the specs, say so; the orchestrator rules on it.
