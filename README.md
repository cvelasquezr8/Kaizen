# Kaizen

**An engineering method for AI coding agents, with the tools that keep it.** It asks a coding agent to plan before it writes, prove its work with real command output, have that work reviewed by models that did not write it, and leave publishing to you. Hooks enforce part of this today; the rest depends on the agent following the method.

> **Status: in active development.** Kaizen runs today on Claude Code for Windows. Some functions act on their own, others still depend on the agent following the method, and a few are not built yet. Every function below says which.

**Contents:** [Why](#why-kaizen) · [How it works](#how-it-works) · [Functions](#functions) · [Project status](#project-status) · [Roadmap](#roadmap) · [Quick start](#quick-start) · [Folders](#folders) · [Full install guide](#install-on-windows) · [Uninstall](#uninstall) · [License](#license)

## Why Kaizen
A coding agent is fast, but left alone it tends to fail in the same ways:

| Common failure | What Kaizen does about it |
| --- | --- |
| It starts coding on a guess. | Research and a plan come first. Each claim is tagged as verified, said by the owner, assumed or a gap. |
| It says "done" without proof. | Each task names a validator command and its expected output before the work starts. |
| It reviews its own work and approves it. | Independent reviewers judge the result, and a skeptical verifier checks their serious findings. |
| It runs a command you cannot undo, or publishes something you did not ask for. | Guards read shell commands before they run. They stop some, such as pushes, force pushes and hard resets, and only log others, such as recursive deletes. |
| It forgets everything in the next session. | Memory, task boards and handoffs let a new session continue where the last one stopped. |
| Nobody knows what it cost or whether it is improving. | Time, tokens, cost and review findings can be recorded per task and summed up in reports. |

*Kaizen* is the Japanese word for continuous improvement: a lesson from real work is meant to become a skill, then a script, then a hook that runs by itself.

## How it works
Kaizen is not a model and not a separate app. It installs into Claude Code as a short set of always-on rules (`CORE.md`), plus skills, agents, hooks and command-line tools that load or run when they are needed.

```mermaid
flowchart LR
    A[Your request] --> B{Lane}
    B -->|Answer| C[Read-only reply]
    B -->|Change| D[Short plan]
    B -->|Item| E[Discovery, specs, task table]
    D --> F[Worker writes code and tests]
    E --> F
    F --> G[Validator command]
    G --> H[Independent review by risk]
    H --> I{Confirmed findings?}
    I -->|Yes| F
    I -->|No| J[Task closed and recorded]
```

**Three lanes** keep the process in proportion to the request:

| Lane | For | Example |
| --- | --- | --- |
| Answer | Questions, research and reviews. Writes no project files. | "Why does the export drop the last row?" |
| Change | One understood change, any number of files. | "Fix the off-by-one in the export." |
| Item | Large work, several sessions or unknown business rules. | "Add multi-currency to quoting." |

**Separate roles** keep the author of the work from approving it:

| Role | Responsibility |
| --- | --- |
| You (the owner) | Decide product and business questions. Approve plans, merges and publishing. |
| Orchestrator | Plans, answers the worker's questions, reviews results and owns git. |
| Worker | Writes the code and tests of one bounded task. Never commits and never makes design decisions. |
| Auditors | Judge the finished work without having written it. Read-only. |
| Finding verifier | Assumes each serious finding is false until it is proven. Only confirmed findings reopen a task. |

**Review follows risk.** A tool computes the tier from the diff: *low* (docs and config with nothing sensitive) gets one independent validator, *medium* adds a second model, and *high* adds a panel that looks at correctness, security and tests.

## Functions
| Status | Meaning |
| --- | --- |
| **Active** | A hook or a mod does it by itself. No one has to remember it. |
| **Log only** | It runs by itself and records what it would stop, but does not block yet. |
| **Guided** | The skill, agent or tool exists. The agent uses it by following the method, or you ask for it; nothing fully enforces it yet. |
| **Planned** | Not available yet. |

### Planning
| Function | What it does | Status |
| --- | --- | --- |
| Discovery | Researches the code, data and business rules before a plan, and lists what is still unknown. | Guided |
| Planning interview | Asks you numbered questions, each with a recommended answer, until the goal is clear. | Guided |
| Plan check and plan judge | A linter finds specs without tasks and tasks without validators; a model that did not write the plan tries to refute it. | Guided |
| Plan approval check | When a plan approval is recorded (`tools/approve-work`), looks for its gate, estimate, order of tasks, research, your answers, judge report and hidden tests, and asks how to split tasks that can run together. | Log only |
| Decision challenge | Attacks a choice that is hard to reverse, such as a data migration, before it is made. | Guided |
| Estimates and waves | Estimates a task from past ones and shows which tasks can run at the same time. | Guided |
| Task board | Shows every task of a large work item with its state and proof, plus a board for the final review. | Guided |
| User stories from tickets | Turns a ticket someone else wrote into a story with acceptance criteria, which you confirm before the plan. | Guided |

### Building
| Function | What it does | Status |
| --- | --- | --- |
| Worker agent | Implements one task from a written brief, in a context of its own. | Guided |
| Test first | Sees the test fail, makes it pass with the smallest change, then refactors. | Guided |
| Root-cause debugging | Finds the cause of a bug before proposing a fix. | Guided |
| Simplification | Makes finished, tested code easier to read without changing what it does. | Guided |
| Worker report check | Compares the files a worker says it changed with what git shows. It only logs a bug fix reported with no cause, and a code change with no word on simplifying it. | Active |

### Review
| Function | What it does | Status |
| --- | --- | --- |
| Risk tier | Computes how much review a change needs. For a closed task that names its commit and has no tier on file, the close check computes it, when the task has its start commit on record and the repository is on a local drive (needs `KAIZEN_ITEMS_ROOT`). | Active |
| Evidence packet | Gives every auditor the same file with the specs, the command output and the diff. | Guided |
| Independent audits | Runs the validator, the second model (Codex, or a Claude critic when Codex is unavailable) and the risk panel. | Guided |
| Close check | When a session stops, reports a closed task that lacks its audit reports or its memory save, and sends the session back when a done task it worked on lacks its estimate, audit or lesson, or a measure the hook could not take itself (needs `KAIZEN_ITEMS_ROOT`). Some gaps it only logs, such as a missing test-first record, memory search, risk panel, finding verdicts, recheck or proof of an adopted lesson; for missing documents it also reminds the session. | Active |
| Finding verification | Confirms or refutes serious findings, then allows a limited round of corrections and a recheck. | Guided |
| Hidden tests | Scores a worker against tests it is not meant to see. | Guided |
| Full suite | Runs every check and test of the repository and tells a flaky test from a broken one. Two full runs normally go one after the other. | Guided |
| Spot checks | Samples closed tasks and compares them with what the method promised. | Guided |

### Safety
| Function | What it does | Status |
| --- | --- | --- |
| Publishing guard | Stops a push, a pull request, a merge of one or a release until your own words allow it. It only logs a push of code to main with no green run of the full suite. | Active |
| Destructive command guard | Stops force pushes, hard resets, `git clean`, deletion of protected branches, skipped git hooks and killing processes by name. Most other rules only log, recursive deletes included. | Active |
| Commit guard | Stops commits with a secret token in the message or the added lines, or with AI attribution or internal workflow phrases in the message. Its other rules mostly log. | Active |
| Install gate | Stops a plugin install until the plugin was scanned and reviewed. A skill copied or installed straight into the skills folder is only logged. | Active |
| Codex guard | Stops a direct `codex exec`, so Codex runs only through the audit wrapper. | Active |
| Secret file guard | Notices reads of `.env` files, keys and credentials. | Log only |
| Edit surface guard | Notices a worker that uses the edit tools on files outside its brief, and a main session that edits before it names its lane, or edits code itself in an Item. It does not see shell writes. | Log only |
| Quota guard | Notices a worker launched when the account is close to its usage limit (needs the readings of [`tools/usage`](tools/usage/README.md)), or a tagged agent launched without the step before it: a task row, a challenge record or an audit packet. | Log only |

The guards catch common mistakes of a cooperative agent. They are not a sandbox: they do not stop a hostile agent, they miss some ordinary ways to write a command, and they trust the agent when it quotes your approval. [The threat model](hooks/THREAT-MODEL.md) lists the known gaps; read it before you rely on them.

### Parallel work
| Function | What it does | Status |
| --- | --- | --- |
| Hub modes | One session coordinates several workers, in sub chats, terminal panes or both. | Guided |
| Memory queue | Makes heavy work, such as test suites and subagents, wait its turn when RAM is short. While a full suite waits or runs, it normally keeps other new heavy work out. | Active |
| Edit collision warning | Asks before the edit tools change a file that another open session changed in the last 30 minutes. It does not see shell writes and cannot ask in headless runs. | Active |
| Session order | Decides which waiting session goes first when memory is low. | Guided |
| Scratch cleanup | Records temporary folders and processes, and removes what a dead session left. | Guided |
| Watchdog | Wakes the main session when a background agent stalls. | Active |

### Memory and continuity
| Function | What it does | Status |
| --- | --- | --- |
| Automatic context | Loads the latest handoff, status and log when a prompt names a work item (needs `KAIZEN_ITEMS_ROOT`). | Active |
| Save reminder | Warns before context is lost while board changes are not saved to memory. | Active |
| Persistent memory | Keeps decisions and findings between sessions, through [Engram](catalog/mcp.md). | Guided |
| Session handoff and archive | Passes a task to a new session with its exact resume point. For a session with a work item, the close check only logs a handoff that is missing past the context or usage limit, and a session that wrote a handoff and is not archived (needs `KAIZEN_ITEMS_ROOT`). | Guided |
| Memory backup and fallback | Backs up the memory store and checks that it restores, once a day from the first session, when you set a backup folder (`KAIZEN_ENGRAM_BACKUP_DIR`). A file-based fallback exists but is not proven in real use. The close check sends a session with a work item back to save there when a save got no answer from the memory server, or that server is listed as failed or is known not to be set up, and nothing was saved since. Once a save works, it sends the session back to carry the notes of the fallback over (needs `KAIZEN_ITEMS_ROOT`). | Active |
| Topic docs | Writes one technical and one business document per topic. | Guided |

### Measurement and learning
| Function | What it does | Status |
| --- | --- | --- |
| Task metrics | Records time, tokens, cost, findings and estimate against actual per task. The close check takes the last measure by itself when a closed task lacks only that. | Guided |
| Reports | Builds the weekly, per-item and overall reports from recorded data. | Guided |
| Estimate against actual | Prints how far a task was from its estimate when its close is recorded (needs `KAIZEN_ITEMS_ROOT`). | Active |
| Lessons | Keeps what went wrong and the evidence that the fix helps, in [`lessons/`](lessons/README.md). The close check sends a session with a work item back when a lesson it wrote there has no cue key, or repeats a key and names no next step (needs `KAIZEN_ITEMS_ROOT`). | Guided |
| Skill evaluation | Compares results with and without a skill. It makes paid model calls. When a session with a work item commits a change to the `SKILL.md` of a skill that has cases, the close check sends it back to ask you whether to run it (needs `KAIZEN_ITEMS_ROOT`). | Guided |
| Rule retirement | Once a month, from the first session of the day, looks for the guard rules that have not fired in 60 days and asks you to keep or retire each one. It retires nothing by itself. | Active |
| Project hooks and skills | Keeps hooks, scripts and skills local to one project: once you add one ([`tools/project`](tools/project/README.md)), its hooks run by themselves there and its scripts and skills are listed to the session. | Active |

### Installation and control
| Function | What it does | Status |
| --- | --- | --- |
| Installer | Shows its plan first, backs up your files, and can uninstall. | Guided |
| Private overlay | Adds your own private rules to an install without putting them in this repository. | Guided |
| Doctor | Checks each installed part and names what is broken or missing. Runs at the end of an install, once a day from the first session, and when you ask. | Active |
| Liveness check | Finds installed parts that failed or left no trace of use in the last days. Runs once a day from the first session, and when you ask. | Active |
| Progress row | Shows the progress of the current work item above the prompt (needs the folder of your work items). | Active |
| Codex and OpenCode support | Brings the method to other coding agents. | Planned |

The machine-readable contract of all functions, with when each one is due and what proves it ran, is [`checks/functions.json`](checks/functions.json) (function names in Spanish). It is finer-grained than these tables. Each part is described in [`catalog/`](catalog/).

## Project status
- **Platform:** Windows with Claude Code (terminal or desktop app). macOS and Linux are untested.
- **Current focus:** making the functions marked *Guided* and *Log only* act by themselves on Claude Code, before supporting other agents.
- **Stability:** there are no versioned releases yet. `main` changes often, so read [`CHANGELOG.md`](CHANGELOG.md) before you update.
- **License:** [MIT](LICENSE), except the adapted skills listed in [the third-party notices](THIRD-PARTY-NOTICES.md).
- **Known limits:** guards under heavy memory load can time out and block a call. The method also marks each of its own rules that the records do not show kept: `(guidance)`, `(in part)` or `(not yet practiced)`.

## Roadmap
1. **Finish Kaizen for Claude Code**, with every function working on its own and together.
2. **Bring it to other coding agents**, such as Codex and OpenCode, as a plugin.
3. **Later ideas, not started:** an agent that answers business questions with cited evidence, and a desktop assistant on the same method. See [`ROADMAP.md`](ROADMAP.md).

## Quick start
You need 64-bit (x64) Windows, Git for Windows 2.40 or newer (with Git Bash), Claude Code 2.1.295 or newer, and Node 20.19 or newer in the 20 line, 22.12 or newer in the 22 line, or 23 and up. In Git Bash:

```bash
git clone https://github.com/cvelasquezr8/Kaizen.git
cd Kaizen
node tools/install/install.mjs --plan    # shows every action, writes nothing
node tools/install/install.mjs --yes     # installs, then runs the doctor
```

This installs into `~/.claude`, so it applies to all your projects, and it also sets up the external tools Kaizen uses (add `--no-tools` to skip them). Read the plan before you apply it. To try Kaizen in a single project, add `--target "<project>/.claude"` to both commands; that install skips the external tools.

To remove it, run `node tools/install/install.mjs --uninstall --plan`, then the same command with `--yes` in place of `--plan`. For a single-project install, add the same `--target`.

Then start a new Claude Code session and ask for something. The first line of the reply should name the lane, for example `Kaizen: Change`. The [full install guide](#install-on-windows) covers Windows settings, private terms and verification.

## Folders
| Folder | What it holds |
| --- | --- |
| `CORE.md` | The always-on core. The last table says which method doc to read for what. |
| `method/` | Method detail, read on demand. |
| `skills/` | Skills, one folder each with a `SKILL.md`. A folder with `.claude-plugin/plugin.json` and no `SKILL.md` is a mod (a plugin with a hooks module): `item-tasks` shows the progress of the current work item from its `STATUS.md`, with no run record yet (not yet practiced); `edit-collision` asks before editing a file another open session changed in the last 30 minutes. |
| `hooks/` | Claude Code hooks. Guards: `danger-guard`, `sensitive-path-guard`, `commit-guard`, `install-gate`, `codex-guard`, `publish-guard`, `surface-guard`. Advisory: `memcheck-hook`, `memcheck-release`, `watchdog-auto-start`, `task-close-check`, `judge-tripwire`, `worker-report`, `item-context`, `instructions-log`, `precompact-nudge`, `quota-guard`, `daily-start`, `project-hooks`. See `hooks/README.md`. |
| `tools/` | Helper tools: `memcheck`, `watchdog`, `codex-audit`, `memory-fallback` (not yet practiced), `approve-work`, `audit-packet`, `compliance`, `daily`, `engram-backup`, `factory-report`, `function-tests`, `hub`, `judge`, `metrics`, `plan-lint`, `risk-tier`, `run-validator`, `scratch-ledger`, `session-archive`, `skill-eval`, `skill-scan`, `suite`, `surprise-audit`, `waves`, `brain-impact` (needs a code impact map), and the installer (`tools/install`). |
| `catalog/` | What is kept, replaced or excluded from the setup, and why. |
| `templates/`, `evidence/`, `lessons/` | Templates, usage evidence and improvement-loop lessons. |
| `checks/` | `node` scripts that validate the repository. |

## Requirements
- Claude Code (CLI or the desktop app).
- Node 20.19 or newer in the 20 line, 22.12 or newer in the 22 line, or 23 and up (`node --version`).
- Git Bash on Windows for the shell commands below.

## Install on Windows
A Claude Code session can follow these steps in order. Commands run in Git Bash unless the block says `powershell`. The installer keeps a manifest of what it owns and backs up anything of yours before it replaces it; its rules: `tools/install/README.md`. The desktop app reads the same `~/.claude` folder as the CLI, so the steps are the same for both; start a new session after step 6.

### Step 1. Prerequisites
| Tool | Check | Why |
| --- | --- | --- |
| Node 20.19+, 22.12+ or 23 and up | `node --version` | the installer, hooks, tools and checks are Node scripts with no dependencies |
| Git for Windows, with Git Bash | `git --version` | clone and the shell commands below |
| Claude Code 2.1.295 or newer (CLI or desktop app) | `claude --version` | the guards rely on `onFailure: "block"`, which older versions ignore |

These three are required external tools (see External tools). Install Node and Git by hand: the installer only checks them and prints the exact install step as a manual line, because it never elevates. Every other tool comes in step 5.

### Step 2. Windows settings
- Defender: real-time scanning slows every `node` start and `git` call, and the guards have a timeout of 15 to 30 s. In an administrator PowerShell, exclude the clone:

```powershell
Add-MpPreference -ExclusionPath "<Kaizen folder>"
```

  Optional, not part of the steps: the test suites write their scratch folders under `$env:TEMP`. Excluding that folder makes test runs faster, but Defender then stops scanning everything downloaded or unpacked there; if you choose it, undo it later with `Remove-MpPreference -ExclusionPath "$env:TEMP"`.

- Git `core.fsmonitor`: Git for Windows can set it to `true` in the system gitconfig. Then every test repo starts a monitor daemon, and a test can hang. Check with `git config --show-origin --get core.fsmonitor`. When it is `true`, run the tests with `GIT_CONFIG_PARAMETERS="'core.fsmonitor=false'"`, or turn it off for your user with `git config --global core.fsmonitor false`.

### Step 3. Clone
```bash
git clone <Kaizen repository URL> "<Kaizen folder>"
cd "<Kaizen folder>"
```

### Step 4. Private terms
The checks and the `commit-guard` hook scan for private names listed in `checks/private-terms.local.txt` (one name per line). The file is kept out of git, so a fresh clone does not have it. Create it now, before the install: the installer copies it to `kaizen/private-terms.txt` for `commit-guard` only when it exists. Without it, set `KAIZEN_ALLOW_NO_PRIVATE_TERMS=1` to run the checks with the generic scans only (see Verify).

### Step 5. Install
Print the plan first; it writes nothing. Then apply it.

```bash
node tools/install/install.mjs --plan
node tools/install/install.mjs --yes
```

User scope is `~/.claude`; for one project add `--target "<project>/.claude"`. For your private owner layer add `--overlay "<private overlay folder>"` to both commands: a folder with `owner-rules.md` (required), and optionally `RTK.md`, `accounts.json` and `output-styles/`. `CLAUDE.md` becomes your owner text plus the core block. The overlay stays in your own folder and is never copied into Kaizen. The install records that folder: a later run without `--overlay` on a target directly in your user home uses it again and says so in the first line of the plan (any other target stops and asks), and `--no-overlay` leaves it out, keeping what it had placed as yours. `--yes` ends by running the doctor (step 7).

External tools: on the user scope (`~/.claude`) the same two commands also handle the tools listed in `tools/install/deps.json` (see External tools). `--plan` prints, after the Kaizen lines, `present <tool> <version>` for each tool already there, else the exact `install`, `upgrade`, `configure` (MCP registration) and `verify` commands, then the `manual` lines: the logins and keys you do yourself (each line names its command), plus Node and Git when they are missing. `--yes` runs them through official channels with pinned versions and verifies each tool. A rerun on a set-up machine prints only `present` and `manual` lines. A failed recommended tool is reported and the run goes on; a failed required tool stops the remaining tool installs and the run exits 5. An MCP server that registered but that Claude Code could not check from this folder prints `unchecked <tool>`: that is not a failure; restart Claude Code and `/mcp` shows it. Your own choices go in an optional `deps.local.json` in the overlay folder (tools to add or skip, values such as a second Codex home; never a secret). A project-scope target skips this part.


### Step 6. KAIZEN_ROOT
The `task-close-check` hook and most checks read `KAIZEN_ROOT` from the `"env"` block of `~/.claude/settings.json`. Check that it points at this clone, and set it if it is missing or points elsewhere (older installer versions do not set it). From the clone folder (`pwd -W` gives the path with forward slashes; a backup is made once, and nothing is written when the value is already right):

```bash
node -e '
const fs = require("fs"), p = require("os").homedir() + "/.claude/settings.json", root = process.argv[1];
const s = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "")) : {};
const old = (s.env || {}).KAIZEN_ROOT;
if (old === root) { console.log("KAIZEN_ROOT already " + root); process.exit(0); }
if (fs.existsSync(p) && !fs.existsSync(p + ".bak-kaizen-root")) fs.copyFileSync(p, p + ".bak-kaizen-root");
s.env = { ...s.env, KAIZEN_ROOT: root };
fs.writeFileSync(p, JSON.stringify(s, null, 2) + "\n"); console.log("KAIZEN_ROOT " + (old ?? "(unset)") + " -> " + root);' "$(pwd -W)"
```

Optional keys in the same block: `KAIZEN_ITEMS_ROOT` (optional: the folder that holds your work items, for the `item-context` hook and the item checks of `task-close-check`; set it by hand) and `KAIZEN_CODEX_SECOND_HOME` (a second Codex login, see `tools/codex-audit/README.md`). Restart Claude Code after changing settings.

### Step 7. Verify
```bash
node checks/doctor.mjs; echo "doctor exit $?"
node checks/liveness.mjs; echo "liveness exit $?"
```

For a project-scope install add `--home "<project>"` to both commands; without it they check `~/.claude`. Add `--user-home "$HOME"` to the doctor command only: the store of your project hooks is in your home folder, not in the project.

- Doctor: healthy is every item `OK`, with `MISSING` only for adapters you did not install (each line names its fallback; see Adapters). Exit 0 is healthy. Exit 5 means a required external tool is missing or broken (its `BROKEN` line names it; run step 5 again). Exit 4 means the only `BROKEN` items are `liveness`, `start-context`, `schedule` or `project-store`, and it also hides any `UNKNOWN` item, so read every line: the install is fine only when no item is `UNKNOWN` and, if `liveness` is `BROKEN`, every liveness component is `DORMANT` (a fresh machine has no session transcripts yet). A `start-context` line over its budget is not fixed by an install step: see what loads with `/context` and take out what is not needed. `instructions-core` is `UNKNOWN` until a session has started with the core, so run the doctor again in the new session below. Exit 3 means an item is `UNKNOWN` (a file or the Claude Code version could not be read). Exit 1 means an item is `BROKEN`: run step 5 again and read the line.
- Liveness: on a fresh machine most components are `DORMANT` (no run recorded yet) and it exits 1. They turn `OK` once sessions use them. `BROKEN` (a hook that failed, timed out or is not wired) needs a fix; `DORMANT` only needs use.
- Start a new session in the folder where Kaizen should be active. `MSYS_NO_PATHCONV=1 claude -p "/context"` must list your `CLAUDE.md` (with the core block) and the Kaizen skills.

### Step 8. What the installer does not carry
Kaizen installs what it owns (the core, its skills, agents, hooks, tools and guard settings, plus the optional overlay) and the external tools of `tools/install/deps.json` (step 5). Plugins, memory content, other skills and hooks, the status line layout, CLI logins (gh, Codex) and scheduled tasks come from your previous setup. Keep a private list of them and carry each one by hand; Adapters says what Kaizen does when one is missing. Bring third-party plugins, skills and agents in after step 5, through the quarantine flow of `catalog/plugins.md` and `catalog/skills.md` (scan, review by a validator that did not fetch it, inventory, install); the `install-gate` guard enforces it for plugins and only logs a skill put straight into the skills folder (`hooks/install-gate/README.md`). Copy plain files such as an old `settings.json` with every Claude session closed, and drop its `enabledPlugins` and `extraKnownMarketplaces` keys so no plugin returns unscanned; then run step 5 again: the installer keeps your keys and adds back any Kaizen hook entry the file lacks.

## External tools
`tools/install/deps.json` declares the tools Kaizen needs outside this repository, each with a tier, a check, a pinned version, install commands per platform (Windows first, Linux and WSL second), MCP registration and a verify step; `catalog/external-tools.md` says why each one is there. The installer handles them in step 5; the doctor reads the same file.

- Required (Node, Git, Claude Code, Engram): the doctor reports a missing one as `BROKEN` and exits 5. Engram is required because the memory rules depend on it. Git and Node are manual steps on every platform.
- Recommended (Codex, rtk, gh, chrome-qa) and optional (context7, ccstatusline): a missing one is `MISSING` with its fallback, never an error.
- An MCP entry you already have under the same name is kept as yours, never replaced.

## Adapters
These are not external tools; each is optional and the doctor reports a missing one as `MISSING` with its fallback.

| Adapter | Fallback when absent |
| --- | --- |
| ponytail plugin | the core's smallest-change rule |

## Manual install (fallback)
The numbered blocks below are the manual fallback, for when you cannot run the installer.

Kaizen is the working method; it replaces other harness instructions. Remove other harnesses' instruction blocks from the target `CLAUDE.md` (keep a backup) so only the Kaizen core gives workflow rules.

Pick a scope. User scope applies to every project (`~/.claude`). Project scope applies to one project (`<project>/.claude`). Run the blocks in order in one Git Bash window. They are safe to run again: a second run makes no new backups when nothing changed, does not add the core twice and replaces only the Kaizen core block, skills and hooks.

```bash
KAIZEN_ROOT="<path of your Kaizen clone>"
TARGET="$HOME/.claude"                  # user scope; for project scope: "<project>/.claude"
STAMP=$(date +%Y%m%d-%H%M%S)
mkdir -p "$TARGET"
```

### 1. Core
The core sits in `$TARGET/CLAUDE.md` between the lines `<!-- kaizen-core:start -->` and `<!-- kaizen-core:end -->`, with `KAIZEN_ROOT` filled in. A marker counts only when it is the whole line; the same text inside a longer line is plain text. With one start line followed by one end line, the text between them is replaced with the current `CORE.md`; everything outside them stays byte for byte, and the file keeps its line endings. With no marker lines the block is appended, in the line ending of the file (of `CORE.md` for an empty or missing file). Any other layout (two blocks, a lone marker, the end line first) prints `core markers must be one start line followed by one end line, stopped` and exits 1 without a write or a backup. When the text is already current, nothing is written and the step prints `core up to date`. A missing file is created. Before any write to an existing file a backup `CLAUDE.md.bak-$STAMP` is made and never overwritten. `node --test checks/install-core.test.mjs` runs this step in temporary folders.

```bash
C="$TARGET/CLAUDE.md"
node -e '
const fs = require("fs"); const [rootArg, file, stamp] = process.argv.slice(1);
// Files are handled as latin1 text, which maps bytes 1:1, so bytes outside the block are never altered.
const root = Buffer.from(rootArg, "utf8").toString("latin1");
const S = "<!-- kaizen-core:start -->", E = "<!-- kaizen-core:end -->";
const old = fs.existsSync(file) ? fs.readFileSync(file, "latin1") : "";
const core = fs.readFileSync(rootArg + "/CORE.md", "latin1").replace(/^KAIZEN_ROOT=[^\r\n]*/m, () => "KAIZEN_ROOT=" + root);
const save = (text) => {
  const bak = file + ".bak-" + stamp;
  if (fs.existsSync(file)) { if (fs.existsSync(bak)) { console.log("backup " + bak + " already exists, stopped"); process.exit(1); } fs.copyFileSync(file, bak); }
  fs.writeFileSync(file, Buffer.from(text, "latin1"));
};
const at = (m) => [...old.matchAll(new RegExp("(?<![^\\n])" + m + "(?=\\r?(?:\\n|$))", "g"))].map((x) => x.index);
const [s, e] = [at(S), at(E)];
const nl = (old === "" ? core : old).includes("\r\n") ? "\r\n" : "\n";
const body = core.replace(/\r\n/g, "\n").replace(/\n?$/, "\n").replace(/\n/g, nl);
if (s.length + e.length === 0) {
  const sep = old === "" ? "" : (old.endsWith("\n") ? "" : nl) + nl;
  save(old + sep + S + nl + body + E + nl); console.log("core appended"); process.exit(0);
}
if (s.length !== 1 || e.length !== 1 || e[0] < s[0]) { console.log("core markers must be one start line followed by one end line, stopped"); process.exit(1); }
const next = old.slice(0, s[0] + S.length) + nl + body + old.slice(e[0]);
if (next === old) { console.log("core up to date"); process.exit(0); }
save(next); console.log("core refreshed");' "$KAIZEN_ROOT" "$C" "$STAMP"
```

A project-level `CLAUDE.md` may instead import the core with a line `@<path>/CORE.md`. When that path is outside the project folder, Claude Code loads it only after you approve it once in an interactive session in that project; headless `claude -p` runs skip it until then.

### 2. Skills
Kaizen skill folders are copied into `$TARGET/skills`. A skill folder of yours with the same name and different content is first moved into `$TARGET/skills.bak-$STAMP`.

```bash
mkdir -p "$TARGET/skills" && for s in "$KAIZEN_ROOT"/skills/*/; do
  n=$(basename "$s"); d="$TARGET/skills/$n"
  if [ -d "$d" ] && ! diff -rq "$s" "$d" > /dev/null; then
    mkdir -p "$TARGET/skills.bak-$STAMP" && [ ! -e "$TARGET/skills.bak-$STAMP/$n" ] && mv "$d" "$TARGET/skills.bak-$STAMP/$n" || { echo "backup of $n failed, stopped"; break; }
  fi
  rm -rf "$d" && cp -r "$s" "$d" || { echo "copy of $n failed, stopped"; break; }
done
```

### 3. Hooks
The hooks import the tools by relative path, so `hooks/` and `tools/` are copied side by side into `$TARGET/kaizen`. `$TARGET/settings.json` is backed up (unless it already holds the Kaizen hooks) and the hook entries of `hooks/settings.snippet.json` are merged in: the twelve advisory hooks (among them the `judge-tripwire` SubagentStop, the `instructions-log` InstructionsLoaded, the `quota-guard` agent launch and the `daily-start` SessionStart ones) and the seven guards (`danger-guard`, `sensitive-path-guard` with the judge rules, `commit-guard`, `install-gate`, `codex-guard`, whose one rule is critical and denies in every mode, `publish-guard` and `surface-guard`; each runs with `onFailure: "block"`, which needs Claude Code 2.1.295 or newer). The guards read `$TARGET/kaizen/guards.json` (every guard in `log` mode, where some rules of `danger-guard`, `commit-guard` and `install-gate` are set to `enforce`; `codex-guard` and `publish-guard` ship as `enforce`, which for `publish-guard` is what makes it deny, except its rule `local-merge`, which ships in `log`; a `guards.json` you edited keeps your text, so add that entry by hand right after the install, see `hooks/README.md`) and `commit-guard` reads `$TARGET/kaizen/private-terms.txt` when it exists. Everything else in the file is kept; the file is rewritten as formatted JSON. Known defect (2026-12-15): under memory load the guards have timed out and, with `onFailure: "block"`, blocked the call; three crash fixes are in the clone but not installed yet.

```bash
mkdir -p "$TARGET/kaizen" && cp -r "$KAIZEN_ROOT/hooks" "$KAIZEN_ROOT/tools" "$TARGET/kaizen/"
[ -f "$TARGET/kaizen/guards.json" ] || cp "$KAIZEN_ROOT/hooks/guards.default.json" "$TARGET/kaizen/guards.json"
[ ! -f "$KAIZEN_ROOT/checks/private-terms.local.txt" ] || cp "$KAIZEN_ROOT/checks/private-terms.local.txt" "$TARGET/kaizen/private-terms.txt"
S="$TARGET/settings.json"; B="$S.bak-$STAMP"
{ [ ! -f "$S" ] || grep -q "kaizen/hooks/" "$S" || { [ ! -e "$B" ] && cp "$S" "$B"; }; } && node -e '
const fs = require("fs"); const path = require("path"); const [root, target] = process.argv.slice(1);
const home = path.resolve(target, "kaizen").replace(/\\/g, "/");
const snippet = JSON.parse(fs.readFileSync(root + "/hooks/settings.snippet.json", "utf8").split("<KAIZEN_HOME>").join(home));
const file = path.join(target, "settings.json");
const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
settings.hooks = settings.hooks || {};
for (const [event, groups] of Object.entries(snippet.hooks)) {
  const list = settings.hooks[event] = settings.hooks[event] || [];
  for (const g of groups) {
    const cmd = g.hooks[0].command;
    if (!list.some((x) => (x.hooks || []).some((h) => h.command === cmd))) list.push(g);
  }
}
fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
console.log("hooks merged into " + file);' "$KAIZEN_ROOT" "$TARGET"
```

If your settings run `gentle-ai review stop-hook`, remove those entries: the task-close check replaces them (see `hooks/README.md`).

### 4. Agents
Each Kaizen agent in `agents/` is copied into `$TARGET/agents`. An agent file of yours with the same name and different content is first moved into `$TARGET/agents.bak-$STAMP`. The two agents Kaizen retires (`gentle-ai-explore`, `qa-runner-haiku`) are moved there too when present. Any failure stops the step without closing the window.

```bash
( mkdir -p "$TARGET/agents" || exit 1
  B="$TARGET/agents.bak-$STAMP"
  for a in "$KAIZEN_ROOT"/agents/*.md; do
    n=$(basename "$a"); d="$TARGET/agents/$n"
    if [ -f "$d" ] && ! cmp -s "$a" "$d"; then
      mkdir -p "$B" && [ ! -e "$B/$n" ] && mv "$d" "$B/$n" || { echo "backup of $n failed, stopped"; exit 1; }
    fi
    cp "$a" "$d" || { echo "copy of $n failed, stopped"; exit 1; }
  done
  for n in gentle-ai-explore.md qa-runner-haiku.md; do
    if [ -f "$TARGET/agents/$n" ]; then
      mkdir -p "$B" && [ ! -e "$B/$n" ] && mv "$TARGET/agents/$n" "$B/$n" || { echo "retire of $n failed, stopped"; exit 1; }
    fi
  done
  echo "agents installed" )
```

### 5. Start
Start a new Claude Code session. After changing hooks, restart the session.

### 6. Doctor
Run the doctor at the end of the install. It only reads, never writes: core block current, skills and agents equal to Kaizen, the Kaizen hooks in `settings.json`, one line per guard (`OK guard-<name>: <mode>`, and whether it passes a harmless input and the Claude Code version honors `onFailure`), `OK guard-judge: enforce` for the judge rules, `OK hook-tripwire: advisory` for the SubagentStop tripwire, `instructions-core` (the core block is in the latest session's recorded instruction loads; UNKNOWN until a session has been recorded), the tools present, and the adapters (Engram, Codex, rtk, the context7 and chrome-qa MCP servers, ponytail) with the fallback for any that is missing. For ponytail it says whether the plugin is enabled.

```bash
node "$KAIZEN_ROOT/checks/doctor.mjs"                     # user scope; for project scope add --home "<project>" --user-home "$HOME"
```

One line per item: `OK`, `BROKEN` (fix it by running that install step again; a `start-context` line over its budget is not fixed by an install step: see what loads with `/context` and take out what is not needed; under a `project-store` line each problem says what to do), `UNKNOWN` (the file could not be read or parsed) or `MISSING` (an adapter that is absent, with its fallback; never an error). Exit `0` when nothing is BROKEN or UNKNOWN, `1` when any item is BROKEN, `4` when `liveness` or `start-context` or `schedule` or `project-store` are the only BROKEN items, `3` when none is BROKEN but any is UNKNOWN. `--home <dir>` is the folder that holds `.claude` and `.claude.json` (default: your home folder); `--kaizen <dir>` is the clone to compare with (default: this one); `--project <dir>` also reads `<dir>/.mcp.json` for the MCP servers (a project entry overrides the user entry of the same name). `node --test checks/doctor.test.mjs` runs it against scratch profiles.

## macOS
Not walked through on macOS yet. The steps should be the same with the macOS paths, but treat them as untested.

## Verify
The checks scan for private names listed in `checks/private-terms.local.txt` (one name per line). That file is kept out of git, so a fresh clone does not have it: create it, or set `KAIZEN_ALLOW_NO_PRIVATE_TERMS=1` to run only the generic scans.

```bash
cd "$KAIZEN_ROOT"
KAIZEN_ALLOW_NO_PRIVATE_TERMS=1 node checks/check-core.mjs --strict
KAIZEN_ALLOW_NO_PRIVATE_TERMS=1 node checks/check-method.mjs
KAIZEN_ALLOW_NO_PRIVATE_TERMS=1 node checks/check-skills.mjs
node checks/check-hooks.mjs
node checks/check-auditor-prompts.mjs
node checks/check-prompts.mjs
node --test checks/install-core.test.mjs
node --test checks/install-agents.test.mjs
node --test tools/memory-fallback/memory-fallback.test.mjs
node --test checks/doctor.test.mjs
node --test checks/check-skills.test.mjs
node --test checks/check-hooks.test.mjs
node --test checks/check-auditor-prompts.test.mjs
node --test tools/install/install*.test.mjs
```

Without the file and without the variable, each check prints `FAIL private-terms.local.txt missing or empty (set KAIZEN_ALLOW_NO_PRIVATE_TERMS=1 to run with generic patterns only)`. `checks/check-catalog.mjs` compares the catalog with the author's own setup, so on another machine it can fail where the setups differ. Known defect (2026-12-16): it crashes on a profile without `~/.claude/skills`; it is not a step of the install check.

Then, from the folder where Kaizen should be active (the project folder for project scope):

```bash
MSYS_NO_PATHCONV=1 claude -p "/context"
```

`/context` lists the memory files (your `CLAUDE.md` with the core) and the skills. In Git Bash, `MSYS_NO_PATHCONV=1` stops `/context` from being turned into a Windows path. To see the hooks fire, add `--debug-file <log>` to a `claude -p` run that uses Bash or launches a subagent: the log has one `Hooks:` line per hook it runs.

To test a project-scope install in isolation, run `claude -p` with `--setting-sources project` from a folder outside your home folder. Claude Code also reads `CLAUDE.md` files in parent folders, so a test folder under your home folder picks up `~/.claude/CLAUDE.md`.

## Uninstall
If you installed with the installer, use `node tools/install/install.mjs --uninstall --yes` instead (add the `--target` you installed with, if any). The script below is only for the manual install: it deletes what is in the `kaizen` folder, where the installer keeps its backups, but never `kaizen/projects`, the store of your project hooks, scripts and skills.

Use the same `KAIZEN_ROOT` and `TARGET` as the install. For `CLAUDE.md` and `settings.json`, the newest install backup is restored when one exists. Without a backup (the file did not exist before the install), the core block and the Kaizen hook entries are removed and the rest is kept. Kaizen skill folders are removed (and `skills/` itself when it is left empty), your backed-up skills are put back, and `$TARGET/kaizen` is deleted. When `$TARGET/kaizen/projects` is there, it stays (a link stays as it is and is not followed), everything else in `$TARGET/kaizen` is deleted, and the last line says so. When `$TARGET/kaizen` is itself a link, only the link goes and nothing in the folder it leads to is touched.

```bash
node -e '
const fs = require("fs"); const path = require("path"); const [root, t] = process.argv.slice(1);
const newest = (f) => fs.readdirSync(t).filter((n) => n.startsWith(f + ".bak-")).sort().pop();
const c = path.join(t, "CLAUDE.md"); let b = newest("CLAUDE.md");
if (b) fs.copyFileSync(path.join(t, b), c);
else if (fs.existsSync(c)) {
  const s = fs.readFileSync(c, "utf8").replace(/(\r?\n)?<!-- kaizen-core:start -->[\s\S]*?<!-- kaizen-core:end -->\r?\n?/, "");
  if (s.trim()) fs.writeFileSync(c, s); else fs.rmSync(c);
}
const sp = path.join(t, "settings.json"); b = newest("settings.json");
if (b) fs.copyFileSync(path.join(t, b), sp);
else if (fs.existsSync(sp)) {
  const s = JSON.parse(fs.readFileSync(sp, "utf8"));
  for (const [ev, gs] of Object.entries(s.hooks || {})) {
    s.hooks[ev] = gs.map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !/kaizen\/hooks\//.test(h.command || "")) })).filter((g) => g.hooks.length);
    if (!s.hooks[ev].length) delete s.hooks[ev];
  }
  if (s.hooks && !Object.keys(s.hooks).length) delete s.hooks;
  if (Object.keys(s).length) fs.writeFileSync(sp, JSON.stringify(s, null, 2) + "\n"); else fs.rmSync(sp);
}
for (const n of fs.readdirSync(path.join(root, "skills"))) fs.rmSync(path.join(t, "skills", n), { recursive: true, force: true });
const sb = newest("skills");
if (sb) for (const n of fs.readdirSync(path.join(t, sb))) fs.cpSync(path.join(t, sb, n), path.join(t, "skills", n), { recursive: true });
const sd = path.join(t, "skills"); if (fs.existsSync(sd) && !fs.readdirSync(sd).length) fs.rmdirSync(sd);
const k = path.join(t, "kaizen"), store = path.join(k, "projects");
const kept = !fs.lstatSync(k, { throwIfNoEntry: false })?.isSymbolicLink() && fs.lstatSync(store, { throwIfNoEntry: false });
if (kept) for (const n of fs.readdirSync(k)) { if (n.toLowerCase() !== "projects") fs.rmSync(path.join(k, n), { recursive: true, force: true }); }
else fs.rmSync(k, { recursive: true, force: true });
console.log("Kaizen removed from " + t + (kept ? "; " + store + " stays: it holds your project hooks, scripts and skills" : ""));' "$KAIZEN_ROOT" "$TARGET"
```

The backups stay in place; delete them yourself once you are happy.

## Known limits
- Watchdog limits: see `hooks/README.md`, Known limits.

## License
Kaizen is released under the [MIT license](LICENSE). Some skills are adapted from other projects and keep their own license: see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
