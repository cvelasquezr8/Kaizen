# Brain and memory
Read when: Memory, brain, graph queries, inbox and gaps
Core rule: see CORE.md, Memory and brain. This file holds the detail.

## Memory
- Engram is the preferred memory adapter; nothing in the method requires it to exist. When its MCP server is missing or fails, use the file fallback `tools/memory-fallback` with the same project and topic keys, and say so in the reply. One memory project per workspace; never force another with a `project` argument. If notes land in another project, copy them to the right one.
- Claude Code auto memory (`MEMORY.md` and its topic files) is not a second store. Only `MEMORY.md` loads at session start (its topic files load on demand and subagents do not get it), so it holds only a short index of never-forget owner rules, each line self-contained, with no rule text left only in a topic file. Every fact, decision and lesson goes to Engram (or the fallback); never write one only to auto memory. A rule added to the index is saved to Engram too.
- Save when it happens, not at the end: a decision, a finding, a closed task, a handoff, a new rule. Group related conclusions in one save.
- Save only verified, durable facts that are costly to rebuild. Never save secrets, tokens or personal data. Never save hidden scores (`method/judges.md`).
- Mirror the full feature document under its feature topic; split it (`tasks-1`, `tasks-2`) when too large.
- A failed or slow memory call never blocks the reply: answer, retry later.
- Archiving or moving files only frees space. Memory must already hold the content.
- Before archiving a session, save its summary to memory: what it did, its outputs, its decisions and where it stopped.
- Never archive a session that still owns background servers in use.

## Memory project
- Resolve the project from the working directory before the first memory read, and use only the project it returns.
- If the resolver reports alternatives, an ambiguous source or an empty project, skip those reads and ask the owner to pick one. Never invent a name, and never fall back to all projects unless the owner asks.
- On an ambiguous-project error from a write, ask the owner to choose, then retry once with the recovery values the error returned.
- With the file fallback there is no resolver: the project id is the repository folder name made canonical (lowercase letters, digits and dashes). When the working directory is not inside a repository, ask the owner which project to use.

## Brain first
The brain is the project's markdown knowledge base. Query it before the code.
1. Read the index, then the FAQ, then the topic page.
2. Follow its citations (`file:line`).
3. Open code only to fill a gap or to verify a citation before editing.
4. Learned something durable, or found a stale page: update the brain in the same unit of work.
5. If two copies of the brain exist, keep them equal and tell the owner about any difference.

Where it lives: the folder the project chooses, for example `<project>/brain/`, or a separate brain repo the owner names. Never inside Kaizen. Minimal skeleton:
- `index.md`: the domain axes, one line per doc.
- `faq.md`: answers to questions already asked.
- `inbox/`: raw research.
- `gaps.md`: the gap register.
- `domain/<axis-1>/<axis-2>/technical.md` and `business.md`: the two docs per topic (`method/docs.md`).
Creating this skeleton is the first task of the first Item in a project, so it is approved work. Before it exists, keep discovery notes in the item folder and move them in with that task.

## Graph queries
- Tool: graphify (see `catalog/mcp.md`). It turns code, docs and PDFs into one queryable graph.
- Build once per project: `/graphify .` in the assistant. Rebuild after large changes.
- Then ask: `graphify query "<question>"`, `graphify path "<A>" "<B>"`, `graphify explain "<X>"`.
- The `.md` files stay the source of truth. The graph is how you query them, never a replacement.
- Check the graph is not stale before trusting it. If it is, rebuild or read the files.

## Inbox and gaps
Idea of inbox plus gaps plus a wiki from https://github.com/ericrisco/rsc-harness.
- `inbox/`: raw research lands here first (links, notes, query results). Consolidate it into topic pages, then clear it.
- `gaps.md`: every unknown, with how to close it (a query to run, a person to ask, a file to read). Use `templates/gaps.md`.
- A blocking gap stops plan approval until closed.
- Tag claims in consolidated pages with the tags defined in `method/discovery.md`, Claim tags.

## Domain docs
Every worked topic gets two docs in the project brain. Axes, outlines and sharing: `method/docs.md`.

## Resume
Core rule: CORE.md, Memory and brain. In steps:
1. Search memory for the item or topic.
2. Read its log and the last handoff file, if any.
3. State in one line where it stopped, then act.
4. Before ending: log the next step, save to memory, then say done.
