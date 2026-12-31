---
name: discovery
description: "Planning gate of the Item lane: research the system and business rules before any plan, with claim tags, a gap register and a teach-back. Use when starting an Item or researching before a plan, when a business rule may be unknown to the owner, or when opening a new repo (\"discovery\", \"research first\"). Not for a plain question or an Answer-lane lookup. Replaces brainstorming; hands off to writing-plans."
---

# Discovery

Executable checklist of the planning gate. Method: see `method/discovery.md` in the Kaizen repo (`KAIZEN_ROOT`); this file does not repeat its reasoning. Paths such as `templates/goal.md` and `method/` are relative to `KAIZEN_ROOT`. The owner may be new to the domain, so facts are looked up and only decisions are asked. Nothing is planned until the exit criteria hold.

Roles: the orchestrator runs this skill and decides. A read-only subagent (`local-docs-explorer` for local files and docs, `web-researcher` for web or external facts) only fetches facts and returns them tagged. The owner decides product and business questions. Owner rules beat this skill.

## When it applies

- Item lane: always, first step.
- Change lane or Answer lane: skip it. An Answer reports research in chat only and writes no project file.
- A new repo with no setup yet: run step 0 once.

## Steps

Each step ends on its check. Do not start the next step before the check holds.

### 0. New repo setup (only in a repo seen for the first time)
- Read the repo layout, the build and test commands, and the catalog under `KAIZEN_ROOT/catalog/` (skills, agents, plugins, MCP, hooks, tools).
- Propose, in one list, the hooks, MCP servers, skills and tools that fit this repo, each with its catalog row and one reason.
- Check: the list is shown to the owner. Install or create nothing before the owner says yes. Never install what an installed item already covers.

### 1. Clean goal
- Copy `templates/goal.md` into the item folder and fill the copy (never edit the template): one sentence (the outcome, not the method), Done means (observable), Out of scope, Owner words (verbatim, in the owner's language).
- Add no requirement the owner did not ask for. Mark assumptions as assumptions.
- Check: the Owner words section is the request, copied, not rephrased.

### 1a. Someone else's ticket
Only when the work starts from a ticket someone else wrote; skip it for the owner's own request. Rules: `method/discovery.md`, User story.
- Copy the ticket to `ticket.md` in the item folder. Copy `templates/story.md` to `story.md` there, fill it, and tag each criterion with its source.
- Several tickets: one folder each (`method/discovery.md`, User story).
- Ask what the ticket does not say, each question with a recommended answer. A missing who or what for goes in the first question round (step 6) with its recommended answer, also when step 6 would leave that question open. Look up what a source can answer (step 2); a question that depends on an answer or on a fact waits for a later round.
- Wait for the owner to confirm the story before `writing-plans`.
- Check: `story.md` has a source tag on every criterion and a Questions row for every decision the ticket leaves open.

### 2. Research first, in this order
Stop at the first level that answers the question. Record every source next to its finding.
1. Past work: the item folders (`docs/index.md`, past briefs and docs), and the brain when one exists (`graphify query "<question>"`, its index and FAQ). With a code impact map configured (`KAIZEN_BRAIN`), also `node "$KAIZEN_ROOT/tools/brain-impact/brain-impact.mjs" ask <environment> <file or symbol>... --out <item folder>/impact.json --repo [<project>=]<folder>` (a first file or symbol: `node "$KAIZEN_ROOT/tools/brain-impact/brain-impact.mjs" search <environment> <word>...`, by the words of the code; the environment names: `node "$KAIZEN_ROOT/tools/brain-impact/brain-impact.mjs" status`); without it, the item folder and the code as always. New findings go to the business brief and unknowns to the gap register (inside an approved Item only).
2. Code: read what the system really does. Cite `file:line`.
3. Read-only data: SELECT only, in a read-only transaction, through the project's read-only helper. Cite the query and the result. Never write.
4. Project docs and library docs.
5. Web, only after 1-4, from primary sources (official docs, specs, standards, the regulator or vendor). A forum post or blog is a lead, tagged `ASSUMED`.
- Long lookup: send `local-docs-explorer` (local files and docs) or `web-researcher` (web or external facts) with a precise question and ask for tagged findings with sources.
- Check: each finding has a source and a tag.

### 3. Business brief
- One page per topic: copy `templates/brief.md` into the item folder and fill the copy. Every rule is one line with evidence (`file:line`, a query and its result, or a link) and an example with real numbers.
- A rule with no evidence is `OWNER-SAID`, `ASSUMED` or `GAP`, never plain fact.
- Check: no untagged rule; examples use real values.

### 4. Claim tags and owner claims
Tags (definitions: `method/discovery.md`, Claim tags):
- `VERIFIED`: evidence cited, with environment and date: `VERIFIED (Development, 2026-12-15)`.
- `OWNER-SAID`: stated by the owner, not yet checked.
- `ASSUMED`: inferred or from a weak source.
- `GAP`: unknown and needed.

Classify before verifying:
- A claim about what exists (current behavior, data, rules): verify it.
- An owner decision about behavior that does not exist yet: it is a spec. It goes to Specs verbatim with its date and needs no evidence.

Verify every `OWNER-SAID` claim, in this order: item folder docs (and the brain when one exists), code, data, primary docs.
- Evidence agrees: retag `VERIFIED` and cite it.
- No evidence found: it stays `OWNER-SAID`. If a task depends on it, open a blocking gap.
- Evidence contradicts: stop. Show the owner's words, the evidence and where it is. Ask which one holds. Plan on neither side meanwhile. Never correct the owner silently.
- Challenge (`method/risk.md`, Challenge step): when an uncertainty signal appears, test each `VERIFIED` rule the affected tasks rest on for its limits, its environment and date, and a counterexample in read-only data. One not verified again where the task runs becomes `ASSUMED`; a counterexample makes the rule a blocking gap until the owner decides.
- Check: no unverified `OWNER-SAID` claim sits on the critical path.

### 5. Gap register
- Copy `templates/gaps.md` into the item folder and fill the copy: one row per unknown with question, why it matters, how to close it, which tasks it blocks, state (`open`, `closed` with evidence, `follow-up`).
- Close facts by lookup. Ask the owner only for decisions.
- A blocking gap stops plan approval. A non-blocking gap is logged as a follow-up.
- Check: every `GAP` tag has a row.

### 6. Question rounds
Run them with the `grilling` skill.
- Order: a first round on intent and scope only (the outcome wanted, what is out of scope, who decides what) comes before the research; the shared-understanding confirmation waits until the later rounds. The chain is `grilling`, `discovery`, `writing-plans`: skip none.
- Numbered questions, each with a recommended answer and a one-line reason. Wording so that "yes" accepts the recommendation.
- About five per round, only real decisions: product choices, priorities, accepted risks, business rules no source can settle.
- Stop and wait. Log each answer verbatim. An answer about existing behavior is `OWNER-SAID` until verified (step 4). A decision about desired behavior goes to Specs.
- Until the why is known, ask open questions without example answers; their words carry the intent. After the why is known, offer concrete options with a pick.
- Check: the question frontier is empty; nothing is silently assumed.

### 7. Teach-back
- Explain the business logic to the owner in plain words: short sentences, the owner's language, glossary terms defined, at least one example with real numbers, claim tags visible.
- Store it in the item folder as the business doc draft (`teach-back.md`, later `docs/<axis 1>/<axis 2>/business.md`, see the `docs` skill); the brain links it when one exists.
- The owner confirms or corrects. A correction is logged verbatim, the brief is updated, and the teach-back repeats until the owner confirms.
- Check: an owner confirmation exists in the log.

## Exit criteria

All must hold:
- [ ] No blocking gap is open.
- [ ] Every `VERIFIED` carries environment and date, and the challenge step ran wherever an uncertainty signal appeared.
- [ ] The owner confirmed the teach-back.
- [ ] For someone else's ticket, the owner confirmed the story (step 1a).
- [ ] The brief and the teach-back are in the item folder (and the brain when one exists), and memory is saved.
- [ ] The goal file (the filled copy of `templates/goal.md`) is complete.
- [ ] Every claim carries a tag and no unverified `OWNER-SAID` is on the critical path.

Then hand off to `writing-plans`: the settled decisions become numbered specs quoting the owner's words, the rounds go to the Log, the brief and the gap register are linked from the plan. The signals found here (a base rule not VERIFIED, a contradiction, a first item in a module) set the risk flag of the tasks that rest on them (`method/risk.md`, Risk flag).

## Pitfalls

| Thought | Reality |
| --- | --- |
| "I'll ask the owner, it is faster" | If a source can answer, look it up. The owner may not know the rule. |
| "The owner said it, so it is true" | Existing behavior is `OWNER-SAID` until verified. A new desired behavior is a spec. |
| "The evidence disagrees, I'll just use the evidence" | Stop and show both to the owner. Never correct silently. |
| "A gap is minor, plan anyway" | If a task depends on it, it blocks approval. |
| "A blog post confirms it" | A lead, tagged `ASSUMED`. Look for a primary source. |
