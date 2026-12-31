# Hidden judge
Read when: Writing, running or scoring a hidden judge
Core rule: CORE.md, Done means. The auditors: `method/judges.md`.

## Hidden judge
- The judge is a set of tests the implementation worker cannot read. (not yet practiced)
- A separate test-writer worker (Sonnet, high effort) writes it from the specs. The orchestrator briefs that worker with the specs quoted, before the implementation worker starts. The orchestrator never writes the tests. The implementation worker never writes, sees, edits or is told about them. (not yet practiced)
- Location: keys and hidden test files are stored only with `node tools/judge/judge.mjs put <item> <task> <file>`. The tool keeps them in a random store folder recorded only in `judge.json`, outside the project worktree. The test-writer writes the tests in a scratch folder outside the worktree; the orchestrator puts them and deletes the scratch copy. (not yet practiced)
- Hiding is enforced by not telling the worker the path, not by file permissions. If a worker names or opens that path, the run is contaminated: rewrite the tests and run again. (guidance)
- To run: `node tools/judge/judge.mjs test <item> <task>`, or `node tools/judge/judge.mjs test <item> <task> --into <temp copy of the worker result>` for tests that import files next to them (the tool copies the tests in, runs them and deletes the copies; it stores them as `*.judge.test.<ext>`, so they never clash with visible tests). Plans, briefs, task tables and logs write only that command, never a store path: a named path contaminates every run that reads it. (not yet practiced)
- Cover each spec rule, including a case where plain tests pass but the behavior is wrong. Skip what the worker's own tests already cover. (not yet practiced)

## Hidden score
- (guidance) Score = passed hidden assertions / total hidden assertions x 100, per task and per probe run.
- It lives only in an orchestrator-only file outside the project and outside memory mirrors: `<judge home>/scores/<item>.md`, by default `~/.kaizen/scores/<project>.md` with the item name as `<project>`; a table Time / Task / Run / Value written by `tools/judge score`. Never in the task log, the feature document or memory.
- Exception: the item's metrics report (`tools/metrics/README.md`) shows the score only when generated with `--close` at item close, after the last worker has finished; without `--close` it says `hidden until close` and the score file is never opened.
- Only the orchestrator reads it. Workers and editors never see it.
- Use: decide which tasks trigger a lesson (`method/improve-loop.md`) and compare a probe before and after, same task and same model.
- The score is not the verdict. Done still needs Done means.
