# Lesson: one owner for CHANGELOG.md size in parallel work

- Date: 2026-12-15
- Cue key: changelog-over-cap
- Cue: hub log: "The committed Kaizen tree failed check-method on CHANGELOG.md size (9157 > 8192) after the wave sessions each added a line".
- Signal: a task that needed more than one fix (the wave close had to archive a changelog block before the checks passed).
- Lesson: in parallel work the hub owns CHANGELOG.md: sessions hand the hub their bullet text, or check the size cap before their commit; the hub archives old blocks to changelog/ at wave close.
- Change: none in method docs yet; sessions are now briefed to give the hub their bullet instead of editing CHANGELOG.md.
- Evidence: each session passed check-method alone; together their bullets pushed the file over the cap, found only at wave close.
- Probe result: unprobed.
- Control: not run.
- Label: confounded.
- Confidence: medium.
- Cost: UNKNOWN.
- Decision: deferred (unprobed).
- Why: so a wave does not fail its close on a file every session touched.
