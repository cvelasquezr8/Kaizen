# Lessons
Read when: Recording, placing or retiring a lesson
Core rule: CORE.md, Learning. The loop: `method/improve-loop.md`; its signals are in the Signals section.

## Library
`lessons/` in Kaizen keeps method lessons only, one file per lesson (`YYYY-MM-DD-<name>.md`), mirrored to memory (`method/brain.md`). Routing: a method lesson goes here and climbs the ladder below (skill, script, hook), never into CORE.md; a project lesson goes to that project's own rules (`.kaizen/overrides.md` in its root, else the item folder) or, when it must be a skill, script or hook, with the owner's OK into the store of this machine (Ladder), not here. Every `Lesson:` line of an item Log gets a routing row; `node checks/check-lessons.mjs <item>` proves it (`lessons/README.md`). At most one lesson per loop round is adopted; dropped and deferred ideas get entries too. Core fields: cue, lesson (Change), evidence (Probe result), confidence. Entry format: (not yet practiced)
- Date.
- Cue key: one slug that names the failure, the same in every lesson about it.
- Next step: needed from the second lesson of a key: `script:`, `hook:` or `none:` with a path, "to build" or a reason.
- Cue: the transcript moment that shows the failure, or the moments that show the repetition (session, turn or quoted line). A lesson with no cited transcript moment is speculation: log it, do not adopt it. A retirement cites its review data instead (see Retire).
- Signal (which one, with a pointer to the task).
- Evidence: what the cue shows (log lines, outputs), before any probe.
- Change (what was edited, and where).
- Probe result: before and after evidence (validator results, findings, fixes needed), same task and model. Score numbers stay in the score file, never in a lesson or in memory.
- Control: a frozen case where the rule must not fire, rerun after the change. Outcome: accept, narrow, refine, keep_old or postpone. Only accept (the rule did not fire) allows adopted; keep_old means dropped; narrow, refine and postpone mean deferred.
- Label: helped, hurt, no-effect or confounded. Default confounded until the probe isolates one cause.
- Confidence: high, medium or low, and why.
- Cost: measured tokens, time and owner questions; a cost not measured is UNKNOWN, never zero.
- Decision: adopted, dropped or deferred.
- Why: so nobody retries the same idea in two months without the evidence.

Each task records what it taught in its item ledger, as a `lesson` row (`task`, `note`): `none`, `kaizen:<file>`, `project:<file>` or `dropped:<reason>`. `none` after a signal is refused by the close check, which shows the gap with the command that records the row. For this row a signal is a confirmed finding, any `correction` row or any `owner-correction` row, which is not the list of what starts the improvement loop. `metrics report` shows the coverage. (in part)

A new rule of the owner, also one saved in memory, gets an `owner-correction` row with the task it came from. The Stop hook asks for the row when a message starts with the fixed word `corrección`; the orchestrator still records a correction without the word. (guidance)

Read the library before proposing a change; a dropped idea needs new evidence to return. (guidance)

## Ladder
(not yet practiced) Put a lesson where it will be followed. Move up only when the lower step was skipped. The cue key counts how often a cue came back, and a second lesson of one key names the next step up.
1. Skill: a loadable procedure. Example: a worker keeps forgetting to pin existing behavior with a test, so the test-first skill gets an explicit step. After a commit that changes the `SKILL.md` of a skill with cases in `evals/skills`, ask the owner whether to run its evaluation, with its cost, and record his answer with `decide` (`tools/skill-eval/README.md`).
2. Script: code that does the step. Example: the skill was read and skipped, so a script runs the differential check and prints the diff of outputs.
3. Hook: the harness runs the script. Example: the script was forgotten, so a hook on task close runs it.

Text can be ignored. A hook cannot, because it runs in the loop, not in the model. Keep a hook small and safe.

The same three steps hold inside one project, for that project only: once `link` has registered its folder, each step is written with `node tools/project/project.mjs add` and the owner's words, and `remove` retires it. Limits: the store is on this machine only, has no backup, and its skills and scripts are listed at the start of a session, not in the `/` menu.

## Retire
Rules, skills, hooks and checks only pile up unless something takes them out. Principle now, mechanism later: no tool runs this review yet; the first one ran on the owner's order: `lessons/2026-12-15-rule-retirement-review.md`. (in part)
- Review: periodically look at each rule, skill, hook and check: when it last triggered, what it found (denials, catches, CONFIRMED findings it led to) and what it costs (tokens, time, questions to the owner). It is periodic, not one of the signals in `method/improve-loop.md`; until a mechanism sets the cadence, it runs when the owner asks. (in part)
- Candidate: one that has not triggered or found anything over a stated window, one another control already covers, or one that costs more than it catches. (in part)
- Retiring needs evidence and the owner's OK. The orchestrator proposes, with the data and its window; it never retires on its own.
- Security controls are never retired for finding nothing: a guard that never fires may be why nothing happened. One goes only when another control covers the same risk or the risk is gone, still with evidence and the owner's OK.
- A retirement is a library entry like any lesson, with three differences: Signal names the review and its window; Decision is `retired`, with the owner's words; Probe result is the evidence (the same task with and without the rule when it shapes output, otherwise why no probe applies). A retired rule needs new evidence to return. (guidance)
- Data a later mechanism reads: listed in `lessons/README.md`, Retirement data.
