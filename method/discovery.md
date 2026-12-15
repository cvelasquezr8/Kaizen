# Discovery
Read when: Starting an Item, research, claim tags, risk flag, gaps, teach-back
Core rule: see CORE.md, Planning gate. This is the gate in full. Nothing is planned until it exits. Templates: `templates/goal.md`, `templates/brief.md`, `templates/gaps.md`. Skills: `discovery` (published in skills/discovery) and, for the question rounds, `grilling`.

## Clean goal
Write it before any research and refine it as facts arrive.
- One sentence: the outcome, not the method.
- Done means: what is observable when it is finished.
- Out of scope: what looks related but is not asked.
- Owner words: the request verbatim, in the owner's language. Never paraphrase.
Do not add a requirement the owner did not ask for. Mark assumptions as assumptions.

## Research first
The owner may be new to the domain, so facts are looked up, not asked. Go in this order and stop when the question is answered:
1. Past work: the item folders, and the brain when one exists (`graphify query`, the index, past briefs and docs). Save new findings to the item folder inbox. Inbox writes happen inside an approved Change or Item; in the Answer lane report research in chat only.
2. Code: read what the system really does. Cite file:line.
3. Read-only data: SELECT-only access in a read-only transaction. Cite the query and the result. Never write.
4. Docs: the project's own docs and library docs.
5. Web: only after 1-4, and from primary sources (official docs, specs, standards, the regulator or vendor). A forum post or blog is a lead, tagged ASSUMED.
Record every source with the finding.

## Business brief
One short page per topic (`templates/brief.md`). Every rule is one line with its evidence: file:line, a query and its result, or a link. A rule with no evidence is OWNER-SAID, ASSUMED or GAP, never plain fact. Keep examples with real numbers; they feed the teach-back and the business doc (`method/docs.md`).

## Claim tags
This is the one definition; other docs link here. Tag every claim about existing behavior, data or rules, in research, briefs, plans and summaries.
- `VERIFIED`: evidence cited, with where and when it was observed: `VERIFIED (Development, 2026-12-15)`; code evidence also names its branch or commit. One without both is refreshed (evidence re-read, both added) before a task rests on it, or becomes ASSUMED.
- `OWNER-SAID`: the owner stated it; not yet checked.
- `ASSUMED`: inferred or from a weak source.
- `GAP`: unknown and needed.
An owner decision about desired behavior that does not exist yet is a spec, not a claim. It goes into Specs verbatim with its date and needs no evidence. Only claims about what exists need verification.
Verify every OWNER-SAID claim: item folder docs (brain if any), then code, then data, then primary docs.
- Evidence agrees: retag VERIFIED and cite it.
- No evidence found: it stays OWNER-SAID. If a task depends on it, it becomes a blocking gap.
- Evidence contradicts: stop. Show the owner's words, the evidence and where it is. Ask which one holds. Do not plan on either side meanwhile, and never correct the owner silently.
No unverified OWNER-SAID claim may sit on the critical path of an approved plan.

## Risk flag
Every task carries one flag, `normal` or `high`, set when the plan is written. Item lane: `risk normal` or `risk high: <trigger or signal>` in the task's Detail cell. Change lane: one line in the short plan.
A task is high when any of these holds; otherwise it is normal. No scores, no self-rating.
- Trigger: it touches money, auth or security, sensitive data, stored data or a migration, an irreversible operation, an external service, a timeout, per-environment config, a public contract, concurrency or deploy.
- Uncertainty: a rule it rests on is OWNER-SAID, ASSUMED or GAP; its VERIFIED evidence comes from another environment or is older than the last change to what it describes; a contradiction was found; it is the first item in that module.
The flag only goes up. A signal found later (a contradiction, a new gap, a trigger in the diff) raises the task to high, with a Log line (Change lane: said in chat). Nothing lowers it.
High adds work: its own `## Risks` entry (Change lane: in the short plan) with the trigger or signal, the pre-mortem answer and the rollback. Normal removes nothing from Done means: validator, two auditors and finding verifier stay.
Environment questions: a high task that calls an external service, sets a timeout or reads per-environment config answers them in its `## Risks` entry (Change lane: in the short plan), with evidence for each environment it runs in: where each URL or endpoint origin comes from, the timeout at each layer (client, server, proxy, provider), and the real latency where the owner authorized a measure. No production access. An unanswered question is a GAP that blocks the task; it is never filed as a residual risk. One exception, only on the owner's explicit refusal of a latency measure (no answer stays a GAP; the agent never decides it alone): the real latency figure becomes a residual-risk entry naming who accepted and when, why it was not measured, what is known (timeout per layer, Development latency) and the response if it fails in production (rollback or alert); URL origins, timeouts per layer and the behavior under a simulated timeout in Development stay executable validators.
Confirmed risks: a risk is confirmed when evidence shows it can happen in an environment the task runs in. Each confirmed risk of a high task that the orchestrator can reproduce becomes an executable validator before delivery, written by a worker; a test that already covers it is reused, not duplicated. One that cannot be reproduced gets a residual-risk entry in `## Risks` with its evidence, and the owner decides. Declaring a risk not reproducible is never a way to skip its validation: the entry says why, and the plan judge or any auditor can object. Never raise a timeout without first finding the correct behavior.

## Challenge step
When an uncertainty signal (Risk flag) appears, in discovery or later, challenge each VERIFIED rule the affected tasks rest on, with evidence and no new agents:
- Limits: when does it stop holding (other values, states, configs)?
- Environment: is it from another environment, or older than the last change to what it describes? Re-verify it where the task runs, or retag it ASSUMED.
- Data: does read-only data contradict it? Cite the query and result.
A counterexample is a contradiction: the rule becomes a blocking GAP until the owner decides which holds. A limit becomes a spec question or a gap. Log one line per rule.

## Gap register
`templates/gaps.md`: one row per unknown (question, why it matters, how to close it, tasks it blocks, state). Close by lookup first; ask the owner only for decisions. A blocking gap stops approval. A non-blocking gap is logged and carried as a follow-up.

## Teach-back
Before approval, explain the business logic to the owner in plain words: short sentences, the owner's language, the glossary terms defined, at least one example with real numbers. Store it in the item folder as the business doc draft (`teach-back.md`, `method/brain.md`). The owner confirms or corrects. A correction is logged verbatim, the brief is updated, and the teach-back repeats until the owner confirms.

## Question rounds
- Numbered questions, each with a recommended answer and a one-line reason.
- Only real decisions: product choices, priorities, accepted risks, business rules no source can settle. Facts go to research.
- Group into rounds the owner can read in one pass (about five). Wait for the answers.
- Log each answer verbatim. An answer about existing behavior is OWNER-SAID until verified. A decision about desired behavior goes to Specs.

## Exit criteria
Discovery exits only when all hold:
- No blocking gap is open, and the challenge step ran wherever an uncertainty signal appeared.
- The owner confirmed the shared understanding (teach-back).
- The brief and teach-back are stored in the item folder, and memory is saved.
- The goal file is complete.
Then write the plan: `method/planning.md`.
