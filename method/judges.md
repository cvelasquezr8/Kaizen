# Judges
Read when: Closing a task, auditors, finding verifier, corrections
Core rule: see CORE.md, Done means. This file adds the detail.
Hidden judge and score: `method/hidden-judge.md`.

## Two auditors
Review follows the risk tier of the commit, computed by `tools/risk-tier` (command in `skills/requesting-code-review` step 2); a plan's risk flag can raise it, never lower it. After the commit, before the audits, the hub writes `audits/<task>-tier.txt` (format in the skill). No auditor wrote the work. (not yet practiced)
- Low (docs and config only): the validator alone, plus the finding verifier for serious findings and the correction rules.
- Medium: the validator and Codex. (in part)
- High: adds the risk panel on top of the validator and Codex: one blind `critic` that applies three lenses (correctness, security, tests) in three separate sections of one report. (in part)
- Risk panel exception: three separate one-lens agents run instead only when the diff touches a guard or the shell parser (`hooks/`, `hooks/lib/`), or when the plan's risk flag asks for it (`risk high, three-agent panel`). (guidance)
- Risk panel record: either way the hub records one `audit` ledger row for the panel round (auditor `panel`) with its reported, unique and confirmed counts. (in part)
- With no tier file, or for uncommitted work, the task is medium, or high when its risk flag is high or the packet hits a high pattern.
- Correction: a new commit, same baseline, tier file rewritten; a higher tier adds its auditors before close. (guidance)
- Change lane: low needs the tool output in the closing record, else medium. (guidance)

1. Independent validator (`validator`, read-only). It reads its brief and the packet, opens another file only to prove a named suspicion (never the whole feature document), runs the validators the orchestrator authorized, and returns PASS or FAIL per check and per spec.
2. Codex, read-only and critical, through the `codex-audit` tool (`catalog/tools.md`). It hunts bugs, under-detailed plans and information gaps. It never edits and never reads `.env*`. It takes `codex exec` arguments.
   - Brief: `skills/requesting-code-review/code-reviewer.md` filled; `agents/critic.md` is only for the Claude fallback (exit 3) and the risk panel. (guidance)
   - Command and accounts: `skills/requesting-code-review` step 2 (`tools/codex-audit/codex-audit.mjs`).
   - Exit 3 (`FALLBACK critic <reason>`; `owner-choice` means `KAIZEN_SECOND_AUDITOR=critic`): run the blind `critic` agent in a fresh context, briefed with only the packet path, repo, baseline, candidate and reason. (guidance)
- The auditors get one packet per task and round (`tools/audit-packet`, command in `skills/requesting-code-review` step 1), kept outside the worktree: quoted specs, each validator's output with its exit code, changed files and diff (untracked files included, no secrets). Over its size cap, narrow `--sections` or split the task. (in part)
- Policy: the packet quotes the repo's `.kaizen/overrides.md` or each `--policy <file>`; a breach counts like an unmet spec (guidance)
- Each brief names the owner's request quoted verbatim, the packet path, the baseline commit and the candidate. (in part)
- The launch of a tagged auditor looks for the packet, named by its absolute path in the brief or in a `.md` or `.txt` file the brief names (`quota-guard`, rule `packet`, records only today). A push of code to main looks for a green result of the whole suite on that commit (`publish-guard`, rule `suite`, records only today).
- One report per auditor per task, schema and gate per `checks/check-auditor-prompts.mjs`, to the orchestrator, who rules and logs why. Auditors report any scratch folder they made; the orchestrator removes it. (guidance)

## Finding verifier
Agent `finding-verifier`, read-only, starts from "each finding is false". It gets only the merged findings with their `where` snippets and the packet path, never the feature document.
1. Merge duplicates (one defect, many wordings). (guidance)
2. Send the serious findings (would reopen or block the task) in one batch. (guidance)
3. Verdicts: CONFIRMED (reproduced with a command and its output, or traced to `file:line`; only this reopens), REFUTED (listed with its reason), UNPROVEN (does not block; logged as a follow-up). (guidance)
4. An auditor FAIL is input, not a verdict: it becomes findings. (guidance)
5. Log the count: `N reported, M unique, K confirmed`. N counts every listed finding, advisories included.
6. If the auditors disagree with the plan or specs, the orchestrator rules and logs why. (guidance)
7. Plan judge findings go to the verifier the same way: every finding with `cuts:`, not only serious ones, in one batch; the plan and cited evidence are the packet; verdicts feed `plan-lint --score <report> --verdicts <file>`.
8. A task's verdicts file, `audits/<task>-verdicts-r<n>.md`, ends with a `kaizen-findings` block, from which the close hook writes the finding and audit rows on an item with the close gate switch, for a task dated on or after its `since`, with compliance not `off`. (in part)

## Corrections and recheck
- One correction batch fixes every CONFIRMED finding. The worker is told which findings to fix and nothing else. (guidance)
- One recheck, limited to those findings (`review-validator` fits). No new full sweep. (guidance)
- An audit that stopped at a failed spec or policy rule skipped its quality lenses: its recheck also runs them over the whole diff; if that finding is REFUTED or UNPROVEN, the auditor runs them on the same packet before the task closes. (guidance)
- A second correction runs only when the same finding still fails. A new finding never earns one. (guidance)
- Still open after that: the open finding is named and any real owner decision is asked. Independent work continues. (guidance)
- Probes an auditor returns are test requirements; the worker adds them as regression tests. (guidance)
- Close step: `tools/compliance/compliance.mjs` checks the Done-means artifacts; a task counts as closed only when it prints `PASS <id>`. The `task-close-check` hook runs it on every recorded close; with `KAIZEN_COMPLIANCE` unset (log) a gap is only recorded, `enforce` blocks the close, `off` skips it. (in part)

## Unavailable auditors
- Validator, second auditor or finding verifier unavailable or failed: the task is pending validation, never approved. Tell the owner. (in part)
- `partial` and `pending validation` are results, not task states. In the task table show the row as `blocked` (waiting on an auditor, or on an open finding) or `in progress` (checks still running), with the result and its reason in Detail. (guidance)
- Serious findings that were not verified keep the task pending. (in part)
- Never write PASS that nobody observed. Never retry without end.
- Partial proof forbids claiming the affected work done; independent tasks go on. (in part)
