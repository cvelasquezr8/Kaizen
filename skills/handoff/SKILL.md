---
name: handoff
description: Compact the current conversation into a handoff document for another agent to pick up. Use when the context is nearly full, a session ends with work unfinished, or work moves to a new session or agent.
argument-hint: "What will the next session be used for?"
---

Write a handoff document summarising the current conversation so a fresh agent can continue the work. Only the orchestrator writes it, never a worker. Method: `method/runtime.md`, Handoff.

Write one when the owner announces a session change, when the context reaches about 60% of the window (the hub, about 40%: `method/runtime.md`), or on a quota stop (90% of the 5-hour quota, 96% of the weekly quota). On a quota stop launch no more workers. Do not leave a worker half-way: wait for it to close or record it.

Save the file in the item folder when the work is an Item; otherwise in the temporary directory of the user's OS (`$TMPDIR`, else `/tmp`; `%TEMP%` on Windows). Never inside the project worktree.

Content, in this order: goal; current state; decisions and rules agreed; tasks done, in progress and pending, each with its exact resume point; blockers; next steps; key paths; a "suggested skills" section naming which skills the next agent should call the Skill tool for.

Save the same summary to memory and point the item's resume note at the file. End with the exact prompt for the owner to paste in the new session, for example: `Resume <item>: read <handoff file> and the feature document, then continue with <task>.`

Do not duplicate content already captured in other artifacts (specs, plans, ADRs, issues, commits, diffs). Reference them by path or URL instead.

Redact any sensitive information, such as API keys, passwords, or personally identifiable information.

If the user passed arguments, treat them as a description of what the next session will focus on and tailor the doc accordingly.
