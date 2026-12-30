---
name: systematic-debugging
description: Use when facing any bug, test failure or unexpected behavior, also when the user asks to change what is wrong, before proposing a fix
license: MIT
source: https://github.com/obra/superpowers
---

# Systematic Debugging

Find the root cause before any fix. A fix that treats a symptom is a new bug waiting. No fix is proposed or written until the cause is known and written down.

Applies to every technical issue: test failures, production bugs, build failures, performance problems, integration issues. It matters most under time pressure, after a failed fix, and when the bug looks simple.

## Who does what

The orchestrator investigates and decides. A read-only explorer (`local-docs-explorer`) may map code; `web-researcher` looks up external facts. Code, tests and temporary diagnostic logging are written by the worker (`worker`), which removes the logging when done. The worker never commits and never decides the cause or the fix; it returns questions to the orchestrator.

## Phase 1: Root cause

1. Read the error completely: message, stack trace, file paths, line numbers.
2. Reproduce it reliably with exact steps. If it is not reproducible, gather more data; do not guess.
3. Turn the reproduction into a failing test, written by the worker. It must fail for the reason seen in the bug.
4. Check what changed: recent commits, dependencies, config, environment.
5. In a multi-component system, find the failing boundary first. Log what enters and leaves each component, run once, and read the evidence before choosing where to dig.
6. Trace the bad value backward through its callers to where it originates. Fix at the source, never where the error surfaces.

## Phase 2: Pattern

Find similar working code in the same codebase. Compare it to the broken code and list every difference, however small. Read reference implementations fully, not by skimming. Note the config and assumptions the code depends on.

## Phase 3: Hypothesis

State one hypothesis: "X is the root cause because Y". Test it with the smallest change, one variable at a time. If it fails, form a new hypothesis; do not stack fixes on top. If you do not understand something, say so and research it.

## Phase 4: Fix

1. The failing test from Phase 1 exists and fails.
2. The worker implements one fix for the confirmed cause. No bundled refactoring, no "while here" changes.
3. The test passes, nothing else broke, and the issue is gone. Prove it with `verification-before-completion` before claiming success.
4. After the validators pass, the task closes with the review of its risk tier (`requesting-code-review`, `method/judges.md`).

If a fix fails, return to Phase 1 with the new information. After three failed fixes, stop: the problem is probably architectural (each fix exposes new coupling elsewhere, or needs a large refactor). Take it to the owner before trying a fourth.

## Red flags: return to Phase 1

- "Quick fix now, investigate later" or "try changing X and see".
- Several changes at once, or a fix proposed before the data flow is traced.
- "I do not fully understand it, but this might work."
- Another fix attempt after two failures.

## After a production failure

Write the postmortem from `templates/postmortem.md`, starting from what the logs showed and what they lacked. Each missing log answer becomes a row in the next plan's Failure and logs table.

## When the cause is external

If the investigation shows the issue is environmental, timing-dependent or external, record what was checked, add the right handling (retry, timeout, clear error) and add logging for next time. Most "no root cause" cases are an unfinished investigation.

## Supporting techniques

- **Defense in depth:** after the fix, validate at every layer the bad data passed through (entry point, business logic, environment guard, debug logging), so the bug becomes structurally impossible, not just fixed in one place.
- **Condition-based waiting:** replace arbitrary sleeps and timeouts in flaky tests with a wait on the actual condition, with a timeout and a clear error. Keep a fixed delay only for real timing behavior, with a comment saying why.
