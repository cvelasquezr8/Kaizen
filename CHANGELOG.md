# Changelog
Read when: Why the method changed

## 2026-12-04

### Step 0: decisions
- **What:** Chose three lanes (Answer, Change, Item), a planning gate for Items, independent judges, an improvement loop, a project brain, the name Kaizen, and a personal repo.
- **Why:** The old setup had one heavy flow for every request and rules spread across many files. Lanes size the process to the request; the gate and judges catch wrong plans and wrong work early.

### Step 1: usage evidence
- **What:** Measured 767 transcripts from the last 60 days. 394 skills were installed and 62 used; about 316 skills from one bundle were never used. A guard hook interrupted 2537 times; memcheck was run by hand 547 times, the watchdog 472. Numbers and method: `evidence/usage-2026-12-04.md`.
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
- **What:** Wrote the ten method docs, five templates, ROADMAP.md and this file; two auditors and a skeptical verifier confirmed 16 serious findings, all fixed (hard gates, anchored plan-judge scores, one source of truth for the task tables, a blind hidden-test writer, stricter validators). CORE.md status is now v1.
- **Why:** The core points to these docs; without them its rules have no detail behind them. The audit showed the first draft let a plan pass on score alone, left the hidden judge and score open to the worker, and kept the same rule in several places.
- **Decision:** Once the owner approves a Change or Item plan, the orchestrator makes local work-unit commits on the feature branch after both auditors pass. Push, merging into a shared branch and closing an item stay on the owner's explicit order. CORE.md commit bullet updated.
- **Why:** A plan the owner approved already covers its commits; asking again for each one only slows the work, while push and merge keep their own gate.

### Step 6b: hooks and tools
- **What:** Published the memcheck and watchdog tools (Node, same behavior) and three hooks: a PreToolUse memory check before subagent launches and heavy commands, a PostToolUse watchdog on background subagents, and a Stop check for a done task without its two audit reports or memory save. Added `hooks/settings.snippet.json` and install notes.
- **Why:** The manual memcheck (547 runs) and watchdog (472 runs) steps depended on remembering them, and the old stop-hook failed and flooded the screen. The hooks run the same steps automatically, speak only on a real problem, and never block on their own failure.

## 2026-12-05

### Step 6b fixes and install
- **What:** Installed the three hooks and tools in the user config folder. The task-close check now counts a task only when its current row in the real table says done, and skips an unreadable board file with one plain line. A live run proved the STALLED wake: a stalled background subagent woke the model with the transcript path and relaunch command.
- **Why:** The first build passed its own tests but the audit found closures counted from stale or wrong rows. The live wake was the one hook behavior no test could prove.

### Step 7: first improvement-loop pilot
- **What:** Ran the loop on the task-close-check fix: two editors, one probe of an "inherited input rules" change to the tdd skill, with and without it. The change did better, but the decision is deferred and the skill unchanged: the editors had seen the hidden checks' tests. The method now keeps editors blind to them (`method/improve-loop.md`, Editors). Lesson: `lessons/2026-12-05-inherited-input-rules.md`.
- **Why:** A change proposed by editors who saw the hidden checks may be tuned to them, so its gain is not clean evidence.

### C1: workspace instructions not slimmed
- **What:** Mapped all 140 rule lines of the workspace instructions against Kaizen: only 7 were true duplicates, the rest are workspace-specific or stricter. An `@` import of `CORE.md` from outside the project needs an interactive approval and enlarges startup. The workspace file was left unchanged.
- **Why:** Pointers would have dropped stricter rules or saved almost nothing. Follow-up: move the stricter workspace wording into the method first, then slim the workspace file with pointers.

### Step 8: install guide and portability check
- **What:** Added `README.md` with a rerun-safe install and an uninstall that works with and without backups. Walked it through in an isolated project-scope install: the core loaded, the skills were found, the three hooks fired, startup was about 30k tokens. The simplify skill's license now says its source is unverified.
- **Why:** The method has to install on a clean machine from its own docs, and a second install or an uninstall must never lose the owner's settings.

## 2026-12-07
- **R18:** the generic part of the stricter workspace rules moved into the core and method docs. **Why:** a file can be slimmed only once its rules have a loaded home.
- **Core install:** the core block went into the global `CLAUDE.md`; before that no session loaded it. **Why:** rules removed elsewhere must point to loaded text.
- **R19, R20:** the workspace and global instructions dropped text the core already holds (startup about 79k to 72k and 53k to 51k tokens), applied on owner approval with backups. **Why:** one rule in one place.
- **R21:** the inherited-input-rules bullet was dropped after a blind re-probe showed no clear difference. **Why:** keep only what a probe shows helps.
- **R22:** `go-testing` is offered only after a `*_test.go` or `go.mod` file is read; noted in the catalog. **Why:** say when a skill becomes available.
- **R23:** the README core step refreshes an installed block on rerun and writes nothing when current; it matches whole-line markers only, keeps bytes and line endings, and has a test (`checks/install-core.test.mjs`). **Why:** the installed core is a copy.
- **R24:** Kaizen is the only harness: gentle-ai blocks out, skills from Kaizen, Haiku only for local docs. **Why:** one method.

## 2026-12-08
- **R38:** `tools/memory-fallback` keeps memory working without Engram (same project and topic keys), and `checks/doctor.mjs` reads an install and reports each adapter as OK or MISSING with its fallback. **Why:** an adapter must be optional, and a broken install should show before work starts.
- **R39:** `tools/install` installs and uninstalls everything in one command (plan, manifest, backups, owner edits kept); `--overlay <dir>` adds a private owner layer (owner rules, about-me, RTK, output styles) that stays outside Kaizen. **Why:** the manual blocks were slow and error-prone, and owner content must not enter the method.
- **R40:** `skills/ponytail` is a vendored MIT copy, so the plugin is optional and the doctor reports plugin, skill or both; skill-router is an optional adapter and Claude Code matches skills by description. **Why:** no adapter should be required.
