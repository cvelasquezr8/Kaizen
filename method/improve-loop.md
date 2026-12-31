# Improve loop
Read when: An owner correction, a CONFIRMED finding, improving the method

Core rule: see CORE.md, Learning. No new lesson goes into CORE.md.

Sources (paraphrased, not copied):
- Harness2, Propose-Probe-Compose: https://github.com/google-research/harness2
- A video on a self-improving agent harness (local transcript, Spanish, owner's copy). Its one line worth keeping: "se apunta lo que se ha probado que funciona".

Idea: a rule is not kept because it sounds right. It is kept because the same task, run again with the change, comes out better. The model weights never change; only the harness does (prompts, skills, scripts, hooks, memory). (in part)
Recording, placing and retiring a lesson, and the control outcomes: `method/lessons.md`.

## Signals
Run the loop only on one of these: (in part)
- an owner correction; (in part)
- a CONFIRMED finding (see `method/judges.md`); (in part)
- a task that needed more than one fix; (in part)
- something that repeats inside one project, for that project only: Kaizen proposes a skill, a script or a hook of that project, and adds it only with the owner's OK. (guidance)

No signal, no loop. Do not run it for taste or for fun.

## Trace
(not yet practiced) The orchestrator keeps the trail of the worker run that failed, or of the runs that repeat the same work. Record:
- commands that failed;
- files opened that were not needed, and files that should have been opened and were not;
- documentation read but not applied (item folder docs, or brain pages when one exists);
- retries and rework, and where the defect was found (worker, validator, auditor, owner);
- for a repetition: each time the work was done, and what it cost, also when nothing failed.

Had the worker done these right the first time, the result would have been better. Today nobody reads this trail; the loop does.

## Editors
(not yet practiced) Two editors read the trace and the final result, then propose harness changes.
- Process editor: how the agent worked (order of steps, skipped checks, wasted reads).
- Domain editor: business logic and its docs in the item folder or the brain (a missing rule, a wrong doc, a gap that should have been registered).
- Both are blind to the hidden score and to the judge's tests (`method/hidden-judge.md`). They are never given the orchestrator-only score file.
- Editors never receive the final diff or any file that contains the judge's tests; give them the trace and the brief only.
- They propose harness edits only: a skill text, a script, a hook, a doc in the item folder or a brain page. A proposal may be a skill, script or hook of one project (`tools/project`). They never edit product code and never decide.
- Each proposal states the failure it fixes, or the repetition it ends, and the evidence from the trace.

## Probe
Test each proposal before it is kept. (in part)
- Same task, same model, same inputs, with the changed harness; then compare with the first run. (in part)
- Compare with the hidden score formula (passed hidden assertions / total x 100, `method/hidden-judge.md`) and the validators, never with how the output looks. Record both runs' scores only in the orchestrator-only score file. (in part)
- One change per probe, so a gain has one cause. (in part)
- Before and after (E6) also compare the `metrics.mjs session` numbers (tokens, cost) of the same task and model. (in part)
- A proposal that does not clearly help is not kept. Record that too. (in part)
- Run the probe in an isolated copy or temp folder; never on the owner's live data.

## Compose
The orchestrator reads the probe results and decides. (in part)
- KEEP_BASE (adopt nothing, keep the harness as it was) is a valid result, not a failure.
- Adopt at most one change per round: one the probe shows helps, with control outcome accept. A second helpful one waits for a later round. (in part)
- Check the adopted change does not contradict an earlier lesson or a rule in CORE.md. (guidance)
- Write why each change was adopted or dropped. The owner is told only what changed. (guidance)

## Cost
- (guidance) A loop costs more tokens per run: an extra worker run, two editors, one probe per proposal.
- Reserve it for the signals above and for work where an error is expensive.
- Read the item's metrics report (`METRICS-REPORT.md`) to pick what to keep and what to drop: a step or auditor with a high cost per confirmed finding is a drop candidate, one that finds many is a keep.
- First lessons are costly. Later runs get cheaper as the library answers more and the probe set stays small.
- Stop when a signal is clear but no change helps; log it and move on.
