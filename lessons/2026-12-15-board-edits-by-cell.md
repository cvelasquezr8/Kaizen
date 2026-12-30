# Lesson: edit board rows by cell from a real table parser

- Date: 2026-12-15
- Cue key: board-row-broken-by-split
- Cue: hub log: "board edits that split rows on " | " lost the appended Detail text on rows with an empty Validator cell".
- Signal: owner-visible slip found by the hub; three rows had to be repaired.
- Lesson: change a board row through a Markdown table parser and set cells by column index; never rebuild a row from a naive split on " | ".
- Change: none yet. Candidate ladder step: a script that edits one cell of one row by task id and column name.
- Evidence: rows with an empty Validator cell lost their appended Detail text; the hub re-applied the text by replacing it before the final date cell.
- Probe result: unprobed.
- Control: not run.
- Label: confounded.
- Confidence: high for the defect (reproduced on three rows), low for the fix until a script exists.
- Cost: UNKNOWN.
- Decision: deferred (unprobed).
- Why: so board tooling starts from a parser, not a split.
