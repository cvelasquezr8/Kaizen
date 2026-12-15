---
name: decision-challenge
description: Challenge an irreversible choice before it is made. The decision is rewritten as bare numbered claims with the author's confidence stripped, a challenger that did not author it attacks each claim, and the verdict is PROCEED, HOLD or REDESIGN, two cycles max, then the owner. Use before deleting or migrating data, changing a shared schema or a public contract, publishing or sending anything outward, rewriting git history, switching a guard rule to enforce, or adopting a hard-to-remove dependency, and when the owner asks to challenge or stress-test a decision. Not for reversible changes covered by tests, plan approval (plan judge) or finished-work review (requesting-code-review).
---

An irreversible choice gets one adversarial pass before anyone acts on it. The author's certainty is not evidence: the challenger sees claims, not conviction. Method: `method/judges.md` (auditors), `method/discovery.md` (claim tags).

## When
- Before an action that cannot be undone or costs a lot to undo: deleting or migrating stored data, a shared schema change, a public API or file contract others consume, publishing, sending or pushing anything outward, rewriting git history, switching a guard rule to enforce, adopting a dependency or vendor that is hard to remove.
- The owner asks to challenge, stress-test or second-guess a decision.
- Not for: a reversible change covered by tests (do it), approving a plan (plan judge, `method/planning.md`), reviewing finished work (`requesting-code-review`).

## Roles
- The author (usually the orchestrator) frames the decision and changes it between cycles.
- The challenger is a model that did not author the decision: the `validator` agent in read-only critical mode, or Codex through `codex-audit` (`method/judges.md`). Never the author.
- The owner decides product and business questions and every blocking item still open after cycle 2.

## 1. Frame
Write in the record: the decision in one sentence, what makes it irreversible (what is lost, or what undoing costs), the alternatives considered, and by when it must be decided.

## 2. Strip author confidence
Rewrite the case as numbered bare claims C1..Cn before the challenger sees it.
- Strip author confidence: remove confidence words (clearly, obviously, surely, "we verified"), scores, the author's recommendation and who wrote it. A claim states a fact or a prediction, nothing else.
- Tag each claim VERIFIED (with its evidence, environment and date), OWNER-SAID, ASSUMED or GAP, and mark it load-bearing when the decision would change if the claim were false.
- Every frame carries the load-bearing claim "no reversible alternative reaches the same outcome at acceptable cost".
The challenger gets only the frame, the stripped claims and the evidence pointers.

## 3. Attack each claim
The challenger attacks every claim, load-bearing first, and starts from "this claim is false". For each claim it writes:
- a concrete scenario in which the claim is false;
- an evidence check: a command and its output, a `file:line`, or a read-only data query (never a write, never `.env*`);
- the cost if the claim is wrong.
Each claim ends HOLDS (the evidence survives the attack), BROKEN (counter-evidence found) or UNPROVEN (no evidence either way). An OWNER-SAID claim about business logic is attacked like any other: the owner may be new to the domain.

## 4. Verdict
Exactly one verdict, by precedence:
1. REDESIGN when any load-bearing claim is BROKEN. A reversible alternative that exists breaks the frame's no-reversible-alternative claim, so it lands here too.
2. HOLD when no load-bearing claim is BROKEN and any load-bearing claim is UNPROVEN: close each named gap (look it up, probe it read-only, or ask the owner), then run cycle 2.
3. PROCEED when every load-bearing claim HOLDS.

## 5. Two cycles max
- Cycle 1 runs on every claim. After HOLD or REDESIGN the author closes the gaps or changes the decision, and cycle 2 runs.
- Cycle 2 attacks only changed and new claims; an unchanged claim keeps its cycle-1 result unless its evidence changed.
- The cycle-2 brief gives the challenger the cycle number, the cycle-1 claims table and the ids of the changed and new claims, and it attacks only those ids. The author merges the results into the full claims table and takes the verdict over every claim, retained results included.
- There is no third cycle: anything but PROCEED after cycle 2 goes to the owner as a blocking decision, with the record.

## 6. Queue the open decisions
Every decision still open goes into the decision queue (the item's board or Log) as one of two kinds:
- `blocking`: work that depends on it stops until it is answered. HOLD or REDESIGN in either cycle, and any product or business question, are blocking: the author answers a cycle-1 HOLD or REDESIGN with cycle 2; the owner answers every product or business question and anything still open after cycle 2. Relay an owner's blocking decision whole (`method/execution.md`, Blocking choices).
- `review-after`: work goes on and the owner reviews it later. PROCEED with UNPROVEN claims that are not load-bearing is review-after; each such claim is logged as a follow-up.

## Record
Save the record with the task's audits (for an Item: `audits/<task>-decision-challenge.md`): the frame, a claims table (id, claim, tag, load-bearing, attack scenario, evidence, result), the verdict, the cycle (1/2 or 2/2) and the queue kind. Log the verdict in the task Log and save memory.

## Boundaries
- PROCEED never replaces the owner's confirmation of a destructive, irreversible or outward action; it only means the case survived the challenge. Ask the owner as before.
- The challenger never decides product or business questions; a BROKEN business claim goes to the owner.
- The challenger never edits files and never runs a write.

## Challenger brief
```
Read-only. You did not write this decision. Start from "each claim is false".
Decision: <one sentence>. Irreversible because: <...>. Alternatives: <...>.
Cycle: <1 or 2>. Cycle 2 only: the cycle-1 claims table <...>; attack only <changed and new claim ids>.
Claims (stripped): C1 <claim> [tag, load-bearing yes/no, evidence pointer] ...
For each claim: a scenario where it is false, an evidence check (command and output, or file:line), the cost if wrong, and the result HOLDS / BROKEN / UNPROVEN.
Return the claims table, then the verdict over the full table (cycle-1 results kept for the claims you did not attack) by precedence: REDESIGN (any load-bearing BROKEN), else HOLD (any load-bearing UNPROVEN), else PROCEED.
Never edit, never run a write, never read .env files.
```
