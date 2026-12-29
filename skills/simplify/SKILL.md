---
name: simplify
description: "Make this task's finished code easier to read while it does exactly what it did. Use when the orchestrator, task or owner asks to simplify or tidy what was just changed. Not for choosing the smallest solution to a problem, hunting bugs, redesigning or tuning speed."
---

# simplify

One pass so the next reader has less to remember, search for or misread.

## Start only if

- The orchestrator, the task or the owner asked for it.
- The task's tests pass. Run the focused ones and keep the result. If one fails, stop and report. If the task has no tests, go on, but only with the edits that Proof step 3 allows.

## Roles

- The orchestrator picks what to simplify and lists each item with file, line and reason. It owns git.
- The worker does that list and nothing more, and never commits. No list: ask for it. Another idea: report it, do not edit.

## Reach

- Only this task's code: what the diff against the task's baseline shows, plus its new files (`git status --short` lists untracked ones).
- Untouched lines keep their formatting. No whole-file formatter.
- Project and surrounding-file conventions beat your taste.

## What to look for

| Sign | Move | Leave it when |
| --- | --- | --- |
| Logic a project helper already does | Call the helper | It differs in any case: empty input, errors, order |
| A name that hides or misstates its job | Rename it | The name is public, looked up as text or used on lines outside this task's code |
| The main path is buried in nesting | Exit early on edge cases | A check would run before or after different work |
| The same rule written twice | Keep one copy | The copies only look alike and can change separately |
| A value set far from its use, or reused for a new meaning | Move it close; one name per meaning | Moving it changes what it reads or triggers |
| A condition that must be decoded | Name it | Naming it evaluates a part that was skipped before |
| A layer or parameter that never varies | Inline or remove it | It is public, a test seam or a required interface |
| Unreachable or unused code, debug leftovers | Delete it | Something may call it by name or read the output |
| A comment that repeats the code or is false | Delete or correct it | It explains why |
| A compact trick that needs a second read | Write plain steps | It is the file's usual idiom |

## Must survive

- Results, including types and edge cases.
- Errors: when they happen, type, text, exit code.
- Side effects and their order.
- Public names and signatures.
- Logs and output that others read.
- Validation, error handling and security checks.

Code that looks redundant but guards a case stays. Unsure: ask the orchestrator.

## When to stop

The goal is easier reading, not fewer lines. Change nothing just to have a result. If nothing is worth it, report `nothing to change`.

## Proof

1. Before editing, copy the listed files to a `mktemp -d` folder. Save there the output of `git diff` and `git status --short` too: it shows the work that was already uncommitted.
2. Run the same focused tests after. A new failure: undo that edit by hand. Never change a test to pass.
3. Code no test covers: only edits whose equivalence is visible by reading. Say so in the report.
4. Lint is clean on the changed lines.
5. Compare the listed files with the copies, and run `git diff` and `git status --short` again to compare them with the saved output. Undo, by editing the file, only what you changed in this pass outside the list. Leave every other difference as it is and report it: it is someone else's work or was there before. Never use a git command that discards work (`checkout`, `restore`, `reset`, `stash`, `clean`).

## Report

```
simplify: <what changed, or nothing to change>
left alone: <what and why, or none>
not proven: <what, or none>
```
