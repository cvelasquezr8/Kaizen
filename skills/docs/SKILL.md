---
name: docs
description: "Write the two docs every worked topic gets: a technical doc for developers and a business-logic doc for the owner or business people (rule in plain words, worked examples with numbers, glossary, open questions, claim tags). Classified by the project's domain axes (insurance rater example: line of business, then carrier) and stored in the item folder (indexed in the brain when one exists), never in Kaizen; shared only as a private artifact link when the owner decides. Use when asked to \"document this topic\" or \"explícame la lógica de <topic>\", and after a topic is finished."
---

# docs

Executable checklist of `method/docs.md` (Kaizen repo, `KAIZEN_ROOT`). Where docs live (the item folder; the brain when one exists) and graph queries: `method/brain.md`, Docs first. Claim tags: `method/discovery.md`, Claim tags.

Roles: the orchestrator decides what to document and checks the result. A worker (`worker`) may draft or update the files; `local-docs-explorer` (local) or `web-researcher` (web) may fetch facts. Workers never decide or commit. The owner decides sharing. Owner rules beat this skill.

## When it applies

- A topic was just worked, changed or explained: write or update both docs in the same unit of work.
- Asked to document a topic or to explain its logic ("explícame la lógica de <topic>"): docs first (the item folders' `docs/index.md`; the brain when one exists: `graphify query "<topic>"`, index, FAQ). Answer from the docs; if they are missing or stale, research the code, answer, then write the docs. A plain "how does X work" question is an Answer: reply in chat.
- A rule changed in code: update both docs in the same unit.
- Answer lane: answer in chat only and write no file. Writing docs belongs to an approved Change or Item.

## Steps

1. Pick the topic and read `docs/index.md` in the item folders (and the brain index when one exists). Find the existing docs for it; update them instead of creating a second copy.
2. Find the project's domain axes in the item folder `docs/index.md` (or the brain index when one exists), broadest first (insurance rater: line of business, then carrier; another domain: product, then region). None written yet: ask the owner once, then write the axes in the index.
3. Gather facts with evidence: code (`file:line`), read-only data (query and result), docs. Tag every statement VERIFIED, OWNER-SAID, ASSUMED or GAP.
4. Write the technical doc, then the business doc, from the outlines below. Save to `<item folder>/docs/<axis 1>/<axis 2>/technical.md` and `business.md`.
5. Verify each business example against the code or data before tagging it VERIFIED. A mismatch is a finding: show it to the owner, never fix the doc silently.
6. Add one line per doc to the item folder `docs/index.md` (and the brain index when one exists). Open unknowns go to the item folder `gaps.md` (`templates/gaps.md`).
7. Translated copies (item folder, or the brain when one exists): keep them equal. If they already differ, tell the owner which one is newer.
8. Save to memory.

## Technical doc (developers)

Outline, in this order (`references/technical-outline.md`):
1. Purpose: one sentence.
2. How it works: the flow, step by step.
3. Key files: path and role, with `file:line`.
4. Decisions and why: chosen, rejected, evidence seen.
5. Limits and risks.
6. Tests: what covers it, how to run it.
7. Open gaps: links to `gaps.md` entries.

## Business doc (owner, business people)

Outline, in this order (`references/business-outline.md`):
1. The rule in plain words: which rule, when it applies, what it does.
2. Worked examples with real numbers: input, steps, result. At least one normal case and one edge case.
3. Glossary: every domain term used, one line each.
4. Open questions: what is unknown and who can answer.
5. Claim tags on every statement.

Rules:
- No code and no file paths in the body. Evidence goes in a final "Evidence" list.
- Short sentences, the audience's vocabulary, every term in the glossary.

## Plain report at item close

At item close, write `PLAIN-REPORT.md` next to the final report from `templates/plain-report.md` (Kaizen repo), in the owner's language. It tells anyone with no context what was asked and why, the flow from input to result, the steps in plain words, each business rule with a worked example with real numbers and its source, before and after for the end user, open items and risks, and a glossary. Each rule reuses this topic's business doc and links it instead of copying it. One auditor that did not write it reads only that file and answers one question: does a reader with no context understand it? Each "no" is a finding.

## Sharing

- Only when the owner decides. Never automatic.
- Never share a doc with secrets, client data or internal ids.
- Before sharing, say in one line what will be shared and with what visibility (private link by default), then wait for the owner.
- Share as a private artifact link.

## Checklist before reporting

- [ ] Both docs exist, in the right axis folders under the item folder `docs/`, none in Kaizen
- [ ] Every statement carries a claim tag; every VERIFIED has evidence
- [ ] Business examples checked against code or data
- [ ] Item folder `docs/index.md` updated (and the brain index when one exists), gaps registered, translated copies equal
- [ ] No secrets, client data or internal ids in the docs
- [ ] Memory saved; nothing shared without the owner's decision
- [ ] At item close: plain report written from `templates/plain-report.md` and read by its auditor
