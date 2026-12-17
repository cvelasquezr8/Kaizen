# Domain docs
Read when: Writing technical or business docs

Core rule: see CORE.md, section "Memory and brain". This file holds the outlines.

## Two docs per topic
Every worked topic gets two docs, written when the topic is worked and updated when it changes:
- Technical doc: for developers.
- Business doc: for the owner or business people, in plain words.
Future questions are answered from these docs first (Docs first, see `method/brain.md`).

## Domain axes
- (not yet practiced) Classify docs by the project's domain axes, from the broadest to the narrowest. Each project picks its own.
- Example, an insurance rater: line of business, then carrier. Path: `<item folder>/docs/<line of business>/<carrier>/technical.md` and `.../business.md`.
- Another domain uses other axes (for example product, then region). Write the chosen axes once in the item folder `docs/index.md` (and the brain index when one exists).

## Technical doc
Outline, in this order:
1. Purpose: one sentence.
2. How it works: the flow, step by step.
3. Key files: path and role, with `file:line` citations.
4. Decisions and why: what was chosen, what was rejected, the evidence seen.
5. Limits and risks.
6. Tests: what covers it and how to run it.
7. Open gaps: link to `gaps.md` entries.

## Business doc
Outline, in this order:
1. The rule in plain words: which rule applies, when, and what it does.
2. Worked examples with real numbers: input, steps, result. At least one normal case and one edge case.
3. Glossary: every domain term used, one line each.
4. Open questions: what is not known yet and who can answer.
5. Claim tags on every statement (`method/discovery.md`, Claim tags).
Rules:
- No code, no file paths in the body. Put evidence in a final "Evidence" list.
- Check each example against the code or data before tagging it VERIFIED.

## Style
Applies to every doc a reader must scan: READMEs, guides, RFCs, PR notes.
- Lead with the decision, action or outcome; context comes after. Start with the happy path, then details, edge cases and references.
- Group related facts in small sections under clear headings, labels, callouts and summaries so readers know where they are; keep flat lists short.
- Prefer tables, checklists, examples and templates over prose the reader must remember.
- Write so a reviewer can verify intent without rebuilding the story.
- Default shape unless the repo has a stronger template: outcome title, one paragraph, quick path, details table, checklist, next step.
- Review docs (PR notes): state what to review first and what is out of scope; link the previous and next PR when chained; one decision per section; use checklists for acceptance criteria and verification.

## Where docs live
- In the item folder, under `docs/` (`method/brain.md`, Docs first); a brain, when one exists, links them from its index. Never in the Kaizen repo. (not yet practiced)
- Keep `docs/index.md` current, and the brain index when one exists: every doc has one line in the item folder index.
- Translated copies (in the item folder, or in the brain when one exists) stay equal.
- When a rule changes in code, update both docs in the same unit of work.

## Sharing
- A doc can be shared as a private artifact link, only when the owner decides.
- Never share automatically. Never share a doc that has secrets, client data or internal ids.
- Say in one line what will be shared and with what visibility, then wait for the owner.
