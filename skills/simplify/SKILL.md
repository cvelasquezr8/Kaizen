---
name: simplify
description: Refine the code changed in the current task for clarity and consistency without changing behavior. Use after a task's code is written and its tests pass, when the orchestrator asks for a simplification pass.
license: see source, unverified (upstream unavailable 2026-12-05)
source: https://github.com/brianlovin/claude-config
---

# Simplify

Make the code changed in the current task simpler to read. Behavior stays exactly the same: same outputs, same errors, same side effects, same public interfaces.

## Who does what

- The orchestrator runs this skill only when the task or the owner asks for it. It never starts on its own after a write.
- The orchestrator reads the changed code and writes a short plan: file, lines, the simplification, why. It does not edit code.
- The Sonnet worker applies the plan and nothing beyond it. If you are that worker, apply only the listed items.
- Nobody commits. The orchestrator owns git.

## Scope

- Only lines changed in the current task: take them from `git diff`. Widen the scope only when the owner says so.
- Follow the project's own CLAUDE.md or AGENTS.md (local files) and the conventions of the surrounding code: naming, imports, error handling, function style. Do not bring in another project's style.
- Never reformat untouched code: no quote-style changes, no re-wrapping, no reindenting, no blank-line changes, no whole-file formatter or `eslint --fix`.

## What to simplify

- Remove nesting that early returns or guard clauses flatten.
- Remove redundant code, dead branches and abstractions used once.
- Rename unclear variables and functions when the new name is clearly better and every use is in the changed code.
- Merge related logic that is split without reason.
- Delete comments that restate the code. Keep comments that explain why.
- Replace nested ternaries with `switch` or `if`/`else`.

Prefer explicit code over compact code. Stop when the next change would hide intent, join unrelated concerns, make debugging harder, or remove an abstraction that organizes the code.

## Verify

1. Run the task's focused tests before and after. They must pass both times. No test covers the code: say so in the report and make only changes that are obviously behavior-preserving.
2. Run the linter with zero warnings on the changed lines. Report pre-existing warnings; do not fix them.
3. Run `git diff --stat` and revert any change outside the plan.

## Report

List what changed and why, anything skipped, and any risk. Mention only changes that affect how a reader understands the code.
