# Changelog
Read when: Why the method changed

## 2026-12-04

### Step 0: decisions
- **What:** Chose three lanes (Answer, Change, Item), a planning gate for Items, independent judges, an improvement loop, a project brain, the name Kaizen, and a personal repo.
- **Why:** The old setup had one heavy flow for every request and rules spread across many files. Lanes size the process to the request; the gate and judges catch wrong plans and wrong work early.

### Step 1: usage evidence
- **What:** Measured 767 transcripts from the last 60 days. 394 skills were installed and 62 used; about 316 skills from one bundle were never used. Numbers and method: `evidence/usage-2026-12-04.md`.
- **Why:** Keep what use shows. Unused tools cost context; manual memcheck and watchdog runs should be automated.

### Step 2: structure and local git
- **What:** Created the Kaizen repo layout (core, method, templates, catalog, lessons, evidence) with local git on a feature branch.
- **Why:** One small always-on core plus on-demand docs keeps every session cheap and the method easy to change.

### Step 3: catalog
- **What:** Catalogued every skill, plugin, agent, MCP server, hook and tool with a keep, replace or exclude decision. Audit: 23 findings reported, 15 unique, 8 confirmed, all fixed. Cleanup: 6 skills, 8 agents, 3 hooks removed; the excluded plugins ecc, egm and claude-code-setup moved to backup; Codex stop gate off.
- **Why:** The method only uses tools it names. The Codex stop gate drained the default account on every turn. Moved, not deleted, so it can be undone.

### Step 4: CORE.md
- **What:** Wrote the always-on core at about 2.7k tokens, down from about 31k. Audit: 33 findings reported, 23 unique, 12 confirmed, all fixed.
- **Why:** Always-on text is paid on every request. Detail now loads only when a pointer row says so.

### Step 5: method docs, templates, roadmap and changelog
- **What:** Wrote the ten method docs, five templates, ROADMAP.md and this file; two auditors and a skeptical verifier confirmed 16 serious findings, all fixed. CORE.md status is now v1.
- **Why:** The core points to these docs; without them its rules have no detail behind them. The audit showed the first draft let a plan pass on score alone, left the hidden judge and score open to the worker, and kept the same rule in several places.
- **Decision:** Once the owner approves a plan, the orchestrator makes local work-unit commits on the feature branch after both auditors pass; push, merge and closing an item need the owner's order.
- **Why:** A plan the owner approved already covers its commits; asking again for each one only slows the work, while push and merge keep their own gate.

### Step 6b: hooks and tools
- **What:** Published the memcheck and watchdog tools (Node, same behavior) and three hooks: a PreToolUse memory check before subagent launches and heavy commands, a PostToolUse watchdog on background subagents, and a Stop check for a done task without its two audit reports or memory save.
- **Why:** The manual memcheck (547 runs) and watchdog (472 runs) steps depended on remembering them, and the old stop-hook failed and flooded the screen. The hooks run the same steps automatically, speak only on a real problem, and never block on their own failure.

## 2026-12-05

### Step 6b fixes and install
- **What:** Installed the three hooks and tools in the user config folder. The task-close check now counts a task only when its current row in the real table says done, and skips an unreadable board file. A live run proved the STALLED wake of a stalled background subagent.
- **Why:** The first build passed its own tests but the audit found closures counted from stale or wrong rows. The live wake was the one hook behavior no test could prove.

### Step 7: first improvement-loop pilot
- **What:** Ran the loop on the task-close-check fix: two editors, one probe of an "inherited input rules" change to the tdd skill, with and without it. The change did better, but the skill stays unchanged: the editors had seen the hidden checks' tests, so the method now keeps editors blind to them.
- **Why:** A change proposed by editors who saw the hidden checks may be tuned to them, so its gain is not clean evidence.

### C1: workspace instructions not slimmed
- **What:** Mapped all 140 rule lines of the workspace instructions against Kaizen: only 7 were true duplicates. An `@` import of `CORE.md` from outside the project needs an interactive approval and enlarges startup. The workspace file stays unchanged.
- **Why:** Pointers would have dropped stricter rules or saved almost nothing. Follow-up: move the stricter workspace wording into the method first, then slim the workspace file with pointers.

### Step 8: install guide and portability check
- **What:** Added `README.md` with a rerun-safe install and an uninstall that works with and without backups. Walked it through in an isolated project-scope install: the core loaded, the skills were found, the three hooks fired.
- **Why:** The method has to install on a clean machine from its own docs, and a second install or an uninstall must never lose the owner's settings.

## 2026-12-07
- **R18:** the generic part of the stricter workspace rules moved into the core and method docs. **Why:** a file can be slimmed only once its rules have a loaded home.
- **Core install:** the core block went into the global `CLAUDE.md`; before that no session loaded it. **Why:** rules removed elsewhere must point to loaded text.
- **R19, R20:** the workspace and global instructions dropped text the core already holds, applied on owner approval with backups. **Why:** one rule in one place.
- **R21:** the inherited-input-rules bullet was dropped after a blind re-probe showed no clear difference. **Why:** keep only what a probe shows helps.
- **R22:** `go-testing` is offered only after a `*_test.go` or `go.mod` file is read; noted in the catalog. **Why:** say when a skill becomes available.
- **R23:** the README core step refreshes an installed block on rerun and writes nothing when current and has a test (`checks/install-core.test.mjs`). **Why:** the installed core is a copy.
- **R24:** Kaizen is the only harness: gentle-ai blocks out, skills from Kaizen, Haiku only for local docs. **Why:** one method.

## 2026-12-08
- **R38:** `tools/memory-fallback` keeps memory working without Engram (same project and topic keys), and `checks/doctor.mjs` reads an install and reports each adapter as OK or MISSING with its fallback. **Why:** an adapter must be optional, and a broken install should show before work starts.
- **R39:** `tools/install` installs and uninstalls everything in one command (plan, manifest, backups, owner edits kept); `--overlay <dir>` adds a private owner layer (owner rules, about-me, RTK, output styles) that stays outside Kaizen. **Why:** the manual blocks were slow and error-prone, and owner content must not enter the method.
- **R40:** `skills/ponytail` is a vendored MIT copy, so the plugin is optional and the doctor reports plugin, skill or both; skill-router is an optional adapter and Claude Code matches skills by description. **Why:** no adapter should be required.
- **R41:** the doctor counts a vendored skill as present when its plugin is enabled (ponytail) and takes `--project <dir>` to read `<dir>/.mcp.json`; the installer's restore check ignores case, and an overlay can set `outputStyle` (recorded, put back on uninstall); memcheck falls back to the `%SystemRoot%` PowerShell path; the auditor prompt lists every fallback reason. **Why:** a skill the plugin provides is not broken, an uninstall must not lose an owner file or setting, and a trimmed PATH must not stop the memory check.

## 2026-12-09
- **item-tasks:** `skills/item-tasks` is a mod (a plugin with a hooks module) that shows the current work item's progress from its `STATUS.md`; `checks/check-skills.mjs` accepts a folder with `.claude-plugin/plugin.json` and no `SKILL.md` as a mod and still runs every text check. **Why:** the installer already copies each `skills/` folder, so a mod needs no installer change.

## 2026-12-10
- **codex-audit, codex-guard:** on Windows the wrapper adds `-c windows.sandbox="unelevated"` and `-c approval_policy="never"` (unless the caller sets them) and drops WindowsApps from the child PATH; `hooks/codex-guard` denies any direct Codex run and names the wrapper. **Why:** a memory note with the flags was skipped twice and the owner got the UAC dialog (`lessons/2026-12-10-codex-no-prompt-flags.md`).
- **chrome-qa:** one shared QA browser per machine; agents and live tests attach to it by default. **Why:** extra profiles and configs only add noise.

## 2026-12-11
- **metrics:** `tools/metrics` rolls session tokens and cost up per role, task and review round, keeps an item ledger, and writes `METRICS-REPORT.md` at item close (`--close` also shows the hidden score). **Why:** the owner wanted every session, task and review measured so the weak spots of the factory show.
