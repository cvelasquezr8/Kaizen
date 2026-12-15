---
name: plan-feature
description: Feature planning combo. Runs grilling, then discovery, then writing-plans before any implementation, and stops at an approved feature document. Use when starting a new feature, "plan-feature", or designing a solution.
---

# Plan Feature - Full Combo

Method: `method/discovery.md` (the gate) and `method/planning.md` (the document). This is the Item-lane planning gate.
Run ALL phases in the order listed. Announce each phase before starting it. Write no code until the plan is approved.

## Execution order

### Phase 1 - Intent and scope
1. Invoke `grilling` for intent and scope only: the outcome wanted, what is out of scope, who decides what. Facts are looked up in Phase 2, so the shared-understanding confirmation is not asked yet.
   Done when the owner answered the intent and scope questions.

### Phase 2 - Discover
2. Invoke `discovery` (`discovery/SKILL.md`): clean goal, research first (item folders and the brain when one exists, code, read-only data, docs, web), business brief, claim tags, gap register, question rounds, teach-back. It replaces open brainstorming.
   If research opens a real owner decision, ask it as one more `grilling` round.
   Done when all discovery exit criteria hold (`discovery/SKILL.md`, Exit criteria).

### Phase 3 - Write and judge the plan
3. Invoke `writing-plans`: the feature document with Specs in the owner's exact words, Risks, a task table where every task has a validator command and an `Expected:` line, and the paired final-review table.
4. Plan judge: a model that did not write the plan scores it (`method/planning.md`, Plan judge rubric). Approve only at 90/100 or more.

### Phase 4 - UI design (optional, desktop app only, before plan approval)
Run only if the feature has UI and the desktop `design` plugin is installed. Skip silently otherwise. Run these steps before the owner approves the plan.
5. Invoke `design:design-system` - design system consistency.
6. Invoke `design:design-handoff` - handoff spec.
If they change scope, update the affected Specs and tasks and rerun the plan judge. If that happens after approval, reopen the affected tasks and rerun the plan judge (`method/planning.md`, Changing a plan).

### Phase 5 - Owner approval
7. Show the plan to the owner and wait. Approval ends this skill.

## Next
Hand the approved document to `executing-plans`. The orchestrator plans and briefs; a worker writes the code.

## Notes
- Never skip Phase 1 or Phase 3: grilling prevents misalignment, the plan is the contract before code.
- Never add a requirement the owner did not ask for; mark assumptions as `ASSUMED`.

## Add skills to this combo
Edit this SKILL.md and add the skill in the relevant phase.
Example: add `new-skill` to plan-feature in Phase 2.
