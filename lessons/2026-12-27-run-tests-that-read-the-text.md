# Lesson: before a text change is committed, run the tests that read that text

- Date: 2026-12-27
- Cue key: tests-not-run-for-changed-text
- Cue: hub log, 18:20: "a text change was audited three times and no auditor ran the test that reads the text; grep the test files for a changed file before its commit".
- Signal: a task that needed more than one fix (the whole suite failed after the change had passed its audits).
- Lesson: when a change touches a method, skill or template text, search the test files for the name of that file and run each test that reads it, before the commit and in every audit.
- Change: none yet. Candidate ladder step: a script that prints, for a list of changed files, the test files that name them.
- Evidence: one sentence of the worker brief in `skills/hub-worker/lifecycle.md` was reworded; `skills/hub-worker/hub-worker.test.mjs` holds that sentence in two of its mutation anchors, and only the whole suite showed it (121 files, fail 1). Commit 5c4ea3a corrected the two anchors.
- Probe result: unprobed.
- Control: not run.
- Label: confounded.
- Confidence: medium; seen once, and the cause is plain in the corrected lines.
- Cost: UNKNOWN.
- Decision: deferred (unprobed).
- Why: so the miss is found in seconds by one test, not after hours by the whole suite.
