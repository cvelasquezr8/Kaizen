# Risk flag
Read when: Setting a risk flag, the challenge step
Core rule: CORE.md, Planning gate. The plan it feeds: `method/planning.md`.

## Risk flag
(guidance) Every task carries one flag, `normal` or `high`, set when the plan is written. Item lane: `risk normal` or `risk high: <trigger or signal>` in the task's Detail cell. Change lane: one line in the short plan. A plan that wants three separate lens agents writes its flag as `risk high, three-agent panel`.
A task is high when any of these holds; otherwise it is normal. No scores, no self-rating.
- Trigger: it touches money, auth or security, sensitive data, stored data or a migration, an irreversible operation, an external service, a timeout, per-environment config, a public contract, concurrency or deploy.
- Uncertainty: a rule it rests on is OWNER-SAID, ASSUMED or GAP; its VERIFIED evidence comes from another environment or is older than the last change to what it describes; a contradiction was found; it is the first item in that module.
The flag only goes up. A signal found later (a contradiction, a new gap, a trigger in the diff) raises the task to high, with a Log line (Change lane: said in chat). Nothing lowers it.
High adds work: its own `## Risks` entry (Change lane: in the short plan) with the trigger or signal, the pre-mortem answer and the rollback. Normal removes nothing from Done means.
Environment questions: a high task that calls an external service, sets a timeout or reads per-environment config answers them in its `## Risks` entry (Change lane: in the short plan), with evidence for each environment it runs in: where each URL or endpoint origin comes from, the timeout at each layer (client, server, proxy, provider), and the real latency where the owner authorized a measure. No production access. An unanswered question is a GAP that blocks the task; it is never filed as a residual risk. One exception, only on the owner's explicit refusal of a latency measure (no answer stays a GAP; the agent never decides it alone): the real latency figure becomes a residual-risk entry naming who accepted and when, why it was not measured, what is known (timeout per layer, Development latency) and the response if it fails in production (rollback or alert); URL origins, timeouts per layer and the behavior under a simulated timeout in Development stay executable validators.
Confirmed risks: a risk is confirmed when evidence shows it can happen in an environment the task runs in. Each confirmed risk of a high task that the orchestrator can reproduce becomes an executable validator before delivery, written by a worker; an existing test is reused. One that cannot be reproduced gets a residual-risk entry in `## Risks` with its evidence, and the owner decides. Declaring a risk not reproducible is never a way to skip its validation: the entry says why, and the plan judge or any auditor can object. Never raise a timeout without first finding the correct behavior.

## Challenge step
(in part) When an uncertainty signal (Risk flag) appears, in discovery or later, challenge each VERIFIED rule the affected tasks rest on, with evidence and no new agents:
- Limits: when does it stop holding (other values, states, configs)?
- Environment: is it from another environment, or older than the last change to what it describes? Re-verify it where the task runs, or retag it ASSUMED.
- Data: does read-only data contradict it? Cite the query and result.
A counterexample is a contradiction: the rule becomes a blocking GAP until the owner decides which holds. A limit becomes a spec question or a gap. Log one line per rule.
