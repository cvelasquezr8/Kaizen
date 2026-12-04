---
name: grilling
description: Planning interview. Runs automatically before any plan, spec, design or architecture decision, and when the user asks to be grilled or to stress-test a plan or idea. Rounds of numbered questions, each with a recommended answer, until the user confirms shared understanding.
license: MIT
source: https://github.com/mattpocock/skills
---

# Grilling

Interview the user until you both understand the plan the same way. The questions are the user's decisions: put them, then stop and wait. Do not answer them for the user and do not start the plan, spec or design before the interview ends.

Method: `method/discovery.md`, Question rounds.

Run this before every plan, spec or design decision, small tasks included. When the work is already understood, the round is short: confirm the outcome, the scope and the validators, then stop and wait.

Map the topic as a design tree: each decision branches into the decisions that hang off it.

## Rounds

The frontier is every decision whose prerequisites are already settled, so you can ask it now without guessing at answers you have not heard.

1. Ask the frontier in one round of about five questions; split a larger frontier across rounds, most blocking first. Number each question and give your recommended answer.
2. Stop. Wait for the answers.
3. Settled decisions move the frontier outward. Recompute it and ask the next round. A question that depends on another question still open in this round belongs to a later round.

Write questions in the user's language. Word each one so that "yes" accepts your recommended answer.

Round format:

```
**Q1 - <question title>**: <question body; may be several paragraphs, including choices>

Recommended: <your answer, with the reason in one line>

---

**Q2 - <question title>**: ...
```

## Facts versus decisions

Finding facts is your job: files, tools, existing behavior, versions. Look them up, or send a read-only explorer subagent with a fresh context when the lookup is long. Do not ask the user for anything you can look up. Do not block on a running lookup: only the questions that depend on it wait, so ask the rest of the frontier now.

Decisions are the user's. Put each one to them and wait. An answer about existing behavior is `OWNER-SAID` until verified; a decision about desired behavior is a spec (`method/discovery.md`, Claim tags).

## Done

The interview is done when the frontier is empty: every branch visited, nothing left silently assumed. Ask the user to confirm that you reached a shared understanding, and act only after they confirm.

Then record the outcome where the plan lives. In the ODD flow, each settled decision becomes a numbered `S#` spec in the task document, quoting the user's own words, and the rounds go to the Log. Hand the result to `writing-plans`.
