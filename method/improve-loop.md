# Improve loop
Read when: An owner correction, a CONFIRMED finding, improving the method

Core rule: see CORE.md, Learning. No new lesson goes into CORE.md.

Sources (paraphrased, not copied):
- Harness2, Propose-Probe-Compose: https://github.com/google-research/harness2
- A video on a self-improving agent harness (local transcript, Spanish, owner's copy). Its one line worth keeping: "se apunta lo que se ha probado que funciona".

Idea: a rule is not kept because it sounds right. It is kept because the same task, run again with the change, comes out better. The model weights never change; only the harness does (prompts, skills, scripts, hooks, memory).

## Signals
Run the loop only on one of these:
- an owner correction;
- a CONFIRMED finding (see `method/judges.md`);
- a task that needed more than one fix.

No signal, no loop. Do not run it for taste or for fun.

## Trace
The orchestrator keeps the trail of the worker run that failed. Record:
- commands that failed;
- files opened that were not needed, and files that should have been opened and were not;
- documentation or brain pages read but not applied;
- retries and rework, and where the defect was found (worker, validator, auditor, owner).

Had the worker done these right the first time, the result would have been better. Today nobody reads this trail; the loop does.

## Editors
Two editors read the trace and the final result, then propose harness changes.
- Process editor: how the agent worked (order of steps, skipped checks, wasted reads).
- Domain editor: business logic and brain (a missing rule, a wrong doc, a gap that should have been registered).
- Both are blind to the hidden score and to the judge's tests (`method/judges.md`). They are never given the orchestrator-only score file.
- Editors never receive the final diff or any file that contains the judge's tests; give them the trace and the brief only.
- They propose harness edits only: a skill text, a script, a hook, a brain page. They never edit product code and never decide.
- Each proposal states the failure it fixes and the evidence from the trace.

## Probe
Test each proposal before it is kept.
- Same task, same model, same inputs, with the changed harness; then compare with the first run.
- Compare with the hidden score formula (passed hidden assertions / total x 100, `method/judges.md`) and the validators, never with how the output looks. Record both runs' scores only in the orchestrator-only score file.
- One change per probe, so a gain has one cause.
- Before and after (E6) also compare the `metrics.mjs session` numbers (tokens, cost) of the same task and model.
- A proposal that does not clearly help is not kept. Record that too.
- Run the probe in an isolated copy or temp folder; never on the owner's live data.

## Compose
The orchestrator reads the probe results and decides.
- KEEP_BASE (adopt nothing, keep the harness as it was) is a valid result, not a failure.
- Adopt at most one change per round: one the probe shows helps, with control outcome accept. A second helpful one waits for a later round.
- Check the adopted change does not contradict an earlier lesson or a rule in CORE.md.
- Write why each change was adopted or dropped. The owner is told only what changed.

## Library
`lessons/` in Kaizen keeps method lessons only, one file per lesson, mirrored to memory (`method/brain.md`). Method vs domain: a method lesson climbs the ladder below (skill, script, hook), never into CORE.md; a domain lesson about a project goes to that project's brain, not here. At most one lesson per loop round is adopted; dropped and deferred ideas get entries too. Core fields: cue, lesson (Change), evidence (Probe result), confidence. Entry format:
- Date.
- Cue: the transcript moment that shows the failure (session, turn or quoted line). A lesson with no cited transcript moment is speculation: log it, do not adopt it. A retirement cites its review data instead (see Retire).
- Signal (which of the three, with a pointer to the task).
- Change (what was edited, and where).
- Probe result: before and after evidence (validator results, findings, fixes needed), same task and model. Score numbers stay in the score file, never in a lesson or in memory.
- Control: a frozen case where the rule must not fire, rerun after the change. Outcome: accept, narrow, refine, keep_old or postpone. Only accept (the rule did not fire) allows adopted; keep_old means dropped; narrow, refine and postpone mean deferred.
- Label: helped, hurt, no-effect or confounded. Default confounded until the probe isolates one cause.
- Confidence: high, medium or low, and why.
- Cost: measured tokens, time and owner questions; a cost not measured is UNKNOWN, never zero.
- Decision: adopted, dropped or deferred.
- Why: so nobody retries the same idea in two months without the evidence.

Read the library before proposing a change; a dropped idea needs new evidence to return.

## Ladder
Put a lesson where it will be followed. Move up only when the lower step was skipped.
1. Skill: a loadable procedure. Example: a worker keeps forgetting to pin existing behavior with a test, so the test-first skill gets an explicit step.
2. Script: code that does the step. Example: the skill was read and skipped, so a script runs the differential check and prints the diff of outputs.
3. Hook: the harness runs the script. Example: the script was forgotten, so a hook on task close runs it.

Text can be ignored. A hook cannot, because it runs in the loop, not in the model. Keep a hook small and safe.

## Retire
Rules, skills, hooks and checks only pile up unless something takes them out. Principle now, mechanism later: no tool runs this review yet.
- Review: periodically look at each rule, skill, hook and check: when it last triggered, what it found (denials, catches, CONFIRMED findings it led to) and what it costs (tokens, time, questions to the owner). It is periodic, not one of the signals above; until a mechanism sets the cadence, it runs when the owner asks.
- Candidate: one that has not triggered or found anything over a stated window, one another control already covers, or one that costs more than it catches.
- Retiring needs evidence and the owner's OK. The orchestrator proposes, with the data and its window; it never retires on its own.
- Security controls are never retired for finding nothing: a guard that never fires may be why nothing happened. One goes only when another control covers the same risk or the risk is gone, still with evidence and the owner's OK.
- A retirement is a library entry like any lesson, with three differences: Signal names the review and its window; Decision is `retired`, with the owner's words; Probe result is the evidence (the same task with and without the rule when it shapes output, otherwise why no probe applies). A retired rule needs new evidence to return.
- Data a later mechanism reads: the guard log (`logs/guards.jsonl` in the Kaizen home; `node hooks/lib/guard-report.mjs` prints per guard the would-deny count, sessions, the verdicts per rule (an enforce-mode guard logs `deny`, not `would-deny`) and the last would-deny lines), the item ledger (`<item>/metrics/ledger.jsonl`) and `METRICS-REPORT.md` (findings and cost per confirmed finding per auditor), the weekly report (`node tools/metrics/metrics.mjs week`: `WEEKLY-REPORT-<date>.md` and `.json`), the audit reports (which check caught what) and `lessons/` (why a rule was added). Not counted today: how often a skill or method file is read.

## Cost
- A loop costs more tokens per run: an extra worker run, two editors, one probe per proposal.
- Reserve it for the signals above and for work where an error is expensive.
- Read the item's metrics report (`METRICS-REPORT.md`) to pick what to keep and what to drop: a step or auditor with a high cost per confirmed finding is a drop candidate, one that finds many is a keep.
- First lessons are costly. Later runs get cheaper as the library answers more and the probe set stays small.
- Stop when a signal is clear but no change helps; log it and move on.
