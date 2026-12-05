# Changelog
Read when: Why the method changed

## 2026-12-04

### Step 0: decisions
- **What:** Chose three lanes (Answer, Change, Item), a planning gate for Items, independent judges, an improvement loop, a project brain, the name Kaizen, and a personal repo.
- **Why:** The old setup had one heavy flow for every request and rules spread across many files. Lanes size the process to the request; the gate and judges catch wrong plans and wrong work early.

### Step 1: usage evidence
- **What:** Measured 767 transcripts from the last 60 days. 394 skills were installed and 62 were used; about 316 skills from one bundle were never used. A guard hook interrupted 2537 times. memcheck was run by hand 547 times and the watchdog 472 times. Full numbers and method: `evidence/usage-2026-12-04.md`.
- **Why:** Decide what to keep from use, not from guesses. Unused tools cost context and noise; manual runs of memcheck and the watchdog show they should be reminded or automated.

### Step 2: structure and local git
- **What:** Created the Kaizen repo layout (core, method, templates, catalog, lessons, evidence) with local git on a feature branch.
- **Why:** One small always-on core plus on-demand docs keeps every session cheap and the method easy to change.

### Step 3: catalog
- **What:** Catalogued every skill, plugin, agent, MCP server, hook and tool with a keep, replace or exclude decision. Audit: 23 findings reported, 15 unique, 8 confirmed, all fixed. Cleanup: 6 skills, 8 agents and 3 hooks removed; the excluded plugins ecc, egm and claude-code-setup moved to backup; the Codex stop review gate turned off.
- **Why:** The method only uses tools it names. The Codex stop gate drained the default account on every turn. Moved, not deleted, so it can be undone.

### Step 4: CORE.md
- **What:** Wrote the always-on core at about 2.7k tokens, down from about 31k. Audit: 33 findings reported, 23 unique, 12 confirmed, all fixed.
- **Why:** Always-on text is paid on every request. Detail now loads only when a pointer row says so.

### Step 5: method docs, templates, roadmap and changelog
- **What:** Wrote the ten method docs, five templates, ROADMAP.md and this file, then fixed them after two auditors and a skeptical verifier confirmed 16 serious findings. Added hard gates and anchored scores to the plan judge (Codex, read-only), a risks section, one source of truth for the task tables, a hidden-test writer and an orchestrator-only score file, and stricter validators. CORE.md status is now v1.
- **Why:** The core points to these docs; without them its rules have no detail behind them. The audit showed the first draft let a plan pass on score alone, left the hidden judge and score open to the worker, and kept the same rule in several places.
- **Decision:** Once the owner approves a Change or Item plan, the orchestrator makes local work-unit commits on the feature branch after both auditors pass. Push, merging into a shared branch and closing an item stay on the owner's explicit order. CORE.md commit bullet updated.
- **Why:** A plan the owner approved already covers its commits; asking again for each one only slows the work, while push and merge keep their own gate.

### Step 6b: hooks and tools
- **What:** Published the memcheck and watchdog tools (rewritten in Node, same behavior) and three hooks that use them: a PreToolUse memory check before subagent launches and heavy commands, a PostToolUse watchdog on every background subagent, and a Stop check that reports a done task without its two audit reports or without a memory save. Added `hooks/settings.snippet.json` and install notes; the runtime doc and the catalog rows now point to them.
- **Why:** The manual memcheck (547 runs) and watchdog (472 runs) steps depended on remembering them, and the old stop-hook failed and flooded the screen. The hooks run the same steps automatically, speak only on a real problem, and never block on their own failure.

## 2026-12-05

### Step 6b fixes and install
- **What:** Installed the three hooks and their tools in the user config folder (copied next to it and merged into its `settings.json`). The task-close check now counts a task only when its current row in the real table says done (reopened tasks, example tables and repeated ids no longer hide or invent a closure), and an unreadable board file is skipped with one plain line. The catalog check knows the three hook names. A live run proved the STALLED wake: a stalled background subagent woke the model with the full transcript path and the relaunch command.
- **Why:** The first build passed its own tests but the audit found closures counted from stale or wrong rows. The live wake was the one hook behavior no test could prove.

### Step 7: first improvement-loop pilot
- **What:** Ran the loop on the task-close-check fix: a trace, two editors, one probe of an "inherited input rules" change to the tdd skill on the same task and model, with and without the change. The run with the change did better, but the decision is deferred and the skill is unchanged: the editors had been given the final diff, which held the hidden checks' tests. The method now keeps editors blind to them (`method/improve-loop.md`, Editors). Lesson: `lessons/2026-12-05-inherited-input-rules.md`.
- **Why:** A change proposed by editors who saw the hidden checks may be tuned to them, so its gain is not clean evidence.

### C1: workspace instructions not slimmed
- **What:** Mapped all 140 rule lines of the workspace instructions against Kaizen. Only 7 were true duplicates; the rest are workspace-specific or stricter than the method. An `@` import of `CORE.md` from outside the project loads only after an interactive approval, and would make startup larger. The workspace file was left unchanged.
- **Why:** Pointers would have dropped stricter rules or saved almost nothing. Follow-up: move the stricter workspace wording into the method first, then slim the workspace file with pointers.

### Step 8: install guide and portability check
- **What:** Added `README.md` with a rerun-safe install (timestamped backups, marked core block, per-folder skills copy, merged hooks) and an uninstall that works with and without backups. Walked it through in an isolated project-scope install outside the home folder: the core loaded, the Kaizen skills were found, the three hooks fired, and startup with only Kaizen was about 30k tokens. The simplify skill's license now says its source is unverified.
- **Why:** The method has to install on a clean machine from its own docs, and a second install or an uninstall must never lose the owner's settings.
