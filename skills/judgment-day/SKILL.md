---
name: judgment-day
description: "Explicit blind dual adversarial review. Two judges, validator and Codex (read-only, through codex-audit), inspect the same frozen target; a worker fixes only what both confirm; at most two fix and re-judgment rounds. Use when asked for judgment day, dual review, adversarial review or juzgar."
license: Apache-2.0
source: https://github.com/Gentleman-Programming/gentle-ai
---

## Activation Contract

Load only when the owner explicitly asks for Judgment Day or an equivalent dual or adversarial review of a concrete target. It is a standalone tool: it needs no review transaction or delivery receipt. It replaces the native lens review for that target, never the auditors of the task's risk tier (`method/judges.md`).
Method: `method/judges.md` (auditors, finding handling), `method/worker-brief.md` (worker brief), `method/safety.md` (git).

## Roles

| Role | Who | Does | Never |
|---|---|---|---|
| Judge A | `validator` (Agent tool, read-only) | one exhaustive sweep, returns findings | edit, delegate, see Judge B |
| Judge B | Codex through the `codex-audit` tool, read-only, critical mode | same sweep, same criteria | edit, read `.env*`, see Judge A |
| Fix worker | `worker` (Sonnet, high effort), briefed by the orchestrator | fixes the confirmed IDs only | review, add findings, commit, decide scope |
| Orchestrator | the planning model (latest Opus) | freezes the target, merges findings, briefs the worker, runs re-judgment, owns git | writes the fixes |

If Codex is unavailable or out of quota on both accounts, or `KAIZEN_SECOND_AUDITOR=critic`, Judge B is the `critic` agent (blind first, then specs; `method/judges.md`); the report says which.

## Hard Rules

- Pick the project skills that match the target and pass the same paths to both judges and the fix worker.
- Build one complete immutable target and freeze it as one audit packet kept outside the worktree: `node "$KAIZEN_ROOT/tools/audit-packet/audit-packet.mjs" --repo <repo> --base <baseline> --spec <feature document> --sections <ids> --run "<validator>" [--policy <file>]... --out <packet.md>` (specs, validator output, changed files and diff; untracked files included, sensitive paths skipped; `--run` commands are POSIX shell). `--base` is the baseline commit. For a commit range, build the packet in a clean detached worktree of the range end (`git worktree add --detach <dir> <range end>`, `method/safety.md` Worktrees), never in a worktree with local changes or untracked files, and `--base` is the commit before the range. Use `--sections` only when the spec lists `- S<n> ` bullets. With no feature document, `--spec` is a scratch file with a `## Specs` heading, the owner's request and the criteria verbatim under it with every line indented by four spaces (an unindented `## ` heading inside would end the section), and no `--sections`. Freeze the packet, the baseline commit and the criteria. Codex cannot read worktree history, so the packet is its input.
- Both judges read the packet first and open another file only to prove a named suspicion, never the whole repo or feature document.
- Launch both judges with identical scope and criteria. Neither sees the other's output. Wait for both; never accept a partial judgment.
- Only the orchestrator merges findings, briefs the fix worker and launches scoped re-judgment.
- Fix only severe findings (CRITICAL) confirmed by both judges. WARNING and SUGGESTION rows stay `info`.
- Permit at most two fix rounds and two scoped re-judgments. Re-judgment sees only the frozen ledger plus the fix delta and may record fix-caused defects.
- The only terminal verdicts are `APPROVED | ESCALATED`. Never reset or extend an exhausted round budget.
- A judgment satisfies no Done-means, commit, push, PR or release gate. A task still closes with the auditors of its own risk tier (`method/judges.md`). Merge and close stay the owner's explicit order.
- Memory check before each launch, one test suite at a time, no polling (`method/runtime.md`, `method/watchdog.md`).

## Decision Gates

| Condition | Action |
|---|---|
| Target unclear | Ask one scope question and stop. |
| Both judges confirm a severe finding | Ask the owner before round-one correction; then brief the fix worker. |
| One judge reports it | Record as suspect and send it once to `finding-verifier` (`method/judges.md`). A CONFIRMED suspect goes to the owner as a finding; it is not auto-fixed, because only findings both judges confirm are fixed. REFUTED and UNPROVEN stay `info`. |
| Judges contradict | Escalate for an explicit owner decision. |
| Scoped re-judgment fails before round two | Orchestrator may launch the final bounded fix round. |
| Any issue remains after round two | Escalate and stop. |

## Execution Steps

1. Build and freeze the target (audit packet, baseline, criteria).
2. Launch both judges against it, in parallel. Codex command shape, with stdin closed (`< /dev/null`, or it hangs in the background):
   `node "$KAIZEN_ROOT/tools/codex-audit/codex-audit.mjs" -c model_reasoning_effort=high -s read-only -C <workspace> --skip-git-repo-check -o <report> "<judge prompt>" < /dev/null`
3. Merge the findings into the frozen ledger. Keep it in the item folder next to the feature document, never in the project repo.
4. Ask the owner before round-one correction; brief the fix worker for the confirmed severe IDs only.
5. Re-judge with both judges, only over the frozen ledger plus the immutable fix delta. Build a new packet for the new frozen target (`--base` the revision before the fix when the orchestrator holds one) and give both judges that packet.
6. Repeat once at most. Then the orchestrator runs the target's validators once and returns the terminal verdict.

## Output Contract

Return target identity, round, confirmed/suspect/contradiction/INFO counts, correction work units, scoped re-judgment result, report paths, which model ran as Judge B, and exactly one final `JUDGMENT: APPROVED` or `JUDGMENT: ESCALATED`.

## References

- [references/prompts-and-formats.md](references/prompts-and-formats.md) - judge prompt, fix worker brief, verdict shape.

Modified for Kaizen from the version in https://github.com/Gentleman-Programming/gentle-ai (Apache-2.0). Notice: `THIRD-PARTY-NOTICES.md` in the Kaizen repo.
