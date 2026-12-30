# Retirement review: first review of rules and components that are not practiced

- Date: 2026-12-15
- Cue key: unpracticed-rules-review
- Cue: review data, not a transcript moment (a retirement cites its review data): the practice census and the liveness census of the method found rules with no practice record, components that never ran after their trigger, guard hooks that crash or time out, and guard rules that only log.
- Signal: periodic retirement review, the first one; window 2026-12-01 to 2026-12-15 for the census and liveness evidence, guard log from its first row to the snapshot. Next window: see Why.
- Evidence: 93 candidates: 34 rules from the practice census (Practiced no, or a fix that proposes retiring), 37 components from the liveness census (30 dormant, 7 broken), 22 guard rules whose installed mode is log and that flagged calls in the window. Biggest costs: the broken guard hooks blocked calls on crash or timeout (51 blocked calls for one guard in one week); guard rules in log mode flagged up to 683 calls each, so turning them on as they are would flood the owner with asks.
- Change: none applied. Each candidate got one decision with its data (last trigger, what it found, cost) in the review document of the work item that ran it. Every merge and the three open rewords wait for the owner.
- Probe result: no probe applies: no rule text or behavior changed; the review only proposes. Each proposal, once the owner approves it, ships through its own task with its own validator.
- Control: the decision rules were checked by a script on every row: a broken component is repaired, a security control is never retired for finding nothing, a rule that is not practiced is never kept as it is, and every retire or merge waits for the owner. Outcome: postpone (no change is adopted until the owner decides).
- Label: confounded (no probe ran).
- Confidence: medium: the counts come from logs and censuses; whether a guard flag is a true catch was not labeled, and two weeks is short for on-demand rules.
- Cost: UNKNOWN (the review's own ledger rows hold its tokens and time).
- Decision: deferred: every retire and merge below is proposed and waits for the owner; reinforce and repair decisions become board tasks; nothing is retired yet.
- Why: so the method stops claiming what it does not do, and so nobody proposes the same retirement again without new data. Next review 2027-01-15, window 2026-12-16 to 2027-01-14.

Totals: candidates 93; retire 0, merge 17, reword 10, reinforce 54, repair 7, keep 5; owner OK pending 20

## What the review found
- Retire outright: none. Each candidate either needs a stronger mechanism, or another control already does its job.
- The single strongest fix is one close check per task (ledger rows, audits, lessons, plan judge total, teach-back, memory mirror): the task that builds it owns 16 rows, 9 of them through the close check itself.
- Guard rules in log mode are right in intent but noisy: most flags come from approved places (the notes repo branch, the agent's own temp folders, paths the read-only helpers need). Allowlist those, then enforce or ask.
- Skills that restate a method file, or that another live skill, a live check or a plugin already carries, did not run when their trigger happened: the method text was followed instead. Merging them removes a dormant copy without losing a rule.
- On-demand skills whose trigger never happened in two weeks are kept with a re-review date; silence is not evidence against them.

## Proposed merges (owner OK pending)
- `census:CORE:Research to the brain inbox, unknowns to its gaps list`: into the business brief and the gap register.
- `census:method/brain.md:Inbox and gaps: inbox and gaps files`: into the business brief and the gap register.
- `census:method/improve-loop.md:Compose: adopt at most one change`: into the Library decision field, moving its contradiction check with it.
- `census:Workspace AGENTS.md:A missing DB variable is reported to the owner`: into the database helper's own message.
- `census:Workspace AGENTS.md:Versioned company env files are accepted; never remind, never print the values`: into the Secrets section of the safety method file.
- `liveness:tool:worktree`: into plain `git worktree` and the Worktrees rules.
- `liveness:skill:cognitive-doc-design`: into the method file, live skill, live check or plugin named in the review.
- `liveness:skill:executing-plans`: into the method file, live skill, live check or plugin named in the review.
- `liveness:skill:handoff`: into the method file, live skill, live check or plugin named in the review.
- `liveness:skill:plan-feature`: into the method file, live skill, live check or plugin named in the review.
- `liveness:skill:ponytail`: into the method file, live skill, live check or plugin named in the review.
- `liveness:skill:requesting-code-review`: into the method file, live skill, live check or plugin named in the review.
- `liveness:skill:skill-creator`: into the method file, live skill, live check or plugin named in the review.
- `liveness:skill:skill-improver`: into the method file, live skill, live check or plugin named in the review.
- `liveness:skill:skill-registry`: into the method file, live skill, live check or plugin named in the review.
- `liveness:skill:work-unit-commits`: into the method file, live skill, live check or plugin named in the review.
- `guard:danger-guard:push`: into the publish guard's push rule, which enforces the same action.

## Proposed rewords (owner OK pending)
- The feature document rule: one plan file per task with every section, plus the item board, is a valid form.
- The loop editors: optional, used when a proposed lesson changes a skill or hook and gets a probe.
- The grilling skill: when the owner has delegated decisions, write each question with its recommended answer into the plan log.
