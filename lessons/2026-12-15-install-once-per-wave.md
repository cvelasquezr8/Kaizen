# Lesson: install once per wave in a shared checkout

- Date: 2026-12-15
- Cue key: install-from-shared-checkout
- Cue: hub log of a wave of parallel sessions on the Kaizen repo: "per-task installs break in a shared checkout (the installer copies uncommitted files of parallel sessions)".
- Signal: a task that needed more than one fix (an install had to be redone after other sessions committed).
- Lesson: when several sessions share one checkout, no session installs its own task. The hub installs once per wave, after every session of the wave has committed, then runs doctor and the install check.
- Change: none yet; the rule lives in the hub handoff only. Candidate ladder step: a script (the installer refuses to run on a dirty tree unless told which files are in scope).
- Evidence: the installer copies the working tree, so files of a parallel session that were not committed reached the live install; the wave install from committed work passed doctor.
- Probe result: unprobed.
- Control: not run.
- Label: confounded.
- Confidence: medium; seen once, cause clear from how the installer reads the tree.
- Cost: UNKNOWN.
- Decision: deferred (unprobed).
- Why: so the next parallel run does not install per task.
