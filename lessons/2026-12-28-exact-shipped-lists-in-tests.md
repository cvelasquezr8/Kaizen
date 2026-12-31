# Lesson: a new hook, rule or default mode breaks the tests that hold the exact shipped list

- Date: 2026-12-28
- Cue key: tests-not-run-for-changed-text
- Cue: hub log: "A new hook, rule or default mode breaks tests that hold the exact shipped list".
- Signal: a task that needed more than one fix (the whole suite failed after the change had passed its audits).
- Lesson: the brief of a change that adds or retires a hook, a rule, a default mode or a catalog row names the test files that hold the exact list, and every `checks/check-*.mjs` runs before the whole suite.
- Change: none yet; the brief template was not edited.
- Next step: script: to build. It prints, for a list of changed files, the test files that name them or that hold the list they belong to.
- Evidence: five test files hold an exact shipped list: `checks/liveness.test.mjs`, `hooks/lib/guard-core.test.mjs`, `tools/install/install.test.mjs`, `tools/install/install-findings.test.mjs` and `checks/doctor.test.mjs`. A retired catalog row also breaks `checks/check-method.mjs` on every file that names the piece. The briefs named neither, and one whole suite of 25 minutes was lost.
- Probe result: unprobed.
- Control: not run.
- Label: confounded.
- Confidence: medium; the second time that nobody ran the tests that read the changed text, after `2026-12-27-run-tests-that-read-the-text.md`.
- Cost: one whole suite, 25 minutes.
- Decision: deferred (unprobed).
- Why: the first lesson was written and the miss came back the next day, so a reminder is not enough and a script has to say it.
