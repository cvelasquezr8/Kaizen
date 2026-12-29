# Lessons
Read when: Recording, placing or retiring a lesson
Core rule: CORE.md, Learning. The loop: `method/improve-loop.md`; its three signals are in the Signals section.

## Library
`lessons/` in Kaizen keeps method lessons only, one file per lesson, mirrored to memory (`method/brain.md`). Routing: a method lesson goes here and climbs the ladder below (skill, script, hook), never into CORE.md; a project lesson goes to that project's own rules (`.kaizen/overrides.md` in its root, else the item folder), not here. Every `Lesson:` line of an item Log gets a routing row; `node checks/check-lessons.mjs <item>` proves it (`lessons/README.md`). At most one lesson per loop round is adopted; dropped and deferred ideas get entries too. Core fields: cue, lesson (Change), evidence (Probe result), confidence. Entry format:
- Date.
- Cue: the transcript moment that shows the failure (session, turn or quoted line). A lesson with no cited transcript moment is speculation: log it, do not adopt it. A retirement cites its review data instead (see Retire).
- Signal (which of the three, with a pointer to the task).
- Evidence: what the cue shows (log lines, outputs), before any probe.
- Change (what was edited, and where).
- Probe result: before and after evidence (validator results, findings, fixes needed), same task and model. Score numbers stay in the score file, never in a lesson or in memory.
- Control: a frozen case where the rule must not fire, rerun after the change. Outcome: accept, narrow, refine, keep_old or postpone. Only accept (the rule did not fire) allows adopted; keep_old means dropped; narrow, refine and postpone mean deferred.
- Label: helped, hurt, no-effect or confounded. Default confounded until the probe isolates one cause.
- Confidence: high, medium or low, and why.
- Cost: measured tokens, time and owner questions; a cost not measured is UNKNOWN, never zero.
- Decision: adopted, dropped or deferred.
- Why: so nobody retries the same idea in two months without the evidence.

Each task records what it taught in its item ledger, as a `lesson` row (`task`, `note`): `none`, `kaizen:<file>`, `project:<file>` or `dropped:<reason>`. `none` after a signal is reported by the close check, and refused once the rule blocks. For this row a signal is a confirmed finding, any `correction` row or any `owner-correction` row, which is wider than what starts the improvement loop. In log mode the gap is written to the compliance log and not shown; `metrics report` shows the coverage.

A new rule of the owner, also one saved in memory, gets an `owner-correction` row with the task it came from. The Stop hook asks for the row when a message starts with the fixed word `corrección`; the orchestrator still records a correction without the word.

Read the library before proposing a change; a dropped idea needs new evidence to return.

## Ladder
(not yet practiced) Put a lesson where it will be followed. Move up only when the lower step was skipped.
1. Skill: a loadable procedure. Example: a worker keeps forgetting to pin existing behavior with a test, so the test-first skill gets an explicit step.
2. Script: code that does the step. Example: the skill was read and skipped, so a script runs the differential check and prints the diff of outputs.
3. Hook: the harness runs the script. Example: the script was forgotten, so a hook on task close runs it.

Text can be ignored. A hook cannot, because it runs in the loop, not in the model. Keep a hook small and safe.

## Retire
Rules, skills, hooks and checks only pile up unless something takes them out. Principle now, mechanism later: no tool runs this review yet; the first one ran on the owner's order: `lessons/2026-12-15-rule-retirement-review.md`.
- Review: periodically look at each rule, skill, hook and check: when it last triggered, what it found (denials, catches, CONFIRMED findings it led to) and what it costs (tokens, time, questions to the owner). It is periodic, not one of the signals in `method/improve-loop.md`; until a mechanism sets the cadence, it runs when the owner asks.
- Candidate: one that has not triggered or found anything over a stated window, one another control already covers, or one that costs more than it catches.
- Retiring needs evidence and the owner's OK. The orchestrator proposes, with the data and its window; it never retires on its own.
- Security controls are never retired for finding nothing: a guard that never fires may be why nothing happened. One goes only when another control covers the same risk or the risk is gone, still with evidence and the owner's OK.
- A retirement is a library entry like any lesson, with three differences: Signal names the review and its window; Decision is `retired`, with the owner's words; Probe result is the evidence (the same task with and without the rule when it shapes output, otherwise why no probe applies). A retired rule needs new evidence to return.
- Data a later mechanism reads: listed in `lessons/README.md`, Retirement data.
