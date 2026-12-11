# Execution
Read when: Briefing a worker, roles and models, TDD, code details (lint, CRLF exceptions, comments), relaying a blocking choice
Core rule: see CORE.md, Who decides and Code. This file adds only what CORE.md does not say.

## Roles and models
| Role | Model | Does | Never |
| --- | --- | --- | --- |
| Owner | person | product and business decisions | - |
| Orchestrator | latest Opus | plans each task with validators, briefs workers, answers every worker question, checks diffs, owns git, decides on findings | writes code or tests |
| Worker | Sonnet, high effort (`worker`) | code, tests, fixes, focused checks for one bounded task | decide, commit, stage, push, delegate |
| Test-writer | Sonnet, high effort, a different worker | hidden judge tests from the specs, before the worker starts (`method/judges.md`) | touch product code |
| Auditors | any model that did not author the work | `method/judges.md` | audit own work |

- A worker with a design doubt, a spec conflict or a plan defect stops and sends the exact question, with options, to the orchestrator. Kill only processes you started, by PID; never by name or as a tree.
- After an auditor asks for corrections, the worker reports the full finding (check, evidence, `file:line`, suggested fix) and waits for the exact instruction.
- `maxTurns` in the agent file caps one run (`worker` 300, `validator` 150: about twice the longest single-prompt run seen, 154 and 72 turns). A run that hits it stops and returns marked partial (Claude Code 2.1.246 or newer; Kaizen already needs 2.1.295 for its guards): resume that same agent with the next step; never relaunch it from zero.
- Hub and task chats: one orchestrator chat (the hub) per item. Each task runs in its own chat named `<task id> - <short name> - <state>` (in progress, done, question), in task order, whatever the hub chat is called. A task blocked on an owner decision moves to the question state, and the hub goes on with the tasks that do not depend on it. No task is done until the hub confirms it. One topic per session: the hub keeps its item; a request on another topic goes to its own session, and the hub delegates a long task to a worker session instead of running it in its own context.
- Map an installed skill's status words onto the worker statuses below.

## Worker brief
Reference, never paraphrase. An Item brief holds:
- Feature document path, task id and linked specs (`Spec: <feature doc>, T2, S3-S4`). The worker reads down to the Log heading, not past it.
- Every agent description starts with `[Tn/rk]`. Example `[T3/r2]`; `[T3]` = round 1. Tokens and cost roll up per task and round (`tools/metrics/README.md`).
- Allowed edit surfaces: exact repo-relative paths, one per line, nothing wider. Never the hidden judge path.
- Existing helpers to reuse for shared state (a record, list entry, file or setting other commands also touch) and the invariants they keep (ordering, uniqueness, validation, normalization). Never re-implement that step inline.
- Acceptance criteria, quoted from the specs.
- Validation commands, exact, run in the foreground, each with its `Expected:` result.
- Known environmental failures: exact test names or command lines that already fail on the base. Any other failure forces `partial`.
- Skill paths to load, only those that match the task. Planning advice: about 400 changed lines per task, never a hard cap.
- "One test suite at a time, never in the background or in parallel."
- Return format: `status` (completed, partial or blocked; a human choice is `blocked` with a closed list of options); specs covered and not satisfied; files changed, one line each; `<command>: <result>` per command; risks and the paths of any scratch folder made outside the repo. The orchestrator removes scratch; the worker never does.
Change-lane variant: no feature document, no spec ids. The brief holds the owner's request verbatim, the short plan, allowed paths, acceptance criteria, and the validator command with its `Expected:` line, plus the return format.

## Test-first
Skill: `tdd` (published in skills/tdd). This section is the rule it implements.
- Runnable deterministic test and clear expected result: RED first (observe the failure), then GREEN with the minimum change, then refactor while green.
- One RED test per requested rule. Assert every observable effect: output, exit code, persisted data, and that rejected input changes nothing. Go through the public interface. Cover the cases the rule names (examples, boundaries, errors).
- One test per existing behavior the change touches (it shares the code you changed). Add no other cases.
- Differential check when shared code changed and a sibling command the request never named uses it: run that command with the new input on a copy of the base commit (temp folder, never committed) and on the change; compare stdout, stderr and exit code. Any unrequested difference is a regression: fix it and pin it with a test.
- A new or changed command, option or message updates its help text and docs.
- Scratch lives in a system temp folder, never inside the repo. If it must be inside, use an ignored path and remove it.
- Exception (passive docs, no runner, no meaningful RED): say which, then run proportionate checks. Never claim RED or GREEN that was not observed.

## Code rules
CORE.md, Code, is the base. Also:
- Run the linter on the changed files; report old warnings, do not fix them unasked.
- After editing, check `git diff --stat` and revert formatting noise.
- Comments state the problem, the solution, what was seen, and why a choice was made. No ids or names (`method/safety.md`, Internal ids).
- `sed -i` strips CRLF (`method/runtime.md`); use the edit tool.

## Commits
- Who commits, when, branch and size: `method/safety.md`, Branches and commits.
- Record the commit that holds each task in its Detail cell.

## Metrics rows
Command: `node tools/metrics/metrics.mjs record <item-dir> <kind> key=value ...` (fields: `tools/metrics/README.md`).
- Record a `session` row with each session id of the item (the transcript file name without `.jsonl`, `method/runtime.md`) when the item starts and when a new session joins; record a `tag` row for an agent that ran without a tag.
- Record an `audit` row per auditor (`auditor=validator|codex|verifier|recheck`, case-sensitive, agents in `tools/metrics/README.md`; a Codex fallback run as a validator agent is `validator`; the merged row is `verifier`) once, after the verifier's verdict, with `found_confirmed` (the ledger is append-only, so a row is never edited later); record a `codex` row after each Codex audit with its saved log (`> <log> 2>&1`).
- Record a `correction` row when a correction batch starts, and a `tdd` row after the worker reports RED and GREEN.
- Record a `task` row with type and estimate at plan approval. Types: guard/hook, tool, doc/method, migration, product feature, bugfix, other.
- Record a `close` row at task close.
- Record an `escaped` row when a defect is found after its task was closed.

## Hub and worker session
Only on the owner's order (`hub-worker` skill): the hub is this Opus session, the worker his other Sonnet session. The worker takes every work decision from the hub, never commits, and stops at its quota limit with a handoff file.

## Skills precedence
- Map an installed skill's steps onto these roles: its "implementer" is the worker, its "reviewer" an auditor, its "controller" the orchestrator.
- A skill's reviewer never replaces the two auditors. Plans live in the feature document.
- A verifier's probes are test requirements; the worker writes the test code.

## Blocking choices
- Relay a worker's or tool's blocking choice to the owner as a whole: why input is needed, every group header and question in order, every option label and description, the selection mode and the allowed answer syntax. Never summarize, reorder, merge or pick one.
- Then stop: do no work that depends on the choice until a valid answer arrives.
- Accept only an answer inside the choice's allowed set. On an invalid answer, present the whole choice again and wait.
