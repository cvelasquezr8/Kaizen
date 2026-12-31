# Worker brief
Read when: Writing a worker brief
Core rule: CORE.md, Who decides. Roles: `method/execution.md`.

## Worker brief
Reference, never paraphrase. An Item brief holds: (guidance)
- Feature document path, task id and linked specs (`Spec: <feature doc>, T2, S3-S4`). The worker reads down to the Log heading, not past it. (in part)
- The brief and the prompt that launches the worker each hold the line `Task type: <type>`, at line start, with the type of the task row, as the report hook reads it only from the worker's first message. For a `bugfix` the worker answers with `cause` (`agents/worker.md`, Report). (not yet practiced)
- Agent descriptions start with `[Tn/rk]` (`[T3/r2]`; `[T3]` = round 1). Tokens and cost roll up per task and round (`tools/metrics/README.md`). The id in the tag is the one of the board row, because `metrics measure` counts only what is tagged with it. (in part)
- Allowed edit surfaces: `Surface root: <absolute repo root>`, then one `Surface: <path>` per file or folder (`/` ends a folder), the scratch folder too, each at line start (`hooks/surface-guard/README.md`); nothing wider, more needs a new brief. Never the hidden judge path. (in part)
- Existing helpers to reuse for shared state (a record, list entry, file or setting other commands also touch) and the invariants they keep (ordering, uniqueness, validation, normalization). Never re-implement that step inline. (guidance)
- Acceptance criteria, quoted from the specs. Each `AC<n>` line of those specs is quoted too. (guidance)
- Validation commands, exact, run in the foreground, each with its `Expected:` result. (not yet practiced)
- Known environmental failures: each exact command line that fails in the baseline run before the worker starts, with its failing tests; only those may be `KNOWN_FAIL`. (in part)
- Skill paths to load, only those that match the task. Planning advice: about 400 changed lines per task, never a hard cap. (guidance)
- "One test suite at a time, never in the background or in parallel." (not yet practiced)
- Return format: the `agents/worker.md` report block, as written there (`worker-report` fence, statuses DONE, DONE_WITH_CONCERNS, PARTIAL, BLOCKED, NEEDS_CONTEXT; a human choice is NEEDS_CONTEXT with a closed list of options). Unmet specs go in `summary`. The orchestrator, never the worker, removes scratch. (in part)
Change-lane variant: no feature document, no spec ids. The brief holds the owner's request verbatim, the short plan, `Surface:` lines, acceptance criteria, and the validator command with its `Expected:` line, the line `Task type: bugfix` when it fixes a bug, plus the return format. (guidance)
