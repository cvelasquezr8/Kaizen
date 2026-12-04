---
name: tdd
description: Test-first checklist for any feature, bugfix or behavior change that has a runnable deterministic test. RED first and observed failing, then GREEN with the minimum change, then refactor; one RED test per requested rule, one test per touched existing behavior, a differential check of sibling commands against a base copy in a temp folder, tests that assert every observable effect through the public interface. Use before writing implementation code, when briefing a worker on tests, or on "test first", "RED GREEN", "regression test". Replaces test-driven-development.
---

# tdd

Executable checklist of the test-first part of `method/execution.md` (Kaizen repo, `KAIZEN_ROOT`). A test never seen failing may test nothing.

Roles:
- The worker (`gentle-ai-worker`, Sonnet high effort) writes the tests and the code. Workers never decide and never commit.
- The orchestrator does not write code or tests. It puts this checklist in the worker brief and observes the RED and GREEN evidence in the worker's report, then spot-checks one reported command.
- A design doubt or a silent spec goes to the orchestrator as an exact question with options. The worker never guesses.
- Owner rules beat this skill.

## When it applies

Apply it to every behavior change that has a runnable, deterministic test and a clear expected result. An installed test framework alone does not make a change testable.

Exceptions, exactly these: passive documentation, no runner available, no meaningful RED (`method/execution.md`). Name the exception in the report and run a proportionate functional or structural check instead. Never claim a RED or GREEN that was not observed. A worker unsure whether an exception applies stops and asks the orchestrator.

## The cycle

1. RED: one test per requested rule (each spec the task covers). Run it. It must fail because the behavior is missing, not because of a typo or an error. A test that passes at once checks existing behavior: fix the test.
2. GREEN: the minimum code that passes. No option, abstraction or improvement the test does not ask for. A failing test means fix the code, not the test.
3. REFACTOR: only while green. Remove duplication, improve names. No new behavior.

Code written before its test is discarded and rewritten from the test.

## What each test asserts

- Every observable effect of the rule: exit code, exact stdout and stderr, returned values, persisted data. For rejected input: stored data and counters unchanged.
- The cases the rule itself names: its examples, boundaries and errors. When a spec quotes a string or message, assert that exact text.
- The public interface only: the command, route or function other code calls. Never internal storage or private structure.
- Real code over mocks. Details and the mutation check: `references/writing-good-tests.md`.

A new or changed command, option or message updates its help text and docs in the same unit.

## Existing behavior

- For each existing command or option the change touches (anything sharing the code you changed: options, parsers, helpers, validation), add one test proving its previous behavior still holds. No other cases. These pass already and need no RED run.
- Differential check, only when the diff changes shared code that a sibling command the request never named also uses:
  1. Make a copy of the base commit in a fresh system temp folder (`mktemp -d`).
  2. Run each such sibling command with the new or changed input on the base copy and on the change.
  3. Compare stdout, stderr and exit code.
  4. Any unrequested difference is a regression: fix it and pin it with a test.
- The check script is never committed. Committed tests never read git history or a fixed commit.

## Run order and evidence

- One test suite at a time, never in the background or in parallel. Check free memory before a heavy suite (`method/runtime.md`).
- Run the focused test, then the project's own full test command, even when the task named one file.
- List every failing test by name. Failures named under `## Known environmental failures` are evidence; any other failure makes the task `partial`.
- Report each command as `<exact command>: <observed result>`.

## Bug fixes

Reproduce the bug with a failing test first, then fix it. Never fix a bug without a test unless an exception above applies. When the user reports a failure, reproduce it before deciding it already works.

## Scratch

- Temp state lives in a fresh `mktemp -d` outside the repo; the test deletes it in teardown. Never point `TMPDIR` or a cache folder into the repo.
- State that must live inside the repo uses an ignored path and is removed before finishing.
- The worker never deletes outside scratch: it names every path in the report, and the orchestrator removes it.
- Before returning, `git status --short` shows no tool cache or scratch path.

## Stuck

| Problem | Move |
| --- | --- |
| Unsure how to test | Write the call you wish existed, then the assertion |
| Test too complicated | The interface is too complicated; simplify it |
| Must mock everything | The code is too coupled; inject the dependency |
| Spec is silent | Return the question to the orchestrator |

## Worker report checklist

- [ ] One RED test per requested rule, each seen failing for the right reason
- [ ] Minimum code, each test now passing
- [ ] Previous behavior pinned for each touched command or option
- [ ] Differential check run when shared code changed (script not committed)
- [ ] Focused test and full suite run; failures listed by name
- [ ] Help text and docs updated for any new or changed command, option or message
- [ ] No scratch or cache in `git status --short`; scratch paths outside the repo named
