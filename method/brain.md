# Brain and memory
Read when: Memory, item folder or brain, graph queries, inbox and gaps
Core rule: see CORE.md, Memory and brain. This file holds the detail.

## Memory
- Engram is the preferred memory adapter; nothing in the method requires it to exist. (not yet practiced) When its MCP server is missing or fails, use the file fallback `tools/memory-fallback` with the same project and topic keys, and say so in the reply. One memory project per workspace; never force another with a `project` argument. If notes land in another project, copy them to the right one.
- Claude Code auto memory (`MEMORY.md` and its topic files) is not a second store. Only `MEMORY.md` loads at session start (its topic files load on demand and subagents do not get it), so it holds only a short index of never-forget owner rules, each line self-contained, with no rule text left only in a topic file. Every fact, decision and lesson goes to Engram (or the fallback); never write one only to auto memory. A rule added to the index is saved to Engram too.
- Save when it happens, not at the end: a decision, a finding, a closed task, a handoff, a new rule. Group related conclusions in one save.
- Save only verified, durable facts that are costly to rebuild. Never save secrets, tokens or personal data. Never save hidden scores (`method/hidden-judge.md`).
- Mirror the full feature document under its feature topic; split it (`tasks-1`, `tasks-2`) when too large. (not yet practiced)
- A failed or slow memory call never blocks the reply: answer, retry later.
- Archiving or moving files only frees space. Memory must already hold the content.
- Before archiving a session, save its summary to memory: what it did, its outputs, its decisions and where it stopped.
- Never archive a session that still owns background servers in use.

## Memory project
- Resolve the project from the working directory before the first memory read, and use only the project it returns.
- If the resolver reports alternatives, an ambiguous source or an empty project, skip those reads and ask the owner to pick one. Never invent a name, and never fall back to all projects unless the owner asks.
- On an ambiguous-project error from a write, ask the owner to choose, then retry once with the recovery values the error returned.
- With the file fallback there is no resolver: the project id is the repository folder name made canonical (lowercase letters, digits and dashes). When the working directory is not inside a repository, ask the owner which project to use.

## Docs first
Kaizen works the same without a brain. The item folder is always the home of an item's knowledge, and future questions are answered from it before the code (guidance); the `hooks/item-context/item-context.mjs` hook loads it when an item is named. Without a brain the item folder holds:
- `brief.md`: the business brief (`templates/brief.md`).
- `teach-back.md`: the teach-back, the business doc draft.
- `inbox/`: raw research.
- `gaps.md`: the gap register (`templates/gaps.md`).
- `docs/index.md`: the domain axes, one line per doc.
- `docs/<axis-1>/<axis-2>/technical.md` and `docs/<axis-1>/<axis-2>/business.md`: the two docs per topic (`method/docs.md`).
A topic doc lives in the item folder where the topic was first worked; later items update it there and link it from their own `docs/index.md`, so each topic has one copy. The domain axes are chosen once per project and copied into each new `docs/index.md`.
A Change with no item keeps its topic docs in a folder for its topic in the notes repo that holds the item folders. Never inside Kaizen.
1. Search the item folders (this item first, then the others in the notes repo): `docs/index.md`, then briefs and docs. With a brain, also its index, then the FAQ, then the topic page.
2. Follow their citations (`file:line`).
3. Open code only to fill a gap or to verify a citation before editing.
4. Learned something durable, or found a stale doc: update the item folder doc in the same unit of work, and the brain page when one exists.
5. If two copies exist (item folder and brain, or translations), keep them equal and tell the owner about any difference.

## Brain over the item folders
A brain is an optional index on top of the item folders: it makes searching documents, processes and rules easier, and nothing in the method waits for it. Creating one is a task the owner asks for. Where it lives: the folder the project chooses, for example `<project>/brain/`, or a separate brain repo the owner names. Never inside Kaizen. Skeleton:
- `index.md`: the domain axes, one line per doc that links the item folder file (the index links the item folder docs; it does not replace them).
- `faq.md`: answers to questions already asked.
- `inbox/` and `gaps.md`: research and unknowns that span items.
- `domain/<axis-1>/<axis-2>/`: links to, or copies of, the item folder docs.

## Graph queries
- (not yet practiced) Tool: graphify (see `catalog/mcp.md`). It turns code, docs and PDFs into one queryable graph. It works without a brain: build it over the code and the item folders.
- Build once per project: `/graphify .` in the assistant. Rebuild after large changes.
- Then ask: `graphify query "<question>"`, `graphify path "<A>" "<B>"`, `graphify explain "<X>"`.
- The `.md` files stay the source of truth. The graph is how you query them, never a replacement.
- Check the graph is not stale before trusting it. If it is, rebuild or read the files.

## Inbox and gaps
(not yet practiced) Idea of inbox plus gaps plus a wiki from https://github.com/ericrisco/rsc-harness. Both live in the item folder (Docs first).
- `inbox/`: raw research lands here first (links, notes, query results). Consolidate it into topic pages, then clear it.
- `gaps.md`: every unknown, with how to close it (a query to run, a person to ask, a file to read). Use `templates/gaps.md`.
- A blocking gap stops plan approval until closed.
- Tag claims in consolidated pages with the tags defined in `method/discovery.md`, Claim tags.

## Domain docs
Every worked topic gets two docs in the item folder (`docs/`, Docs first), linked from the brain index when one exists. Axes, outlines and sharing: `method/docs.md`. (not yet practiced)

## Resume
Core rule: CORE.md, Memory and brain. In steps:
1. Search memory for the item or topic.
2. Read its log and the last handoff file, if any.
3. State in one line where it stopped, then act.
4. Before ending: log the next step, save to memory, then say done.
